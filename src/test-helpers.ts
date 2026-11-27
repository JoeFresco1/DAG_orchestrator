// Shared fixtures for the split test files: the run/task factory, an executor
// that never settles, and the temp-dir helpers (plain and git-backed).
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { addTask, newRun, runPaths } from './store.js';
import { git, unlinkLinks } from './git-worktree.js';
import type { ExecContext } from './runner.js';
import type { Run, Task } from './types.js';

// --- dwt worktree-root teardown (Fix 6) -----------------------------------
// One suite run leaked 221 dwt/<key> roots (empty root shells + leftover
// fixture worktrees): nothing deletes the root and tests never swept. Sweep
// the roots belonging to fixture repos (every worktree's .git file points into
// a repo under tmpdir). Junctions are unlinked first (never followed). Roots
// with worktrees outside tmpdir (real project runs) are never touched.
//
// SAFETY: a full-dir sweep is only safe when no concurrent process may own a
// root (node --test runs test files in PARALLEL, so a per-file hook would
// destroy sibling files' live worktrees). The suite-level teardown in
// scripts/run-tests.mjs is the only full caller; tests pass explicit roots.

export function dwtRoot(): string {
  return join(tmpdir(), 'dwt');
}

export function sweepDwtRoots(only?: string[]): string[] {
  const removed: string[] = [];
  const root = dwtRoot();
  if (!existsSync(root)) return removed;
  const candidates = only
    ? only.map((path) => ({ name: path.split(/[\\/]/).pop() ?? '', path }))
    : readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => ({ name: entry.name, path: join(root, entry.name) }));
  for (const { path } of candidates) {
    try {
      if (!existsSync(path)) continue;
      let owned = true;
      for (const sub of readdirSync(path, { withFileTypes: true })) {
        if (sub.isSymbolicLink()) continue; // unlinked below, never followed
        if (!sub.isDirectory()) { owned = false; break; }
        const gitFile = join(path, sub.name, '.git');
        const text = existsSync(gitFile) ? readFileSync(gitFile, 'utf8') : '';
        const match = text.match(/^gitdir: (.+)$/m);
        if (!match || !resolve(match[1].trim()).toLowerCase().startsWith(tmpdir().toLowerCase())) { owned = false; break; }
      }
      if (!owned) continue;
      unlinkLinks(path);
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch {
      // best effort
    }
  }
  return removed;
}

// A run with one task per id, spread onto the returned object for convenience.
export function make(ids: string[]): { run: Run; [k: string]: unknown } {
  const run = newRun('t');
  const tasks: Record<string, Task> = {};
  for (const id of ids) tasks[id] = addTask(run, { title: id, spec: '' });
  return { run, ...tasks };
}

// An executor that never settles or aborts: models a hung agent process.
export function never(_task: Task, _ctx: ExecContext): Promise<never> {
  return new Promise<never>(() => {});
}

export function runsDir(file: string): string {
  return runPaths(file).dir;
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dag-'));
}

// A throwaway git repo with one commit, for the worktree tests.
export function gitRepo(): string {
  const dir = tempDir();
  const g = (args: string[]): ReturnType<typeof git> => git(dir, args);
  g(['init', '-q']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  writeFileSync(join(dir, 'tracked.txt'), 'tracked\n');
  g(['add', 'tracked.txt']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  return dir;
}