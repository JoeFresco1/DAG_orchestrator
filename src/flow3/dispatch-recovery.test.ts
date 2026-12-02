import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DagRunner, shellExecutor } from '../runner.js';
import { gitRepo } from '../test-helpers.js';
import { git } from '../git-worktree.js';
import { addTask, loadRun, newRun, recoverInterrupted, resolveAmbiguousAttempt, retryTask, saveRun } from '../store.js';
import { compileFlowPlan } from './graph.js';

const ok = { exitCode: 0, output: 'ok' };
const fixed = 'export const amount = 42;\n';
const runnerUrl = new URL('../runner.js', import.meta.url).href;
const storeUrl = new URL('../store.js', import.meta.url).href;

function fixture() {
  const cwd = gitRepo(), file = join(cwd, 'dag.run.json');
  writeFileSync(join(cwd, 'check.mjs'), "import {amount} from './amount.mjs'; if(amount!==42){console.error('DOMAIN_AMOUNT_MISMATCH');process.exit(1)}console.log('amount verified');\n");
  git(cwd, ['add', 'check.mjs']);
  git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'immutable check']);
  const { run } = compileFlowPlan({ version: 3, title: 'dispatch crash', nodes: [
    { id: 'amount', goal: 'Return the required amount', depends_on: [], touches: ['amount.mjs'], creates: ['amount.mjs'], relies_on: [], cmd: 'implement', verify: 'node check.mjs' },
    { id: 'peer', goal: 'Independent work', depends_on: [], touches: ['peer.txt'], creates: [], relies_on: [], cmd: 'implement', verify: 'git diff --check' },
  ], settings: { waveChecks: ['git diff --check'], finalChecks: ['node check.mjs'] } });
  run.settings.concurrency = 1;
  return { cwd, file, run, effects: `${cwd}.dispatch-side-effects.log` };
}

