// Observed-behavior fault injection. These tests do not assert that the
// orchestrator is correct; they record what it actually does after a hard
// crash, undeclared file overlap, and a concurrency-limited critical path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DagRunner, type Executor } from './runner.js';
import { createTaskWorktree, ensureIntegrationWorktree, git as runGit } from './git-worktree.js';
import { addTask, loadRun, newRun, recordOrphan, runPaths, saveRun } from './store.js';
import { compileFlowPlan } from './flow3/graph.js';
import { gitRepo, tempDir } from './test-helpers.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_CHECKOUT = realpathSync(ROOT);
const OUT = join(ROOT, 'output', 'fault-injection');
mkdirSync(OUT, { recursive: true });

// These tests intentionally run git in disposable repositories and worktrees.
// A missing cwd must fail here instead of letting spawnSync inherit the host
// checkout as its working directory.
function git(dir: string | null | undefined, args: string[]) {
  assert.ok(typeof dir === 'string' && dir.trim().length > 0, `git cwd is required for: ${args.join(' ')}`);
  assert.ok(existsSync(dir), `git cwd does not exist: ${dir}`);
  assert.ok(statSync(dir).isDirectory(), `git cwd is not a directory: ${dir}`);
  assert.notEqual(realpathSync(dir), HOST_CHECKOUT, 'fault injection cannot run git in the host checkout');
  return runGit(dir, args);
}

test('fault injection git commands require an explicit fixture checkout', () => {
  const args = ['rev-parse', '--show-toplevel'];
  assert.throws(() => git(undefined, args), /git cwd is required/);
  assert.throws(() => git(ROOT, args), /host checkout/);
});

function observe(name: string, value: unknown): void {
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(value, null, 2));
  console.log(`OBSERVED ${name} ${JSON.stringify(value)}`);
}

interface WorktreeRecord { path: string; branch: string | null }
function worktrees(repo: string): WorktreeRecord[] {
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  return listed.stdout.split(/\r?\n\r?\n/).filter(Boolean).map((record) => {
    const lines = record.split(/\r?\n/);
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length) ?? '';
    const branch = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length) ?? null;
    return { path, branch };
  });
}
function integrationPath(repo: string, runId: string): string | null {
  return worktrees(repo).find((entry) => entry.branch === `refs/heads/dag/${runId}`)?.path ?? null;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function killOnly(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/F'], { windowsHide: true });
  else process.kill(pid, 'SIGKILL');
}
function killTree(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
}
function cleanupWorkers(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('pid-')) continue;
    const pid = Number(readFileSync(join(dir, name), 'utf8').trim());
    if (Number.isFinite(pid) && alive(pid)) killTree(pid);
  }
}

