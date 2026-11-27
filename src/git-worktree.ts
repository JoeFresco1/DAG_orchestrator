import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { testPause } from './test-pause.js';

// Worktree isolation: one integration branch per run, one worktree per task
// branched from it, merged back on success. A downstream task sees its
// upstream's work because it branches *after* those merges.
//
// The base is a snapshot commit of the working tree (including untracked
// files, excluding our own run artifacts), so a dirty repo does not change
// what the agents see.

/** Raw outcome of one git invocation; stdout/stderr are already trimmed. */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run git in `dir` with long-path support. stdout/stderr are trimmed and the
 * exit code defaults to 1 so a missing or crashed process reads as failure.
 */
export function git(dir: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): GitResult {
  const res = spawnSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    code: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim() || res.error?.message || '',
  };
}

// Windows refuses paths past ~260 chars unless they carry the \\?\ prefix;
// deep repos (backend/app/interfaces/http/schemas/...) blow past that inside
// a temp worktree, so removals need the prefix even when git gives up.
function longPath(path: string): string {
  if (process.platform !== 'win32') return path;
  const abs = path.startsWith('\\\\?\\') ? path : `\\\\?\\${path}`;
  return abs.replace(/\//g, '\\');
}

/** True when `dir` is inside a git working tree. */
export function isGitRepo(dir: string): boolean {
  return git(dir, ['rev-parse', '--is-inside-work-tree']).stdout === 'true';
}

// A run file is not always dag.run.json: derive what to keep out of the
// snapshot from the file the runner is actually using.
export interface SnapshotExcludes {
  // Paths relative to the repo root, e.g. "dag.run.json", "dag.run.d".
  file: string;
  dir: string;
  // Any archived run history that lives inside the repo.
  archived: string;
}

/**
 * Compute the run-artifact paths to exclude from a snapshot, relative to the
 * repo root. A run file outside the repo falls back to as-given so the exclude
 * patterns still match what git sees.
 */
export function snapshotExcludes(runFile: string, repoDir: string): SnapshotExcludes {
  const rel = relative(repoDir, runFile).replace(/\\/g, '/');
  const safe = rel.startsWith('..') ? runFile.replace(/\\/g, '/') : rel;
  return {
    file: safe,
    dir: safe.endsWith('.json') ? `${safe.slice(0, -'.json'.length)}.d` : `${safe}.d`,
    archived: 'dag.runs',
  };
}

/** Dirty means any change that is not one of our own run artifacts. */
export function isDirty(dir: string, excludes?: SnapshotExcludes): boolean {
  const res = git(dir, ['status', '--porcelain']);
  const skip = excludes ?? { file: 'dag.run.json', dir: 'dag.run.d', archived: 'dag.runs' };
  // Our own artifacts don't count as "dirty" for snapshot purposes.
  const lines = res.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(
      (l) =>
        !l.includes(skip.file) &&
        !l.includes(skip.dir) &&
        !l.includes(skip.archived),
    );
  return lines.length > 0;
}

export function headCommit(dir: string): string {
  // `rev-parse HEAD` prints "HEAD" and exits 128 in a repo with no commits;
  // the exit code is what tells us the commit exists.
  const res = git(dir, ['rev-parse', '--verify', 'HEAD']);
  return res.code === 0 ? res.stdout : '';
}

/** Current branch name; "HEAD" means detached. */
export function currentBranch(dir: string): string {
  return git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout;
}

// Pinned identity so bookkeeping commits work on machines with no git user.
const IDENTITY = ['-c', 'user.name=dag-orchestrator', '-c', 'user.email=dag@localhost'];
// The tool's own bookkeeping commits must never run the user's hooks: husky /
// lint-staged / commitlint would fail them, and a failed commit here loses the
// agent's work (the worktree is removed right after).
const NO_HOOKS = ['-c', 'core.hooksPath='];

// Commit the current working tree (tracked + untracked, minus run artifacts)
// without touching the caller's index or branch: a throwaway index file feeds
// `write-tree`, and `commit-tree` parents it on HEAD.
export function snapshotCommit(repoDir: string, excludes?: SnapshotExcludes): string {
  const skip = excludes ?? { file: 'dag.run.json', dir: 'dag.run.d', archived: 'dag.runs' };
  const tmpIndex = join(tmpdir(), `dag-index-${process.pid}-${Date.now()}`);
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    const head = headCommit(repoDir);
    if (head) {
      if (git(repoDir, ['read-tree', head], env).code !== 0) git(repoDir, ['read-tree', '--empty'], env);
    } else {
      // Unborn HEAD (fresh `git init`): start from an empty index instead of
      // asking git to read a commit that does not exist yet.
      git(repoDir, ['read-tree', '--empty'], env);
    }
    // Add from the repo root, so a run file in a subdirectory still snapshots
    // the whole tree rather than only that subdirectory.
    // Explicit negative pathspecs make `git add` fail when those paths are also
    // ignored by .gitignore. Stage normally in the throwaway index, then restore
    // the run artifacts to their HEAD state (or remove them for an unborn HEAD).
    const add = git(repoDir, ['add', '-A', '--', '.'], env);
    if (add.code !== 0) throw new Error(`git add failed: ${add.stderr}`);
    const artifacts = [skip.dir, skip.file, `${skip.file}.bak`, `${skip.file}.lock`, skip.archived];
    const exclude = head
      ? git(repoDir, ['reset', '--quiet', head, '--', ...artifacts], env)
      : git(repoDir, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...artifacts], env);
    if (exclude.code !== 0) throw new Error(`git snapshot exclusion failed: ${exclude.stderr}`);
    const tree = git(repoDir, ['write-tree'], env).stdout;
    const args = [...IDENTITY, 'commit-tree', tree];
    if (head) args.push('-p', head);
    args.push('-m', 'dag: working-tree snapshot');
    const commit = git(repoDir, args).stdout;
    if (!commit) throw new Error('git commit-tree produced no commit');
    return commit;
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

// Short on purpose: a deep repo plus a deep temp path overruns Windows'
// 260-char limit inside the worktree.
export function worktreeRoot(repoDir: string, runId: string): string {
  const key = createHash('sha1').update(`${repoDir}:${runId}`).digest('hex').slice(0, 10);
  return join(tmpdir(), 'dwt', key);
}

/**
 * Create (or reuse) the per-run integration worktree and its `dag/<runId>`
 * branch. The base is an explicit ref when given, else the working tree
 * snapshotted so dirty edits are visible to agents. Reuse is validated against
 * the current repo and branch so a stale checkout is never resurrected.
 */
export function ensureIntegrationWorktree(
  repoDir: string,
  runId: string,
  base?: string,
  excludes?: SnapshotExcludes,
): { path: string; branch: string; base: string } {
  const branch = `dag/${runId}`;
  const registered = registeredWorktreeForBranch(repoDir, branch);
  if (registered) {
    return { path: registered, branch, base: git(registered, ['rev-parse', '--verify', 'HEAD']).stdout };
  }

  const root = worktreeRoot(repoDir, runId);
  const preferredPath = join(root, 'integration');
  let path = preferredPath;
  // Keep any occupant of the predictable temp path. It may be an unrelated
  // directory or a worktree for another ref; only reuse Git's registered,
  // validated checkout above.
  if (existsSync(path)) {
    let allocated = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = join(root, `integration-${randomUUID().replace(/-/g, '').slice(0, 12)}`);
      if (existsSync(candidate)) continue;
      path = candidate;
      allocated = true;
      break;
    }
    if (!allocated) throw new Error(`could not allocate an integration worktree path for run ${runId}`);
  }

  // A previous process may have died leaving this path registered (or the temp
  // directory cleaned): prune stale registrations before adding the branch.
  git(repoDir, ['worktree', 'prune']);
  mkdirSync(root, { recursive: true });
  // Prefer the caller's base; otherwise snapshot dirty work so uncommitted
  // edits are visible, falling back to HEAD when the tree is clean.
  let resolvedBase =
    base ?? (isDirty(repoDir, excludes) ? snapshotCommit(repoDir, excludes) : headCommit(repoDir));
  if (!resolvedBase) {
    // Unborn HEAD with nothing to snapshot: give the run a root commit so a
    // branch can exist. Without this, `worktree add` fails on a fresh repo.
    resolvedBase = snapshotCommit(repoDir, excludes);
  }
  // Reuse the branch a previous run left behind; otherwise create it at base.
  const existing = git(repoDir, ['rev-parse', '--verify', branch]).code === 0;
  const args = existing
    ? ['worktree', 'add', path, branch]
    : ['worktree', 'add', '-b', branch, path, resolvedBase];
  const res = git(repoDir, args);
  if (res.code !== 0) {
    // Another process may have registered the branch since the first lookup.
    git(repoDir, ['worktree', 'prune']);
    const raced = registeredWorktreeForBranch(repoDir, branch);
    if (raced) {
      return { path: raced, branch, base: git(raced, ['rev-parse', '--verify', 'HEAD']).stdout };
    }
    // Retry the same non-resetting operation. Never use `-b` for an existing
    // branch or move its ref to the caller's current HEAD.
    const retry = git(repoDir, args);
    if (retry.code !== 0) {
      throw new Error(`worktree add failed: ${retry.stderr || retry.stdout}`);
    }
  }
  return { path, branch, base: git(path, ['rev-parse', 'HEAD']).stdout };
}