for (const boundary of ['before result capture', 'after result capture'] as const)
test(`a crash ${boundary} holds the worker until explicit resolution`, { timeout: 90_000 }, async () => {
  const f = fixture();
  f.run.tasks.amount.prepareCmd = 'git diff --check';
  saveRun(f.run, f.file);
  const beforeCapture = boundary === 'before result capture';
  const childSource =
    'import { DagRunner, shellExecutor } from ' + JSON.stringify(runnerUrl) + ';\n' +
    'import { loadRun, saveRun } from ' + JSON.stringify(storeUrl) + ';\n' +
    'import { appendFileSync, writeFileSync } from "node:fs";\n' +
    'import { join } from "node:path";\n' +
    'const [file, cwd, effects] = process.argv.slice(1);\n' +
    'const run = loadRun(file), real = shellExecutor(cwd);\n' +
    'await new DagRunner(run, { cwd, file, persist: state => saveRun(state, file), executor: async (task, ctx, cmd) => {\n' +
    (beforeCapture ? '' : '  if (task.id === "amount" && ctx.env.DAG_PHASE === "verify") process.exit(73);\n') +
    '  if (ctx.env.DAG_PHASE === "work") {\n' +
    '    if (task.id === "amount") {\n' +
    '      appendFileSync(effects, "amount worker applied its external side effect\\n");\n' +
    '      writeFileSync(join(ctx.cwd, "amount.mjs"), ' + JSON.stringify(fixed) + ');\n' +
    (beforeCapture
      ? '      return { get exitCode() { process.exit(73); }, output: "worker returned" };\n'
      : '      return { exitCode: 0, output: "worker returned" };\n') +
    '    }\n' +
    '    writeFileSync(join(ctx.cwd, "peer.txt"), "independent");\n' +
    '    return { exitCode: 0, output: "ok" };\n' +
    '  }\n' +
    '  return real(task, ctx, cmd);\n' +
    '} }).start();';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childSource, f.file, f.cwd, f.effects],
    { encoding: 'utf8', timeout: 90_000, windowsHide: true });
  assert.equal(child.status, 73, child.stderr);

  const crashed = loadRun(f.file);
  assert.equal(crashed.tasks.amount.status, 'running');
  assert.equal(crashed.tasks.amount.attempts, 1);
  const interruptedWorker = crashed.tasks.amount.nodeState!.worker!;
  const marker = crashed.tasks.amount.dispatchHistory!.at(-1)!;
  assert.equal(marker.attempt, 1);
  assert.equal(marker.phase, 'work');
  assert.equal(marker.disposition, beforeCapture ? 'ambiguous' : 'captured');
  assert.ok(marker.dispatchedAt, 'the dispatch marker is durable before the executor runs');
  assert.equal(readFileSync(f.effects, 'utf8').trim().split('\n').length, 1);

  // Restart: the ambiguous attempt is held, never silently replayed, while the
  // independent node keeps running.
  const real = shellExecutor(f.cwd);
  const held = new DagRunner(crashed, { cwd: f.cwd, file: f.file, persist: run => saveRun(run, f.file), executor: async (task, ctx, cmd) => {
    if (ctx.env!.DAG_PHASE === 'work') {
      assert.notEqual(task.id, 'amount', 'held dispatched work must not be re-dispatched');
      writeFileSync(join(ctx.cwd!, 'peer.txt'), 'independent');
      return ok;
    }
    return real(task, ctx, cmd);
  } });
  await held.start();
  const heldState = loadRun(f.file);
  assert.equal(heldState.tasks.amount.status, 'failed');
  assert.equal(heldState.tasks.amount.attempts, 1, 'no silent replay of the crashed attempt');
  assert.ok(existsSync(join(interruptedWorker, 'amount.mjs')), 'unverified worker files remain available for inspection');
  assert.match(heldState.tasks.amount.result!, /Ambiguous external work from attempt 1/);
  assert.match(heldState.tasks.amount.result!, /resolve-ambiguous amount/);
  assert.match(heldState.tasks.amount.result!, /safe-to-repeat/);
  assert.deepEqual(held.result?.interrupted.ambiguous, ['amount']);
  assert.equal(heldState.tasks.peer.status, 'completed', 'independent nodes continue while dispatched work is held');
  assert.equal(held.result?.flow3?.passed, false);
  assert.equal(readFileSync(f.effects, 'utf8').trim().split('\n').length, 1, 'no second side effect without explicit resolution');
  // Normal retry must not bypass the hold — not for the task, nor its cascade.
  assert.throws(() => retryTask(heldState, 'amount'), /ambiguous external work; resolve it with dag resume --resolve-ambiguous amount/);
  assert.throws(() => retryTask(heldState, 'amount', true), /ambiguous external work/);

  // Deliberate, documented resolution through the CLI surface.
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const refused = spawnSync(process.execPath, [cli, 'resume', '--file', f.file, '--resolve-ambiguous', 'amount',
    '--resolution', 'repeat-anyway', '--reason', 'nope'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.notEqual(refused.status, 0, 'only safe-to-repeat is an accepted resolution');
  assert.match(refused.stderr, /must be safe-to-repeat/);
  assert.equal(loadRun(f.file).tasks.amount.status, 'failed', 'a refused resolution leaves the task held');
  const resolved = spawnSync(process.execPath, [cli, 'resume', '--file', f.file, '--resolve-ambiguous', 'amount',
    '--resolution', 'safe-to-repeat', '--reason', 'the fixture worker only performs an idempotent local file write'],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.match(resolved.stdout, /resolved 1 ambiguous task\(s\) as safe-to-repeat: amount/);
  const resolvedState = loadRun(f.file);
  assert.equal(resolvedState.tasks.amount.status, 'pending');
  assert.equal(resolvedState.tasks.amount.dispatchHistory!.at(-1)!.disposition, 'resolved');
  assert.equal(resolvedState.tasks.amount.dispatchHistory!.at(-1)!.resolution, 'safe-to-repeat');
  assert.match(resolvedState.tasks.amount.dispatchHistory!.at(-1)!.resolutionReason!, /idempotent/);
  assert.throws(() => resolveAmbiguousAttempt(resolvedState, 'amount', 'twice'), /no unresolved ambiguous work attempt/);

  // Exactly one more attempt, only because the operator recorded the decision.
  const final = new DagRunner(loadRun(f.file), { cwd: f.cwd, file: f.file, persist: run => saveRun(run, f.file), executor: async (task, ctx, cmd) => {
    if (ctx.env!.DAG_PHASE === 'work') {
      if (task.id === 'amount') {
        appendFileSync(f.effects, 'resolved replay applied the same side effect once\n');
        writeFileSync(join(ctx.cwd!, 'amount.mjs'), fixed);
      } else writeFileSync(join(ctx.cwd!, 'peer.txt'), 'independent');
      return ok;
    }
    return real(task, ctx, cmd);
  } });
  await final.start();
  const done = loadRun(f.file);
  assert.equal(final.result?.flow3?.passed, true, JSON.stringify(final.result));
  assert.equal(done.tasks.amount.status, 'completed');
  assert.equal(done.tasks.amount.attempts, 2, 'two attempts total: the crashed one and the explicitly resolved replay');
  const lines = readFileSync(f.effects, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /resolved replay/);
  const history = done.tasks.amount.dispatchHistory!.filter(record => record.phase === 'work');
  assert.deepEqual(history.map(record => record.disposition), ['resolved', 'captured']);
  assert.equal(history[1]!.attempt, 2);
  assert.equal(history[1]!.exitCode, 0);
  assert.equal(git(f.cwd, ['show', `dag/${done.id}:amount.mjs`]).stdout, fixed.trim());
});

test('recovery distinguishes pre-dispatch, captured and legacy interrupted attempts', () => {
  const base = () => {
    const run = newRun('interrupted states');
    run.settings.executionProfile = 'flow3';
    return run;
  };
  // A crash before the executor ran is safe to requeue, not hold.
  const pre = base();
  const a = addTask(pre, { title: 'pre', spec: '', cmd: 'work' });
  pre.tasks[a.id].status = 'running';
  pre.tasks[a.id].attempts = 1;
  pre.tasks[a.id].attemptsInCycle = 1;
  pre.tasks[a.id].dispatchHistory = [{ attempt: 1, attemptId: 'd1', phase: 'work', disposition: 'not-dispatched', createdAt: new Date().toISOString() }];
  const preResult = recoverInterrupted(pre);
  assert.deepEqual(preResult.requeued, [a.id]);
  assert.deepEqual(preResult.ambiguous, []);
  assert.equal(pre.tasks[a.id].status, 'pending');
  assert.equal(pre.tasks[a.id].attempts, 1);
  assert.equal(pre.tasks[a.id].attemptsInCycle, 0);
  assert.match(pre.tasks[a.id].result!, /before work dispatch/);
  // A captured nonzero exit retains the ordinary failure recovery path.
  const captured = base();
  const b = addTask(captured, { title: 'captured', spec: '', cmd: 'work' });
  captured.tasks[b.id].status = 'running';
  captured.tasks[b.id].attempts = 1;
  captured.tasks[b.id].dispatchHistory = [{ attempt: 1, attemptId: 'd2', phase: 'work', disposition: 'captured', createdAt: new Date().toISOString(), exitCode: 1 }];
  assert.deepEqual(recoverInterrupted(captured).ambiguous, []);
  const acceptedNonzero = base();
  acceptedNonzero.settings.failOnNonZeroExit = false;
  const tolerated = addTask(acceptedNonzero, { title: 'tolerated', spec: '', cmd: 'work' });
  tolerated.status = 'running';
  tolerated.attempts = 1;
  tolerated.dispatchHistory = [{ attempt: 1, attemptId: 'nonzero', phase: 'work', disposition: 'captured', createdAt: new Date().toISOString(), exitCode: 1 }];
  assert.deepEqual(recoverInterrupted(acceptedNonzero).ambiguous, [tolerated.id], 'an accepted nonzero result must not be silently replayed');
  for (const phase of ['setup', 'resolve'] as const) {
    const interrupted = base();
    const entry = addTask(interrupted, { title: phase, spec: '', cmd: 'work' });
    entry.status = 'running';
    entry.attempts = 1;
    entry.dispatchHistory = [{ attempt: 1, attemptId: phase, phase, disposition: 'captured', createdAt: new Date().toISOString(), exitCode: 0 }];
    if (phase === 'resolve') entry.nodeState = { candidate: { commit: 'abc', base: 'def', attempt: 1, definition: 'x' } };
    assert.deepEqual(recoverInterrupted(interrupted).ambiguous, [entry.id], `captured ${phase} must not silently replay`);
  }
  // A pre-marker interrupted attempt (crashed before this fix) is held, not replayed.
  const legacy = base();
  const c = addTask(legacy, { title: 'legacy', spec: '', cmd: 'work' });
  legacy.tasks[c.id].status = 'running';
  legacy.tasks[c.id].attempts = 2;
  legacy.tasks[c.id].pid = 999999;
  const legacyResult = recoverInterrupted(legacy);
  assert.deepEqual(legacyResult.requeued, []);
  assert.deepEqual(legacyResult.ambiguous, [c.id]);
  assert.equal(legacy.tasks[c.id].status, 'failed');
  assert.ok(legacy.orphanLedger.some(entry => entry.pid === 999999), 'ambiguous recovery retains the orphan identity');
  assert.equal(legacy.tasks[c.id].dispatchHistory!.at(-1)!.recoveredAsAmbiguous, 'legacy-missing-dispatch-record');
  assert.throws(() => retryTask(legacy, c.id), /ambiguous external work/);
  assert.throws(() => resolveAmbiguousAttempt(legacy, c.id, '  '), /requires an explicit --reason/);
  resolveAmbiguousAttempt(legacy, c.id, 'verified the external system: no effect was applied');
  assert.equal(legacy.tasks[c.id].status, 'pending');
  assert.equal(legacy.tasks[c.id].dispatchHistory!.at(-1)!.disposition, 'resolved');
  assert.deepEqual(recoverInterrupted(legacy).ambiguous, [], 'a resolved attempt no longer holds');
});

test('a resolved task does not relaunch while its prior worker may still be alive', { timeout: 90_000 }, async () => {
  const f = fixture();
  const task = f.run.tasks.amount;
  task.attempts = 1;
  task.attemptsInCycle = 1;
  task.status = 'pending';
  task.dispatchHistory = [{ attempt: 1, attemptId: 'resolved', phase: 'work', disposition: 'resolved', createdAt: new Date().toISOString() }];
  f.run.orphanLedger.push({ pid: process.pid, startTime: null, source: 'task', ref: 'amount', recordedAt: new Date().toISOString() });
  saveRun(f.run, f.file);
  const real = shellExecutor(f.cwd);
  const runner = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: run => saveRun(run, f.file), killOrphansOnResume: false,
    executor: async (worker, ctx, cmd) => {
      if (ctx.env!.DAG_PHASE === 'work') {
        assert.notEqual(worker.id, 'amount', 'the potentially live worker must not be relaunched');
        writeFileSync(join(ctx.cwd!, 'peer.txt'), 'independent');
        return ok;
      }
      return real(worker, ctx, cmd);
    } });
  await runner.start();
  assert.match(f.run.tasks.amount.result!, /Prior worker process may still be running/);
  assert.equal(f.run.tasks.amount.attempts, 1);
  assert.equal(f.run.tasks.peer.status, 'completed');
});