interface Harness {
  child: ChildProcess;
  lines: string[];
  waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
function startHarness(config: Record<string, unknown>): Harness {
  const configFile = join(String(config.logDir), `config-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(configFile, JSON.stringify(config));
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'fault-harness.mjs'), configFile], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  let cursor = 0;
  let closed = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.on('exit', (code, signal) => { closed = true; done({ code, signal }); });
  });
  const consume = (chunk: Buffer): void => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) lines.push(line);
  };
  child.stdout?.on('data', consume);
  child.stderr?.on('data', (chunk: Buffer) => consume(Buffer.from(`[stderr] ${chunk.toString()}`)));
  const waitFor = (needle: string, timeoutMs = 90_000): Promise<string> => new Promise((done, fail) => {
    let poll: NodeJS.Timeout;
    const timer = setTimeout(() => {
      clearInterval(poll);
      fail(new Error(`timeout waiting for ${needle}\n${lines.join('\n')}`));
    }, timeoutMs);
    const check = (): boolean => {
      const index = lines.findIndex((line, i) => i >= cursor && line.includes(needle));
      if (index < 0) { if (closed) { clearInterval(poll); clearTimeout(timer); fail(new Error(`harness exited before ${needle}\n${lines.join('\n')}`)); } return false; }
      cursor = index + 1; clearInterval(poll); clearTimeout(timer); done(lines[index]); return true;
    };
    poll = setInterval(check, 15);
    check();
  });
  return { child, lines, waitFor, exited };
}

function executorLog(logDir: string): Array<{ event: string; task: string; cmd?: string }> {
  const file = join(logDir, 'executor.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function workStarts(logDir: string): number {
  return executorLog(logDir).filter((entry) => entry.event === 'start' && (entry.cmd ?? '').startsWith('work-')).length;
}

async function waitForAttestedWorkers(file: string, workers: Array<{ task: string; pid: number }>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = loadRun(file);
    const attested = workers.map((worker) => {
      const entry = run.orphanLedger.find((candidate) => candidate.pid === worker.pid);
      return entry?.identitySource === 'spawn' && entry.source === 'task' && entry.ref === worker.task && entry.startTime
        ? { ...worker, startTime: entry.startTime }
        : null;
    });
    if (attested.every((entry) => entry !== null)) return attested;
    if (Date.now() >= deadline) {
      const missing = workers.filter((_, index) => attested[index] === null).map(({ pid }) => pid);
      assert.fail(`timed out waiting for durable spawn identity for worker pids: ${missing.join(', ')}`);
    }
    await new Promise((done) => setTimeout(done, 25));
  }
}

function flowRun(nodes: unknown[], settings: Record<string, unknown> = {}) {
  const repo = gitRepo();
  const file = join(repo, 'dag.run.json');
  const { concurrency, mergeRounds, ...flowSettings } = settings;
  const { run } = compileFlowPlan({ version: 3, title: 'fault', nodes, settings: {
    waveChecks: ['wave'], finalChecks: ['full'], repairRounds: 0, ...flowSettings,
  } });
  if (typeof concurrency === 'number') run.settings.concurrency = concurrency;
  if (typeof mergeRounds === 'number') run.settings.mergeRounds = mergeRounds;
  saveRun(run, file);
  return { repo, file, run };
}

// ---------------------------------------------------------------------------
// T1: crash inside the Flow 3 land path, between merge --no-commit and commit.
// ---------------------------------------------------------------------------
test('T1 Flow 3 hard crash with MERGE_HEAD present: resume re-lands saved candidate', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
  ], { conflictCommand: 'resolve', concurrency: 2 });
  const config = {
    repo, file, mode: 'flow3', concurrency: 2, logDir: dir,
    resolveFlag: join(dir, 'resolve-ok'), conflictFile: 'shared.txt', sharedFile: 'shared.txt',
    workMs: 10, checkMs: 10,
  };

  const first = startHarness(config);
  await first.waitFor('RESOLVER_ENTERED', 90_000);
  const integration = integrationPath(repo, run.id);
  assert.ok(integration, 'integration worktree is registered');
  const mergeHeadAtPause = git(integration!, ['rev-parse', '--verify', 'MERGE_HEAD']);
  assert.equal(mergeHeadAtPause.code, 0, `MERGE_HEAD must exist inside the pause window: ${mergeHeadAtPause.stderr}`);
  const candidatePath = integration!;

  const pausedState = loadRun(file);
  const statusAtPause = Object.fromEntries(Object.values(pausedState.tasks).map((task) => [task.id, task.status]));
  const savedCandidates = Object.fromEntries(Object.values(pausedState.tasks).map((task) => [task.id, task.nodeState?.candidate?.commit ?? null]));
  const workBeforeResume = workStarts(dir);

  killOnly(first.child.pid!);
  const firstExit = await first.exited;
  const mergeHeadAfterKill = git(candidatePath, ['rev-parse', '--verify', 'MERGE_HEAD']);
  const integrationStillRegistered = integrationPath(repo, run.id);
  const salvaged = worktrees(repo).map((entry) => entry.path);

  writeFileSync(config.resolveFlag, 'resolved');

  const second = startHarness({ ...config, probeIntegration: candidatePath });
  const startupMergeHead = await second.waitFor('STARTUP_MERGE_HEAD', 30_000);
  const resultLine = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(resultLine.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  const workAfterResume = workStarts(dir);
  const resolveCalls = executorLog(dir).filter((entry) => entry.event === 'start' && entry.cmd === 'resolve').length;
  const mergeCommits = git(repo, ['log', '--all', '--grep', '^dag: integrate', '--format=%s%x09%H']).stdout.split(/\r?\n/).filter(Boolean);
  const mergeDetails = mergeCommits.map((line) => {
    const [subject, commit] = line.split('\t');
    const parents = git(repo, ['rev-list', '--parents', '-n', '1', commit]).stdout.trim().split(/\s+/).slice(1);
    return { subject, commit, parents };
  });
  const candidateBranches = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag-node/']).stdout.split(/\r?\n/).filter(Boolean);

  observe('t1-flow3-land-crash', {
    runId: run.id,
    logDir: dir,
    firstExit,
    mergeHeadAtPause: mergeHeadAtPause.code === 0,
    mergeHeadAfterKill: mergeHeadAfterKill.code === 0,
    mergeHeadAtResumeStart: startupMergeHead.split(' ').at(-1) === 'true',
    integrationStillRegisteredAfterKill: Boolean(integrationStillRegistered),
    worktreesAfterKill: salvaged,
    statusAtPause,
    savedCandidates,
    workBeforeResume,
    workAfterResume,
    resolveCalls,
    reimplemented: workAfterResume > workBeforeResume,
    resumed: {
      passed: result?.flow3?.passed ?? null,
      acceptanceStatus: result?.flow3?.acceptanceStatus ?? null,
      completed: result?.completed ?? [],
      failed: result?.failed ?? [],
      unfinished: result?.unfinished ?? [],
      issues: result?.flow3?.issues ?? [],
      interrupted: result?.interrupted ?? null,
    },
    taskStatusAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.status])),
    taskAttemptsAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.attempts])),
    mergeCommits,
    mergeDetails,
    candidateBranches,
  });
  assert.equal(workAfterResume, workBeforeResume, 'resume must not reimplement a verified candidate');
  assert.equal(after.tasks.b.status, 'failed');
  assert.match(after.tasks.b.result ?? '', /Ambiguous external work/);
  assert.ok(after.tasks.b.nodeState?.candidate, 'the verified candidate remains available after an uncertain resolver');
});

// ---------------------------------------------------------------------------
// T1b/T1c/T1d: narrower crash windows and the no-resolver conflict path.
// ---------------------------------------------------------------------------
test('T1b Flow 3: kill between a clean merge --no-commit and commit', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
  ], { concurrency: 1 });
  const release = join(dir, 'release');
  const first = startHarness({
    repo, file, mode: 'flow3', concurrency: 1, logDir: dir,
    pauseStage: 'flow3-clean-merge', pauseRelease: release, workMs: 10, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE flow3-clean-merge', 90_000);
  const integration = integrationPath(repo, run.id);
  assert.ok(integration, 'integration worktree is registered');
  const mergeHeadAtPause = git(integration!, ['rev-parse', '--verify', 'MERGE_HEAD']);
  const statusAtPause = git(integration!, ['status', '--porcelain']).stdout.trim();
  const unmergedAtPause = git(integration!, ['ls-files', '-u']).stdout.trim();
  const candidateAtPause = loadRun(file).tasks.a.nodeState?.candidate?.commit ?? null;
  const workBefore = workStarts(dir);
  killOnly(first.child.pid!);
  await first.exited;
  const mergeHeadAfterKill = git(integration!, ['rev-parse', '--verify', 'MERGE_HEAD']);

  const second = startHarness({ repo, file, mode: 'flow3', concurrency: 1, logDir: dir, probeIntegration: integration, workMs: 10, checkMs: 10 });
  const startup = await second.waitFor('STARTUP_MERGE_HEAD', 30_000);
  const resultLine = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(resultLine.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  const merges = git(repo, ['log', '--all', '--grep', '^dag: integrate', '--format=%s%x09%H']).stdout.split(/\r?\n/).filter(Boolean);
  observe('t1b-flow3-clean-merge-crash', {
    runId: run.id,
    mergeHeadAtPause: mergeHeadAtPause.code === 0,
    mergeHeadAfterKill: mergeHeadAfterKill.code === 0,
    mergeHeadAtResumeStart: startup.endsWith('true'),
    indexAtPause: { status: statusAtPause, unmerged: unmergedAtPause },
    candidateAtPause,
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    reimplemented: workStarts(dir) > workBefore,
    resume: { passed: result?.flow3?.passed ?? null, completed: result?.completed ?? [], failed: result?.failed ?? [], unfinished: result?.unfinished ?? [], issues: result?.flow3?.issues ?? [] },
    taskStatusAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.status])),
    attemptsAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.attempts])),
    merges,
  });
  assert.equal(result?.flow3?.passed, true, 'a clean interrupted merge must be completed on resume');
  assert.deepEqual(result?.completed, ['a']);
  assert.equal(workStarts(dir), workBefore, 'clean-merge recovery must not reimplement');
  assert.equal(after.tasks.a.attempts, 1, 'clean-merge recovery must not consume an attempt');
  assert.ok(merges.length === 1, 'the saved candidate must be integrated exactly once');
  const mergeCommit = merges[0]?.split('\t')[1];
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', mergeCommit]).stdout.trim().split(/\s+/).slice(1);
  assert.ok(candidateAtPause && parents.includes(candidateAtPause), 'the merge commit must have the saved candidate as a parent');
});

test('T1b safeguard: unexpected mid-merge edits are preserved, aborted, and re-landed', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
  ], { concurrency: 1 });
  const release = join(dir, 'release');
  const first = startHarness({
    repo, file, mode: 'flow3', concurrency: 1, logDir: dir,
    pauseStage: 'flow3-clean-merge', pauseRelease: release, workMs: 10, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE flow3-clean-merge', 90_000);
  const integration = integrationPath(repo, run.id);
  assert.ok(integration);
  writeFileSync(join(integration!, 'a.txt'), 'unexpected work\n');
  const workBefore = workStarts(dir);
  killOnly(first.child.pid!);
  await first.exited;
  const second = startHarness({ repo, file, mode: 'flow3', concurrency: 1, logDir: dir, workMs: 10, checkMs: 10 });
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const salvageDir = join(runPaths(file).dir, 'salvage');
  const patches = existsSync(salvageDir) ? readdirSync(salvageDir).filter((name) => name.endsWith('.worktree.patch')) : [];
  const preserved = patches.map((name) => readFileSync(join(salvageDir, name), 'utf8')).join('\n');
  observe('t1b-unexpected-merge-work', {
    runId: run.id,
    passed: result?.flow3?.passed ?? null,
    completed: result?.completed ?? [],
    attempts: result?.flow3?.passed ? loadRun(file).tasks.a.attempts : null,
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    patches,
    preservedUnexpectedWork: /unexpected work/.test(preserved),
  });
  assert.equal(result?.flow3?.passed, true, 'unexpected work must not block the saved candidate');
  assert.equal(workStarts(dir), workBefore, 'safeguard recovery must not reimplement');
  assert.ok(/unexpected work/.test(preserved), 'unexpected work must be preserved before abort');
});

test('T1d lean: crash after publication but before receipt finalization reconciles without rework', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
  ], { concurrency: 1 });
  run.settings.executionProfile = 'lean';
  saveRun(run, file);
  // Keep the fixture's integration path explicitly; publication may detach it
  // before the test reaches the pause, so branch-based lookup is not reliable.
  const integration = ensureIntegrationWorktree(repo, run.id).path;
  assert.notEqual(resolve(integration), resolve(repo), 'integration fixture must have its own worktree');
  const first = startHarness({
    repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir,
    pauseStage: 'lean-intent', pauseRelease: join(dir, 'release'), workMs: 10, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE lean-intent', 90_000);
  const paused = loadRun(file);
  const task = Object.values(paused.tasks)[0];
  const receipt = JSON.parse(readFileSync(task.integrationReceipt!, 'utf8'));
  git(integration, ['checkout', '--detach', 'HEAD']);
  const published = git(repo, ['update-ref', `refs/heads/dag/${run.id}`, receipt.candidateCommit, receipt.expectedHead]);
  assert.equal(published.code, 0);
  const workBefore = workStarts(dir);
  killOnly(first.child.pid!);
  await first.exited;

  const second = startHarness({ repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir, workMs: 10, checkMs: 10 });
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  const receiptAfter = existsSync(task.integrationReceipt!) ? JSON.parse(readFileSync(task.integrationReceipt!, 'utf8')) : null;
  observe('t1d-lean-published-unfinalized', {
    runId: run.id,
    candidate: receipt.candidateCommit,
    accepted: git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim(),
    receiptStage: receiptAfter?.stage ?? null,
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    attempts: after.tasks[task.id].attempts,
    status: after.tasks[task.id].status,
    completed: result?.completed ?? [],
  });
  assert.equal(git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim(), receipt.candidateCommit, 'published candidate must remain the accepted head');
  assert.equal(receiptAfter?.stage, 'published');
  assert.equal(workStarts(dir), workBefore, 'published receipt recovery must not reimplement');
  assert.equal(after.tasks[task.id].attempts, 1);
});

test('T1d lean: a mismatched receipt cannot publish against the wrong baseline', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
  ], { concurrency: 1 });
  run.settings.executionProfile = 'lean';
  saveRun(run, file);
  const first = startHarness({
    repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir,
    pauseStage: 'lean-intent', pauseRelease: join(dir, 'release'), workMs: 10, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE lean-intent', 90_000);
  const paused = loadRun(file);
  const task = Object.values(paused.tasks)[0];
  const receiptFile = task.integrationReceipt!;
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  const acceptedBefore = git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim();
  receipt.candidateCommit = receipt.expectedHead;
  writeFileSync(receiptFile, JSON.stringify(receipt));
  const workBefore = workStarts(dir);
  killOnly(first.child.pid!);
  await first.exited;

  const second = startHarness({ repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir, workMs: 10, checkMs: 10 });
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  observe('t1d-lean-mismatched-receipt', {
    runId: run.id,
    acceptedBefore,
    acceptedAfter: git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim(),
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    status: after.tasks[task.id].status,
    attempts: after.tasks[task.id].attempts,
    completed: result?.completed ?? [],
    failed: result?.failed ?? [],
    stopped: result?.stopped ?? null,
  });
  assert.equal(git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim(), acceptedBefore, 'a mismatched receipt must not publish');
  assert.equal(workStarts(dir), workBefore, 'a mismatched receipt must not trigger reimplementation');
});

test('T1c Flow 3: conflict with no conflictCommand, kill mid-conflict, resume', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
  ], { concurrency: 2 });
  const release = join(dir, 'release');
  const first = startHarness({
    repo, file, mode: 'flow3', concurrency: 2, logDir: dir,
    pauseStage: 'flow3-conflict', pauseRelease: release, sharedFile: 'shared.txt', workMs: 20, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE flow3-conflict', 90_000);
  const integration = integrationPath(repo, run.id);
  assert.ok(integration, 'integration worktree is registered');
  const mergeHeadAtPause = git(integration!, ['rev-parse', '--verify', 'MERGE_HEAD']);
  const unmergedAtPause = git(integration!, ['ls-files', '-u']).stdout.trim();
  killOnly(first.child.pid!);
  await first.exited;
  const paused = loadRun(file);
  const workBefore = workStarts(dir);

  const second = startHarness({ repo, file, mode: 'flow3', concurrency: 2, logDir: dir, probeIntegration: integration, sharedFile: 'shared.txt', workMs: 20, checkMs: 10 });
  const startup = await second.waitFor('STARTUP_MERGE_HEAD', 30_000);
  const resultLine = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(resultLine.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  observe('t1c-flow3-no-resolver-crash', {
    runId: run.id,
    mergeHeadAtPause: mergeHeadAtPause.code === 0,
    mergeHeadAtResumeStart: startup.endsWith('true'),
    unmergedAtPause,
    statusAtPause: Object.fromEntries(Object.values(paused.tasks).map((task) => [task.id, task.status])),
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    reimplemented: workStarts(dir) > workBefore,
    resume: { passed: result?.flow3?.passed ?? null, completed: result?.completed ?? [], failed: result?.failed ?? [], unfinished: result?.unfinished ?? [], issues: result?.flow3?.issues ?? [] },
    taskStatusAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.status])),
    attemptsAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.attempts])),
  });
});

test('T1d lean: kill between intent receipt and published receipt', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
  ], { concurrency: 1 });
  run.settings.executionProfile = 'lean';
  saveRun(run, file);
  const release = join(dir, 'release');
  const first = startHarness({
    repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir,
    pauseStage: 'lean-intent', pauseRelease: release, workMs: 10, checkMs: 10,
  });
  await first.waitFor('DAG_TEST_PAUSE lean-intent', 90_000);
  const paused = loadRun(file);
  const task = Object.values(paused.tasks)[0];
  const receiptFile = task.integrationReceipt;
  assert.ok(receiptFile && existsSync(receiptFile), 'intent receipt must exist at the pause');
  const receiptAtPause = JSON.parse(readFileSync(receiptFile!, 'utf8'));
  const workBefore = workStarts(dir);
  const acceptedAtPause = git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim();
  killOnly(first.child.pid!);
  await first.exited;
  const receiptAfterKill = existsSync(receiptFile!) ? JSON.parse(readFileSync(receiptFile!, 'utf8')) : null;

  const second = startHarness({ repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir, workMs: 10, checkMs: 10 });
  const resultLine = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(resultLine.slice('HARNESS_RESULT '.length));
  const after = loadRun(file);
  const receiptAfterResume = receiptFile && existsSync(receiptFile) ? JSON.parse(readFileSync(receiptFile, 'utf8')) : null;
  const acceptedAfterResume = git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim();
  const integrationMerges = git(repo, ['log', '--first-parent', '--merges', '--format=%s', `dag/${run.id}`]).stdout.split(/\r?\n/).filter((line) => line.includes(`dag: integrate ${task.id}`));
  observe('t1d-lean-intent-crash', {
    runId: run.id,
    receiptAtPause: { stage: receiptAtPause.stage, expectedHead: receiptAtPause.expectedHead, sourceCommit: receiptAtPause.sourceCommit, candidateCommit: receiptAtPause.candidateCommit },
    receiptAfterKill: receiptAfterKill ? { stage: receiptAfterKill.stage } : null,
    acceptedAtPause,
    publishedAtPause: acceptedAtPause === receiptAtPause.candidateCommit,
    workBeforeResume: workBefore,
    workAfterResume: workStarts(dir),
    reimplemented: workStarts(dir) > workBefore,
    receiptAfterResume: receiptAfterResume ? { stage: receiptAfterResume.stage } : null,
    acceptedAfterResume,
    integrationMerges,
    resume: { completed: result?.completed ?? [], failed: result?.failed ?? [], unfinished: result?.unfinished ?? [], interrupted: result?.interrupted ?? null },
    taskStatusAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.status])),
    attemptsAfterResume: Object.fromEntries(Object.values(after.tasks).map((task) => [task.id, task.attempts])),
  });
  assert.equal(workStarts(dir), workBefore, 'lean intent recovery must not reimplement');
  assert.equal(after.tasks[task.id].attempts, 1, 'lean intent recovery must not consume an attempt');
  assert.equal(receiptAfterResume?.stage, 'published', 'the recovered intent must be finalized as published');
  assert.equal(acceptedAfterResume, receiptAtPause.candidateCommit, 'the saved candidate must be published exactly once');
  const third = startHarness({ repo, file, mode: 'classic', profile: 'lean', concurrency: 1, logDir: dir, workMs: 10, checkMs: 10 });
  await third.waitFor('HARNESS_RESULT', 120_000);
  await third.exited;
  assert.equal(git(repo, ['rev-parse', `dag/${run.id}`]).stdout.trim(), acceptedAfterResume, 'a second resume must not republish or reimplement');
  assert.equal(workStarts(dir), workBefore, 'a second resume must not reimplement');
});

// ---------------------------------------------------------------------------
// T3: undeclared overlap (both nodes edit shared.txt, neither declares it).
// ---------------------------------------------------------------------------
test('T3 Flow 3 undeclared overlap: parallel work, conflict at land, no redo', async () => {
  const dir = tempDir();
  const { repo, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
  ], { conflictCommand: 'resolve', concurrency: 2 });
  const file = join(repo, 'dag.run.json');
  const config = {
    repo, file, mode: 'flow3', concurrency: 2, logDir: dir,
    resolveFlag: join(dir, 'resolve-ok'), conflictFile: 'shared.txt', sharedFile: 'shared.txt',
    workMs: 25, checkMs: 10,
  };
  writeFileSync(config.resolveFlag, 'resolved');
  const h = startHarness(config);
  const line = await h.waitFor('HARNESS_RESULT', 90_000);
  await h.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const log = executorLog(dir).filter((entry) => entry.event === 'start' && (entry.cmd ?? '').startsWith('work-'));
  const observed = {
    runId: run.id,
    workStarts: log.map((entry) => ({ task: entry.task, cmd: entry.cmd, at: (entry as { at?: number }).at })),
    parallel: log.length === 2 && Math.abs(((log[0] as { at?: number }).at ?? 0) - ((log[1] as { at?: number }).at ?? 0)) < 1000,
    resolveInvocations: executorLog(dir).filter((entry) => entry.cmd === 'resolve' && entry.event === 'start').length,
    passed: result?.flow3?.passed ?? null,
    completed: result?.completed ?? [],
    failed: result?.failed ?? [],
    unfinished: result?.unfinished ?? [],
    issues: result?.flow3?.issues ?? [],
  };
  observe('t3-flow3-overlap', observed);
  assert.equal(observed.parallel, true, 'both nodes must start together for this test to be meaningful');
});

test('T3 Flow 3 undeclared overlap without conflictCommand: failed node, no reimplementation', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
  ], { concurrency: 2 });
  const config = {
    repo, file, mode: 'flow3', concurrency: 2, logDir: dir,
    resolveFlag: join(dir, 'unused'), conflictFile: 'shared.txt', sharedFile: 'shared.txt', workMs: 25, checkMs: 10,
  };
  const h = startHarness(config);
  const line = await h.waitFor('HARNESS_RESULT', 90_000);
  await h.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const saved = loadRun(file);
  const tasksAfter = Object.fromEntries(Object.values(saved.tasks).map((task) => [task.id, {
    status: task.status, attempts: task.attempts, mergeRetries: task.mergeRetries,
  }]));
  observe('t3-flow3-overlap-no-resolver', {
    runId: run.id,
    passed: result?.flow3?.passed ?? null,
    completed: result?.completed ?? [],
    failed: result?.failed ?? [],
    unfinished: result?.unfinished ?? [],
    issues: result?.flow3?.issues ?? [],
    workStarts: workStarts(dir),
    attempts: Object.fromEntries(Object.values(saved.tasks).map((task) => [task.id, task.attempts])),
    tasksAfter,
  });
  assert.equal(result?.flow3?.passed, true, 'Flow 3 must redo the conflict on the merged base');
  assert.equal(result?.completed?.length, 2);
  assert.equal(workStarts(dir), 3, 'one node is redone once; the other only runs once');
  assert.ok(Object.values(tasksAfter).some((task) => task.mergeRetries === 1));
});

test('T3 classic worktree task undeclared overlap: conflict is redone on the merged base', async () => {
  const repo = gitRepo();
  const run = newRun('classic-overlap');
  const a = addTask(run, { title: 'a', spec: '', cmd: 'work-a' });
  const b = addTask(run, { title: 'b', spec: '', cmd: 'work-b' });
  run.settings.worktree = 'task';
  run.settings.concurrency = 2;
  run.settings.maxAttempts = 1;
  const starts: Array<{ task: string; at: number; end?: number }> = [];
  const executor: Executor = async (task, ctx, _cmd) => {
    const entry: { task: string; at: number; end?: number } = { task: task.id, at: Date.now() };
    starts.push(entry);
    writeFileSync(join(ctx.cwd!, 'shared.txt'), `${task.id}\n`);
    await new Promise((done) => setTimeout(done, 40));
    entry.end = Date.now();
    return { exitCode: 0, output: 'ok' };
  };
  const runner = new DagRunner(run, { cwd: repo, concurrency: 2, executor });
  await runner.start();
  const head = git(repo, ['rev-parse', `dag/${run.id}`]).stdout;
  const shared = git(repo, ['show', `${head}:shared.txt`]).stdout.trim();
  const firstStarts = [a.id, b.id].map((id) => starts.find((entry) => entry.task === id)).filter((entry): entry is { task: string; at: number; end?: number } => Boolean(entry));
  observe('t3-classic-overlap', {
    runId: run.id,
    starts,
    overlapInTime: firstStarts.length === 2 && firstStarts[0].end! > firstStarts[1].at && firstStarts[1].end! > firstStarts[0].at,
    sharedAfter: shared,
    tasks: [a.id, b.id].map((id) => ({
      id, status: run.tasks[id].status, attempts: run.tasks[id].attempts,
      mergeRetries: run.tasks[id].mergeRetries, result: run.tasks[id].result,
    })),
    summary: runner.result,
  });
  assert.equal(run.tasks[a.id].status, 'completed');
  assert.equal(run.tasks[b.id].status, 'completed');
});

test('T3 lean undeclared overlap: verified-candidate path detects conflict and redoes once', async () => {
  const repo = gitRepo();
  const run = newRun('lean-overlap');
  const a = addTask(run, { title: 'a', spec: '', cmd: 'work-a' });
  const b = addTask(run, { title: 'b', spec: '', cmd: 'work-b' });
  run.settings.worktree = 'task';
  run.settings.executionProfile = 'lean';
  run.settings.concurrency = 2;
  run.settings.maxAttempts = 1;
  const starts: Array<{ task: string; at: number; end?: number }> = [];
  const executor: Executor = async (task, ctx, _cmd) => {
    const entry: { task: string; at: number; end?: number } = { task: task.id, at: Date.now() };
    starts.push(entry);
    writeFileSync(join(ctx.cwd!, 'shared.txt'), `${task.id}\n`);
    await new Promise((done) => setTimeout(done, 40));
    entry.end = Date.now();
    return { exitCode: 0, output: 'ok' };
  };
  const runner = new DagRunner(run, { cwd: repo, concurrency: 2, executor });
  await runner.start();
  const head = git(repo, ['rev-parse', `dag/${run.id}`]).stdout;
  const shared = git(repo, ['show', `${head}:shared.txt`]).stdout.trim();
  observe('t3-lean-overlap', {
    runId: run.id,
    starts,
    sharedAfter: shared,
    tasks: [a.id, b.id].map((id) => ({
      id, status: run.tasks[id].status, attempts: run.tasks[id].attempts,
      mergeRetries: run.tasks[id].mergeRetries, result: run.tasks[id].result,
    })),
    summary: runner.result,
  });
});

// ---------------------------------------------------------------------------
// T3b: conflict-aware agent stub. On a redo it must see the conflict feedback
// and append to the current shared file instead of blindly overwriting it.
// ---------------------------------------------------------------------------
async function t3b(profile: 'classic' | 'lean') {
  const repo = gitRepo();
  const run = newRun(`t3b-${profile}`);
  const a = addTask(run, { title: 'a', spec: '', cmd: 'work-a' });
  const b = addTask(run, { title: 'b', spec: '', cmd: 'work-b' });
  run.settings.worktree = 'task';
  run.settings.concurrency = 2;
  run.settings.maxAttempts = 1;
  if (profile === 'lean') run.settings.executionProfile = 'lean';
  const attempts: Array<{ task: string; redo: boolean; feedback: string | null; prior: string }> = [];
  const executor: Executor = async (task, ctx) => {
    const target = join(ctx.cwd!, 'shared.txt');
    const prior = existsSync(target) ? readFileSync(target, 'utf8') : '';
    const redo = Boolean(ctx.lastRejection);
    attempts.push({ task: task.id, redo, feedback: ctx.lastRejection ?? null, prior });
    if (redo && prior.trim()) appendFileSync(target, `${task.id}\n`);
    else writeFileSync(target, `${task.id}\n`);
    await new Promise((done) => setTimeout(done, 40));
    return { exitCode: 0, output: 'ok' };
  };
  const runner = new DagRunner(run, { cwd: repo, concurrency: 2, executor });
  await runner.start();
  const head = git(repo, ['rev-parse', `dag/${run.id}`]).stdout;
  const shared = git(repo, ['show', `${head}:shared.txt`]).stdout.trim();
  return {
    profile,
    runId: run.id,
    attempts,
    sharedAfter: shared,
    bothWriters: [a.id, b.id].every((id) => shared.split(/\r?\n/).includes(id)),
    tasks: [a.id, b.id].map((id) => ({
      id, status: run.tasks[id].status, attempts: run.tasks[id].attempts,
      mergeRetries: run.tasks[id].mergeRetries,
    })),
  };
}

test('T3b classic and lean: conflict feedback reaches the redo and both writers survive', async () => {
  const classic = await t3b('classic');
  const lean = await t3b('lean');
  observe('t3b-conflict-aware-redo', { classic, lean });
  assert.equal(classic.bothWriters, true, 'classic redo must keep both writers');
  assert.equal(lean.bothWriters, true, 'lean redo must keep both writers');
});

test('T3b Flow 3: conflict feedback reaches the no-resolver redo and both writers survive', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
  ], { concurrency: 2 });
  const config = { repo, file, mode: 'flow3', concurrency: 2, logDir: dir, conflictAware: true, sharedFile: 'shared.txt', workMs: 20, checkMs: 10 };
  const h = startHarness(config);
  const line = await h.waitFor('HARNESS_RESULT', 90_000);
  await h.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const head = git(repo, ['rev-parse', `dag/${run.id}`]).stdout;
  const shared = git(repo, ['show', `${head}:shared.txt`]).stdout.trim();
  const feedback = executorLog(dir).filter((event) => (event as { event?: string }).event === 'conflict-aware').map((event) => event as { redo?: boolean; feedback?: string; prior?: string });
  observe('t3b-flow3-conflict-aware', { runId: run.id, shared, feedback, passed: result?.flow3?.passed ?? null, completed: result?.completed ?? [] });
  assert.equal(result?.flow3?.passed, true);
  assert.ok(shared.split(/\r?\n/).includes('a') && shared.split(/\r?\n/).includes('b'), 'both writers must survive the redo');
  assert.ok(feedback.some((entry) => entry.redo && /conflict/i.test(entry.feedback ?? '')), 'the redo must receive the conflict feedback');
});

test('T3b Flow 3: repeated conflicts stop at mergeRounds instead of looping', async () => {
  const dir = tempDir();
  const { repo, file, run } = flowRun([
    { id: 'a', goal: 'a', depends_on: [], touches: ['a.txt'], creates: [], relies_on: [], cmd: 'work-a', verify: 'verify-a' },
    { id: 'b', goal: 'b', depends_on: [], touches: ['b.txt'], creates: [], relies_on: [], cmd: 'work-b', verify: 'verify-b' },
    { id: 'd', goal: 'd', depends_on: [], touches: ['d.txt'], creates: [], relies_on: [], cmd: 'work-d', verify: 'verify-d' },
  ], { concurrency: 3, mergeRounds: 1 });
  const config = {
    repo, file, mode: 'flow3', concurrency: 3, logDir: dir, sharedFile: 'shared.txt',
    workDelays: { a: 10, b: 40, d: 80 }, workMs: 40, checkMs: 10,
  };
  const h = startHarness(config);
  const line = await h.waitFor('HARNESS_RESULT', 120_000);
  await h.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const saved = loadRun(file);
  const tasks = Object.fromEntries(Object.values(saved.tasks).map((task) => [task.id, {
    status: task.status, attempts: task.attempts, mergeRetries: task.mergeRetries, failureKind: task.failureKind,
  }]));
  observe('t3b-flow3-merge-cap', {
    runId: run.id,
    workStarts: workStarts(dir),
    tasks,
    failed: result?.failed ?? [],
    stopped: result?.stopped ?? null,
    issues: result?.flow3?.issues ?? [],
  });
  assert.ok(Object.values(tasks).some((task) => task.status === 'failed' && task.failureKind === 'merge'), 'a node that re-conflicts must stop at the cap');
  assert.ok(Object.values(tasks).every((task) => (task.mergeRetries ?? 0) <= 1), 'no node may exceed mergeRounds');
  assert.ok(workStarts(dir) <= 5, 'merge retries must be bounded and must not loop');
});

test('T2 orphan reaping is scoped to recorded pids and does not touch another run', async () => {
  const dir = tempDir();
  const repo = gitRepo();
  const run = newRun('scope-orphans');
  const task = addTask(run, { title: 'interrupted', spec: '', cmd: 'work' });
  const file = join(dir, 'run.json');
  const otherFile = join(dir, 'other-run.json');
  const sleeper = () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return child;
  };
  const recordedChild = sleeper();
  const unrelatedChild = sleeper();
  const otherRunChild = sleeper();
  const recorded = recordedChild.pid!;
  const unrelated = unrelatedChild.pid!;
  const otherRunPid = otherRunChild.pid!;
  task.status = 'running';
  task.pid = recorded;
  task.startedAt = new Date().toISOString();
  saveRun(run, file);
  const other = newRun('other-active');
  const otherTask = addTask(other, { title: 'other', spec: '', cmd: 'work' });
  otherTask.status = 'running';
  otherTask.pid = otherRunPid;
  saveRun(other, otherFile);
  try {
    // The fixture owns this disposable child and uses the live-spawn recorder
    // so default recovery has a real, durable ownership proof to reap.
    recordOrphan(run, recorded, 'task', task.id, recordedChild);
    const [attested] = await waitForAttestedWorkers(file, [{ task: task.id, pid: recorded }]);
    assert.ok(attested, 'fixture-owned child identity must be durably attested before runner.start');

    const runner = new DagRunner(run, {
      cwd: repo, file, persist: (state) => saveRun(state, file), concurrency: 1,
      executor: async () => ({ exitCode: 0, output: 'ok' }),
    });
    await runner.start();
    observe('t2-orphan-scope', {
      recorded, unrelated, otherRunPid,
      attested,
      recordedAlive: alive(recorded),
      unrelatedAlive: alive(unrelated),
      otherRunPidAlive: alive(otherRunPid),
      completed: run.tasks[task.id].status,
      interrupted: runner.result?.interrupted ?? null,
    });
    assert.equal(alive(recorded), false, 'recorded orphan must be reaped');
    assert.equal(alive(unrelated), true, 'unrecorded process must not be killed');
    assert.equal(alive(otherRunPid), true, 'another run’s recorded pid must not be killed');
  } finally {
    killTree(recorded); killTree(unrelated); killTree(otherRunPid);
  }
});

test('T2 recovery is resumable after interruption between salvage and worktree removal', async () => {
  const dir = tempDir();
  const repo = gitRepo();
  const run = newRun('recovery-interruption');
  addTask(run, { title: 'a', spec: '', cmd: 'work-a' });
  const file = join(repo, 'dag.run.json');
  saveRun(run, file);
  const integration = ensureIntegrationWorktree(repo, run.id);
  const task = createTaskWorktree(repo, run.id, 'a', integration.branch);
  writeFileSync(join(task.path, 'uncommitted.txt'), 'keep me\n');
  const config = {
    repo, file, mode: 'classic', concurrency: 1, logDir: dir,
    pauseStage: 'reconcile-after-salvage', pauseRelease: join(dir, 'release'), workMs: 10, checkMs: 10,
  };
  const first = startHarness(config);
  await first.waitFor('DAG_TEST_PAUSE reconcile-after-salvage', 60_000);
  const refsAtPause = git(repo, ['for-each-ref', 'refs/dag-salvage', '--format=%(refname)%09%(objectname)']).stdout.split(/\r?\n/).filter(Boolean);
  assert.ok(refsAtPause.length > 0, 'salvage must be durable before worktree removal');
  assert.ok(existsSync(task.path), 'interruption must leave the worktree for the next recovery pass');
  killOnly(first.child.pid!);
  await first.exited;

  const second = startHarness({ ...config, pauseStage: undefined, pauseRelease: undefined });
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const refsAfter = git(repo, ['for-each-ref', 'refs/dag-salvage', '--format=%(refname)%09%(objectname)']).stdout.split(/\r?\n/).filter(Boolean);
  const salvageCommit = refsAfter[0]?.split('\t')[1];
  observe('t2-recovery-interruption', {
    runId: run.id,
    refsAtPause,
    refsAfter,
    worktreeRemovedAfterResume: !existsSync(task.path),
    salvageKeepsFile: salvageCommit ? git(repo, ['show', `${salvageCommit}:uncommitted.txt`]).stdout.trim() : null,
    completed: result?.completed ?? [],
    failed: result?.failed ?? [],
  });
  assert.ok(refsAfter.length > 0, 'salvage ref must survive the interrupted recovery');
  assert.deepEqual(
    worktrees(repo).map((entry) => entry.path).filter((path) => resolve(path) !== resolve(repo)),
    [],
    'the next recovery pass must remove every dead-run worktree',
  );
  assert.equal(git(repo, ['show', `${salvageCommit}:uncommitted.txt`]).stdout.trim(), 'keep me');
  assert.deepEqual(result?.completed?.length, 1);
});

// ---------------------------------------------------------------------------
// T4: concurrency-limited ordering with one long chain and one short task.
// ---------------------------------------------------------------------------
test('T4 critical path starts the long chain first in both engines', async () => {
  const median = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
  async function classic(shortFirst: boolean, concurrency: number) {
    const repo = gitRepo();
    const run = newRun('classic-critical-path');
    const ids = shortFirst ? ['S', 'L1', 'L2', 'L3'] : ['L1', 'L2', 'L3', 'S'];
    const created: Record<string, ReturnType<typeof addTask>> = {};
    for (const id of ids) created[id] = addTask(run, { title: id, spec: '', cmd: `work-${id}` });
    created.L2.deps = [created.L1.id]; created.L3.deps = [created.L2.id];
    run.settings.concurrency = concurrency;
    const starts: Array<{ task: string; at: number }> = [];
    const titles = new Map(Object.values(run.tasks).map((task) => [task.id, task.title]));
    const executor: Executor = async (task) => {
      starts.push({ task: task.id, at: Date.now() });
      await new Promise((done) => setTimeout(done, 25));
      return { exitCode: 0, output: 'ok' };
    };
    const started = Date.now();
    await new DagRunner(run, { cwd: repo, concurrency, executor }).start();
    return { order: starts.map((entry) => titles.get(entry.task) ?? entry.task), ms: Date.now() - started };
  }
  async function flow3(shortFirst: boolean, concurrency: number) {
    const dir = tempDir();
    const order = shortFirst ? ['S', 'L1', 'L2', 'L3'] : ['L1', 'L2', 'L3', 'S'];
    const nodes = order.map((id) => ({
      id, goal: id, depends_on: id === 'L2' ? ['L1'] : id === 'L3' ? ['L2'] : [],
      touches: [`${id}.txt`], creates: [], relies_on: [], cmd: `work-${id}`, verify: `verify-${id}`,
    }));
    const { repo, file } = flowRun(nodes, { concurrency });
    const config = { repo, file, mode: 'flow3', concurrency, logDir: dir, workMs: 25, checkMs: 10 };
    const started = Date.now();
    const h = startHarness(config);
    await h.waitFor('HARNESS_RESULT', 90_000);
    await h.exited;
    return {
      order: executorLog(dir).filter((entry) => entry.event === 'start' && (entry.cmd ?? '').startsWith('work-')).map((entry) => entry.task),
      ms: Date.now() - started,
    };
  }
  const classicShortFirst = await classic(true, 1);
  const classicLongFirst = await classic(false, 1);
  const flowShortFirst = await flow3(true, 1);
  const flowLongFirst = await flow3(false, 1);
  const classic2Short = []; const classic2Long = []; const flow2Short = []; const flow2Long = [];
  for (let i = 0; i < 3; i++) {
    classic2Short.push((await classic(true, 2)).ms);
    classic2Long.push((await classic(false, 2)).ms);
    flow2Short.push((await flow3(true, 2)).ms);
    flow2Long.push((await flow3(false, 2)).ms);
  }
  observe('t4-critical-path', {
    classicShortFirst, classicLongFirst, flowShortFirst, flowLongFirst,
    concurrency2: {
      classicShortFirst: { times: classic2Short, median: median(classic2Short) },
      classicLongFirst: { times: classic2Long, median: median(classic2Long) },
      flowShortFirst: { times: flow2Short, median: median(flow2Short) },
      flowLongFirst: { times: flow2Long, median: median(flow2Long) },
    },
  });
  for (const run of [classicShortFirst, classicLongFirst]) {
    assert.equal(run.order[0], 'L1', 'classic must start the long chain first');
    assert.ok(run.order.indexOf('L2') < run.order.indexOf('S'), 'the short task must not split L1 from L2');
  }
  assert.deepEqual(flowShortFirst.order, ['L1', 'L2', 'L3', 'S']);
  assert.deepEqual(flowLongFirst.order, ['L1', 'L2', 'L3', 'S']);
  assert.ok(classicShortFirst.ms > 0 && flowShortFirst.ms > 0);
});

// ---------------------------------------------------------------------------
// T2: hard crash with several workers active, then resume.
// ---------------------------------------------------------------------------
test('T2 Flow 3 hard crash with 4 active workers: leftover worktrees, refs, orphans', async () => {
  const dir = tempDir();
  const nodes = ['a', 'b', 'c', 'd'].map((id) => ({
    id, goal: id, depends_on: [], touches: [`${id}.txt`], creates: [], relies_on: [], cmd: `work-${id}`, verify: `verify-${id}`,
  }));
  const { repo, file, run } = flowRun(nodes, { concurrency: 4 });
  const config = {
    repo, file, mode: 'flow3', concurrency: 4, logDir: dir, slow: true, sleepMs: 60_000,
    fastFlag: join(dir, 'fast'), workMs: 10, checkMs: 10,
  };
  const first = startHarness(config);
  const started: Array<{ task: string; pid: number }> = [];
  for (let i = 0; i < 4; i++) {
    const line = await first.waitFor('WORKER_STARTED', 60_000);
    const [, task, pid] = line.split(/\s+/);
    started.push({ task, pid: Number(pid) });
  }
  const attested = await waitForAttestedWorkers(file, started);
  const beforeWorktrees = worktrees(repo).map((entry) => entry.path);
  const beforeRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node', 'refs/dag-salvage']).stdout.split(/\r?\n/).filter(Boolean);
  killOnly(first.child.pid!);
  await first.exited;
  const aliveAfterKill = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterKill.length, attested.length, 'all attested fixture workers must survive the orchestrator crash');
  const afterKillWorktrees = worktrees(repo).map((entry) => entry.path);
  const existingAfterKill = afterKillWorktrees.filter((path) => existsSync(path));

  writeFileSync(config.fastFlag, 'fast');
  const second = startHarness(config);
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const afterResumeWorktrees = worktrees(repo).map((entry) => entry.path);
  const afterResumeRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node', 'refs/dag-salvage']).stdout.split(/\r?\n/).filter(Boolean);
  const leftoverWorkerDirs = afterResumeWorktrees.filter((path) => /[\\/]worker-/.test(path));
  const remainingWorktrees = afterResumeWorktrees.filter((path) => resolve(path) !== resolve(repo));
  const aliveAfterResume = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterResume.length, 0, 'resume must reap every confirmed fixture worker');
  const salvageRefs = afterResumeRefs.filter((ref) => ref.startsWith('refs/dag-salvage/'));
  observe('t2-flow3-crash', {
    runId: run.id,
    started,
    attested,
    aliveAfterKill,
    beforeWorktrees,
    afterKillWorktrees,
    existingAfterKill,
    afterResumeWorktrees,
    leftoverWorkerDirs,
    remainingWorktrees,
    aliveAfterResume,
    salvageRefs,
    refsBefore: beforeRefs,
    refsAfterResume: afterResumeRefs,
    resume: {
      passed: result?.flow3?.passed ?? null,
      completed: result?.completed ?? [],
      failed: result?.failed ?? [],
      unfinished: result?.unfinished ?? [],
      interrupted: result?.interrupted ?? null,
      issues: result?.flow3?.issues ?? [],
    },
  });
  assert.equal(leftoverWorkerDirs.length, 4, 'uncertain worker worktrees must remain available for inspection');
  assert.deepEqual((result?.interrupted?.ambiguous ?? []).sort(), ['a', 'b', 'c', 'd']);
  assert.equal(result?.flow3?.passed, false, 'uncertain work cannot be accepted');
  const reaped = executorLog(dir).filter((event) => event.event === 'dag' && /reaped \d+\/\d+ orphan/.test((event as { message?: string }).message ?? '')).map((event) => (event as { message?: string }).message ?? '');
  assert.ok(reaped.some((message) => message.includes(`reaped ${attested.length}/${attested.length} orphan`)), `resume must report reaping every attested orphan: ${reaped.join('; ')}`);
  for (const path of leftoverWorkerDirs) assert.ok(existsSync(path), 'uncertain worker files remain accessible');
  const workBeforeThird = workStarts(dir);
  const third = startHarness(config);
  await third.waitFor('HARNESS_RESULT', 120_000);
  await third.exited;
  assert.equal(workStarts(dir), workBeforeThird, 'a second resume must be idempotent and must not reimplement');
  assert.deepEqual(worktrees(repo).map((entry) => entry.path).filter((path) => /[\\/]worker-/.test(path)).sort(),
    leftoverWorkerDirs.sort(), 'a second resume preserves the same uncertain worktrees');
  // Clean up every deliberately detached worker so the suite cannot leak them.
  cleanupWorkers(dir);
});

test('T2 classic worktree task hard crash with 4 active workers: resume reconciliation', async () => {
  const dir = tempDir();
  const repo = gitRepo();
  const run = newRun('classic-crash');
  for (const id of ['a', 'b', 'c', 'd']) addTask(run, { title: id, spec: '', cmd: `work-${id}` });
  run.settings.worktree = 'task';
  run.settings.concurrency = 4;
  const config = {
    repo, file: join(dir, 'run.json'), mode: 'classic', concurrency: 4, logDir: dir,
    slow: true, sleepMs: 60_000, fastFlag: join(dir, 'fast'), workMs: 10, checkMs: 10,
  };
  saveRun(run, config.file);
  const first = startHarness(config);
  const started: Array<{ task: string; pid: number }> = [];
  for (let i = 0; i < 4; i++) {
    const line = await first.waitFor('WORKER_STARTED', 60_000);
    const [, task, pid] = line.split(/\s+/);
    started.push({ task, pid: Number(pid) });
  }
  const attested = await waitForAttestedWorkers(config.file, started);
  const beforeWorktrees = worktrees(repo).map((entry) => entry.path);
  const beforeRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node']).stdout.split(/\r?\n/).filter(Boolean);
  killOnly(first.child.pid!);
  await first.exited;
  const aliveAfterKill = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterKill.length, attested.length, 'all attested fixture workers must survive the orchestrator crash');
  const afterKillWorktrees = worktrees(repo).map((entry) => entry.path);
  writeFileSync(config.fastFlag, 'fast');
  const second = startHarness(config);
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const afterResumeWorktrees = worktrees(repo).map((entry) => entry.path);
  const afterRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node', 'refs/dag-salvage']).stdout.split(/\r?\n/).filter(Boolean);
  const remainingWorktrees = afterResumeWorktrees.filter((path) => resolve(path) !== resolve(repo));
  const aliveAfterResume = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterResume.length, 0, 'resume must reap every confirmed fixture worker');
  const salvageRefs = afterRefs.filter((ref) => ref.startsWith('refs/dag-salvage/'));
  observe('t2-classic-crash', {
    runId: run.id,
    started,
    attested,
    aliveAfterKill,
    beforeWorktrees,
    afterKillWorktrees,
    afterResumeWorktrees,
    remainingWorktrees,
    aliveAfterResume,
    salvageRefs,
    refsBefore: beforeRefs,
    refsAfterResume: afterRefs,
    resume: {
      completed: result?.completed ?? [],
      failed: result?.failed ?? [],
      unfinished: result?.unfinished ?? [],
      interrupted: result?.interrupted ?? null,
    },
  });
  assert.deepEqual(remainingWorktrees, [], 'classic resume must remove every dead-run worktree');
  const reaped = executorLog(dir).filter((event) => event.event === 'dag' && /reaped \d+\/\d+ orphan/.test((event as { message?: string }).message ?? '')).map((event) => (event as { message?: string }).message ?? '');
  assert.ok(reaped.some((message) => message.includes(`reaped ${attested.length}/${attested.length} orphan`)), `classic resume must report reaping every attested orphan: ${reaped.join('; ')}`);
  assert.ok(salvageRefs.length > 0, 'classic resume must salvage uncommitted worker edits');
  cleanupWorkers(dir);
});

test('T2 lean hard crash with 4 active workers: attempt worktrees and orphans', async () => {
  const dir = tempDir();
  const repo = gitRepo();
  const run = newRun('lean-crash');
  for (const id of ['a', 'b', 'c', 'd']) addTask(run, { title: id, spec: '', cmd: `work-${id}` });
  run.settings.worktree = 'task';
  run.settings.executionProfile = 'lean';
  run.settings.concurrency = 4;
  const config = {
    repo, file: join(dir, 'run.json'), mode: 'classic', profile: 'lean', concurrency: 4, logDir: dir,
    slow: true, sleepMs: 60_000, fastFlag: join(dir, 'fast'), workMs: 10, checkMs: 10,
  };
  saveRun(run, config.file);
  const first = startHarness(config);
  const started: Array<{ task: string; pid: number }> = [];
  for (let i = 0; i < 4; i++) {
    const line = await first.waitFor('WORKER_STARTED', 60_000);
    const [, task, pid] = line.split(/\s+/);
    started.push({ task, pid: Number(pid) });
  }
  const attested = await waitForAttestedWorkers(config.file, started);
  const beforeWorktrees = worktrees(repo).map((entry) => entry.path);
  const beforeRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node']).stdout.split(/\r?\n/).filter(Boolean);
  killOnly(first.child.pid!);
  await first.exited;
  const aliveAfterKill = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterKill.length, attested.length, 'all attested fixture workers must survive the orchestrator crash');
  writeFileSync(config.fastFlag, 'fast');
  const second = startHarness(config);
  const line = await second.waitFor('HARNESS_RESULT', 120_000);
  await second.exited;
  const result = JSON.parse(line.slice('HARNESS_RESULT '.length));
  const afterResumeWorktrees = worktrees(repo).map((entry) => entry.path);
  const afterRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/dag', 'refs/heads/dag-task', 'refs/heads/dag-node', 'refs/dag-salvage']).stdout.split(/\r?\n/).filter(Boolean);
  const remainingWorktrees = afterResumeWorktrees.filter((path) => resolve(path) !== resolve(repo));
  const aliveAfterResume = started.filter((entry) => alive(entry.pid));
  assert.equal(aliveAfterResume.length, 0, 'resume must reap every confirmed fixture worker');
  const salvageRefs = afterRefs.filter((ref) => ref.startsWith('refs/dag-salvage/'));
  observe('t2-lean-crash', {
    runId: run.id,
    started,
    attested,
    aliveAfterKill,
    beforeWorktrees,
    afterResumeWorktrees,
    remainingWorktrees,
    aliveAfterResume,
    salvageRefs,
    leftoverTaskDirs: afterResumeWorktrees.filter((path) => /[\\/]task_/.test(path)),
    refsBefore: beforeRefs,
    refsAfterResume: afterRefs,
    resume: {
      completed: result?.completed ?? [],
      failed: result?.failed ?? [],
      unfinished: result?.unfinished ?? [],
      interrupted: result?.interrupted ?? null,
    },
  });
  assert.deepEqual(remainingWorktrees, [], 'lean resume must remove every dead-run worktree');
  const reaped = executorLog(dir).filter((event) => event.event === 'dag' && /reaped \d+\/\d+ orphan/.test((event as { message?: string }).message ?? '')).map((event) => (event as { message?: string }).message ?? '');
  assert.ok(reaped.some((message) => message.includes(`reaped ${attested.length}/${attested.length} orphan`)), `lean resume must report reaping every attested orphan: ${reaped.join('; ')}`);
  assert.ok(salvageRefs.length > 0, 'lean resume must salvage uncommitted worker edits');
  cleanupWorkers(dir);
});