function registeredWorktreeForBranch(repoDir: string, branch: string): string | null {
  const listed = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) return null;
  const ref = `branch refs/heads/${branch}`;
  const candidates = listed.stdout.split(/\r?\n\r?\n/).flatMap((record) => {
    const lines = record.split(/\r?\n/);
    const worktree = lines.find((line) => line.startsWith('worktree '));
    return worktree && lines.includes(ref) ? [worktree.slice('worktree '.length)] : [];
  });
  const repoCommonDir = realCommonGitDir(repoDir);
  if (!repoCommonDir) return null;
  for (const path of candidates) {
    const head = git(path, ['rev-parse', '--verify', 'HEAD']);
    const checkedOutBranch = git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branchHead = git(repoDir, ['rev-parse', '--verify', branch]);
    const worktreeCommonDir = realCommonGitDir(path);
    if (
      head.code === 0 &&
      checkedOutBranch.code === 0 &&
      checkedOutBranch.stdout === branch &&
      branchHead.code === 0 &&
      head.stdout === branchHead.stdout &&
      worktreeCommonDir &&
      samePath(worktreeCommonDir, repoCommonDir)
    ) {
      return path;
    }
  }
  return null;
}

function realCommonGitDir(dir: string): string | null {
  const common = git(dir, ['rev-parse', '--git-common-dir']);
  if (common.code !== 0 || !common.stdout) return null;
  try {
    return realpathSync(resolve(dir, common.stdout));
  } catch {
    return null;
  }
}

// Task ids come from a JSON map key, so they are untrusted input for a path.
function safeTaskId(taskId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(taskId) || taskId === '.' || taskId === '..') {
    throw new Error(`unsafe task id for a worktree path: ${JSON.stringify(taskId)}`);
  }
  return taskId;
}

/**
 * Create a fresh worktree for one task, branched from `fromBranch`. `-B`
 * resets the branch each call, so a retry starts from the current base.
 */
export function createTaskWorktree(
  repoDir: string,
  runId: string,
  taskId: string,
  fromBranch: string,
): { path: string; branch: string } {
  // Flat ref: git refs are a directory tree, so `dag/<run>` and
  // `dag/<run>/<task>` cannot coexist. Task branches live under dag-task/.
  const safe = safeTaskId(taskId);
  const taskBranch = `dag-task/${runId}-${safe}`;
  const root = worktreeRoot(repoDir, runId);
  const originalPath = join(root, safe);
  // A hard kill leaves the worktree registered; without a prune the add below
  // fails with "branch already used by worktree" and the task dies on resume.
  git(repoDir, ['worktree', 'prune']);
  // Only remove a path Git recognizes as one of this repo's worktrees. A locked
  // checkout or an unrelated directory can survive best-effort cleanup; use a
  // fresh attempt path in that case instead of letting rmSync's EPERM abort the
  // retry or deleting an unknown directory.
  removeWorktree(repoDir, originalPath);
  const branchInUse = worktreeUsesBranch(repoDir, taskBranch);
  let path = originalPath;
  let branch = taskBranch;
  if (existsSync(originalPath) || branchInUse) {
    const identity = createHash('sha1').update(`${runId}:${safe}`).digest('hex').slice(0, 10);
    let allocated = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
      const candidatePath = join(root, `task-${identity}-${suffix}`);
      const candidateBranch = `dag-task/${identity}-retry-${suffix}`;
      if (existsSync(candidatePath)) continue;
      if (
        branchInUse &&
        git(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${candidateBranch}`]).code === 0
      ) {
        continue;
      }
      path = candidatePath;
      if (branchInUse) branch = candidateBranch;
      allocated = true;
      break;
    }
    if (!allocated) throw new Error(`could not allocate a fresh worktree path for task ${taskId}`);
  }
  // -B resets an existing branch, so retries start from the current base.
  let res =
    branch === taskBranch
      ? git(repoDir, ['worktree', 'add', '--force', '-B', branch, path, fromBranch])
      : git(repoDir, ['worktree', 'add', '-b', branch, path, fromBranch]);
  if (res.code !== 0) {
    git(repoDir, ['worktree', 'prune']);
    res =
      branch === taskBranch
        ? git(repoDir, ['worktree', 'add', '--force', '-B', branch, path, fromBranch])
        : git(repoDir, ['worktree', 'add', '-b', branch, path, fromBranch]);
  }
  if (res.code !== 0) throw new Error(`worktree add failed: ${res.stderr || res.stdout}`);
  return { path, branch };
}

function worktreeUsesBranch(repoDir: string, branch: string): boolean {
  const ref = `branch refs/heads/${branch}`;
  return git(repoDir, ['worktree', 'list', '--porcelain']).stdout.split('\n').some((line) => line === ref);
}

export interface ReconcileWorktreesResult {
  removed: string[];
  salvaged: { path: string; commit: string; ref: string }[];
  branches: string[];
  preserved: string[];
}

/**
 * Reconcile worktrees and working branches left behind by a dead run. Worktree
 * commits are pinned to `refs/dag-salvage/*` before removal, so uncommitted
 * work is never discarded. Paths listed in `protect` are left for an existing
 * saved-recovery route. Idempotent: a second call finds nothing to do.
 */
export async function reconcileRunWorktrees(
  repoDir: string,
  runId: string,
  options: { protect?: Set<string>; excludes?: string[]; message?: string } = {},
): Promise<ReconcileWorktreesResult> {
  const root = worktreeRoot(repoDir, runId);
  const protect = new Set([...(options.protect ?? [])].map((path) => resolve(path).toLowerCase()));
  const result: ReconcileWorktreesResult = { removed: [], salvaged: [], branches: [], preserved: [] };
  const listed = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) return result;
  const records = listed.stdout.split(/\r?\n\r?\n/).filter(Boolean);
  for (const record of records) {
    const lines = record.split(/\r?\n/);
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const branch = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length) ?? null;
    if (!path || samePath(path, repoDir)) continue;
    if (branch === `refs/heads/dag/${runId}`) continue;
    const inside = relative(root, path);
    if (!inside || inside.startsWith('..') || !samePath(resolve(root, inside), path)) continue;
    if (protect.has(resolve(path).toLowerCase())) { result.preserved.push(path); continue; }
    try {
      const saved = commitAll(path, options.message ?? `dag: interrupted work recovered from ${runId}`, options.excludes ?? []);
      if (saved.commit) {
        const ref = `refs/dag-salvage/${runId}-recovery-${saved.commit.slice(0, 12)}`;
        const pinned = git(repoDir, ['update-ref', ref, saved.commit]);
        if (pinned.code === 0) result.salvaged.push({ path, commit: saved.commit, ref });
      }
    } catch {
      // A damaged worktree still gets removed; the branch keeps its commit.
    }
    await testPause('reconcile-after-salvage');
    removeWorktree(repoDir, path);
    if (!existsSync(path)) result.removed.push(path);
    if (branch && branch.startsWith(`refs/heads/dag-task/${runId}-`) && !worktreeUsesBranch(repoDir, branch.slice('refs/heads/'.length))) {
      const deleted = git(repoDir, ['branch', '-D', branch.slice('refs/heads/'.length)]);
      if (deleted.code === 0) result.branches.push(branch);
    }
  }
  git(repoDir, ['worktree', 'prune']);
  return result;
}

/**
 * Unlink symlink/junction entries without ever following them; recurse real
 * directories only. A junction (warm cache) must never be recursed into by a
 * recursive delete, or its target contents would be destroyed.
 */
export function unlinkLinks(root: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const p = join(root, entry.name);
    try {
      if (entry.isSymbolicLink()) rmSync(p, { force: true });
      else if (entry.isDirectory()) unlinkLinks(p);
    } catch {
      // best effort
    }
  }
}

/**
 * Remove a worktree with a long-path recursive delete only when it is one of
 * our own (never nuke an unknown directory). Links are unlinked first so no
 * recursive step can follow a junction into its target.
 */
export function removeWorktree(repoDir: string, path: string): void {
  const listed = git(repoDir, ['worktree', 'list', '--porcelain']).stdout;
  const known = listed
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .some((l) => samePath(l.slice('worktree '.length).trim(), path));
  if (!known) {
    // Not one of this repo's worktrees (unrelated directory, or already
    // removed): leave it entirely alone.
    git(repoDir, ['worktree', 'prune']);
    return;
  }
  unlinkLinks(path);
  git(repoDir, ['worktree', 'remove', '--force', path]);
  if (existsSync(path)) {
    // `git worktree remove` can exit 0 yet leave the directory behind when a
    // junction was present; the pre-removal check above proved it is ours.
    unlinkLinks(path);
    try {
      rmSync(longPath(path), { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  git(repoDir, ['worktree', 'prune']);
}

/** Compare paths loosely: case- and separator-insensitive, trailing / ignored. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** Commit outcome; a null commit means there was nothing to save. */
export interface CommitResult {
  commit: string | null;
  files: number;
}

/** Stage everything and commit; an empty staging area yields commit: null. */
export function commitAll(worktree: string, message: string, excludes: string[] = []): CommitResult {
  const add = git(worktree, ['add', '-A']);
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr}`);
  if (excludes.length) {
    const reset = git(worktree, ['reset', '--quiet', 'HEAD', '--', ...excludes]);
    if (reset.code !== 0) throw new Error(`git cache exclusion failed: ${reset.stderr}`);
  }
  const staged = git(worktree, ['diff', '--cached', '--name-only']);
  const files = staged.stdout ? staged.stdout.split('\n').filter(Boolean).length : 0;
  if (files === 0) return { commit: null, files: 0 };
  const res = git(worktree, [...IDENTITY, ...NO_HOOKS, 'commit', '-m', message]);
  if (res.code !== 0) throw new Error(`git commit failed: ${res.stderr || res.stdout}`);
  return { commit: git(worktree, ['rev-parse', 'HEAD']).stdout, files };
}

// Merge a task branch into the run's integration branch. Conflicts abort and
// surface as a retryable failure: the task is redone on the new base.
export function mergeIntoIntegration(
  integrationWorktree: string,
  taskBranch: string,
  taskId: string,
): { merged: boolean; conflict: boolean; detail: string } {
  const res = git(integrationWorktree, [
    ...IDENTITY,
    ...NO_HOOKS,
    'merge',
    '--no-ff',
    '-m',
    `dag: merge ${taskId}`,
    taskBranch,
  ]);
  if (res.code === 0) return { merged: true, conflict: false, detail: res.stdout };
  // Always abort so the integration worktree is clean for a possible retry;
  // the flag only distinguishes "redo on the new base" from other failures.
  git(integrationWorktree, ['merge', '--abort']);
  const conflict = /CONFLICT|conflict/i.test(res.stdout + res.stderr);
  return { merged: false, conflict, detail: (res.stderr || res.stdout).slice(0, 500) };
}

/** Best-effort note left for a human inspecting a failed task's worktree. */
export function writeWorktreeNote(path: string, text: string): void {
  try {
    writeFileSync(join(path, '.dag-note.txt'), text, 'utf8');
  } catch {
    // best effort
  }
}
