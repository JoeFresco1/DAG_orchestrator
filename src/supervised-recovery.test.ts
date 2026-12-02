import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { compileFlowPlan } from './flow3/graph.js';
import { git } from './git-worktree.js';
import { cliEntryArgs } from './launcher.js';
import { killOrphans, loadRun, newRun, readLock, saveRun } from './store.js';
import { gitRepo, tempDir } from './test-helpers.js';

test('supervised server holds an uncertain crash until explicit reconciliation, then investigates a failure', { timeout: 180_000 }, async () => {
  const cwd = gitRepo(), file = join(cwd, 'dag.run.json');
  const scratch = tempDir(), marker = join(scratch, 'started.txt');
  writeFileSync(join(cwd, 'work.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    const marker = ${JSON.stringify(marker)};
    if (!existsSync(marker)) {
      writeFileSync(marker, String(process.ppid));
      setTimeout(() => {}, 90_000);
    } else {
      writeFileSync('amount.mjs', 'export const amount = 41;\\n');
    }
  `);
  writeFileSync(join(cwd, 'check.mjs'), `
    import { amount } from './amount.mjs';
    if (amount !== 42) { console.error('DOMAIN_AMOUNT_MISMATCH'); process.exitCode = 1; }
  `);
  writeFileSync(join(cwd, 'recovery.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    if (process.env.DAG_PHASE === 'investigate') {
      const state = JSON.parse(readFileSync(join(dirname(process.env.DAG_FILE), 'dag.run.d', 'state.json'), 'utf8'));
      const claim = Object.values(state.flowState.investigations).at(-1);
      writeFileSync(process.env.DAG_REVIEW_OUTPUT, JSON.stringify({
        action: 'repair', fingerprint: claim.fingerprint, reason: 'Owned implementation returns 41 instead of 42',
        diagnostic: 'DOMAIN_AMOUNT_MISMATCH', file: 'amount.mjs', excerpt: 'amount = 41'
      }));
    } else if (process.env.DAG_PHASE === 'repair') {
      writeFileSync('amount.mjs', 'export const amount = 42;\\n');
    } else {
      process.exitCode = 1;
    }
  `);
  for (const args of [['add', 'work.mjs', 'check.mjs', 'recovery.mjs'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'recovery fixture']]) {
    const result = git(cwd, args);
    assert.equal(result.code, 0, result.stderr);
  }
  const { run } = compileFlowPlan({ version: 3, title: 'supervised recovery', nodes: [{
    id: 'amount', goal: 'Return 42', depends_on: [], touches: ['amount.mjs'], creates: ['amount.mjs'],
    relies_on: [], cmd: 'node work.mjs', verify: 'node check.mjs',
  }], settings: { waveChecks: ['git diff --check'], finalChecks: ['node check.mjs'], repairCommand: 'node recovery.mjs' } });
  saveRun(run, file);

  const supervisor = spawn(process.execPath, [...cliEntryArgs(), 'serve', '--supervise', '--file', file],
    { cwd, env: { ...process.env, DAG_REGISTRY: join(scratch, 'projects.json') }, windowsHide: true });
  let output = '';
  supervisor.stdout.on('data', chunk => { output += chunk; });
  supervisor.stderr.on('data', chunk => { output += chunk; });
  const closed = new Promise<void>(resolve => supervisor.once('close', () => resolve()));
  async function waitUntil(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 70_000;
    while (!predicate()) {
      assert.equal(supervisor.exitCode, null, output);
      assert.ok(Date.now() < deadline, output);
      await delay(50);
    }
  }
  let interrupted: ReturnType<typeof loadRun> | undefined;
  try {
    await waitUntil(() => existsSync(marker) && loadRun(file).orphanLedger.some(entry => entry.identitySource === 'spawn'));
    const first = loadRun(file);
    interrupted = first;
    const owner = readLock(file)?.pid;
    assert.equal(first.tasks.amount.status, 'running');
    assert.ok(owner && owner !== supervisor.pid && owner !== process.pid);
    assert.equal(Number(readFileSync(marker, 'utf8')), owner);
    process.kill(owner, 'SIGKILL');

    await waitUntil(() => loadRun(file).tasks.amount.status === 'failed' && !readLock(file));
    const held = loadRun(file);
    assert.match(held.tasks.amount.result ?? '', /Ambiguous external work/);
    assert.equal(held.tasks.amount.attempts, 1, 'supervisor must not silently replay the worker');
    const resolution = spawnSync(process.execPath, [...cliEntryArgs(), 'resume', '--file', file,
      '--resolve-ambiguous', 'amount', '--resolution', 'safe-to-repeat', '--reason', 'fixture only writes a local test file'],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.equal(resolution.status, 0, resolution.stderr);
    const continuation = spawnSync(process.execPath, [...cliEntryArgs(), 'run', '--file', file],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 90_000 });
    assert.equal(continuation.status, 0, continuation.stderr || continuation.stdout);
    const recovered = loadRun(file);
    assert.equal(recovered.id, run.id);
    assert.equal(recovered.tasks.amount.attempts, 2);
    assert.equal(recovered.flowState?.nodeRepairs?.amount.used, 1);
    const decisions = Object.values(recovered.flowState?.investigations ?? {});
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].decision?.action, 'repair');
    assert.match(output, /restarting .* after the runner exited \(1\/2\)/);
    assert.equal(git(cwd, ['show', `dag/${run.id}:amount.mjs`]).stdout, 'export const amount = 42;');
  } finally {
    supervisor.kill();
    await closed;
    if (interrupted) killOrphans(interrupted);
  }
});

test('supervisor stops after its two restart attempts', () => {
  const scratch = tempDir(), file = join(scratch, 'dag.run.json');
  const run = newRun('broken viewer configuration');
  saveRun(run, file);
  const result = spawnSync(process.execPath, [...cliEntryArgs(), 'serve', '--supervise', '--file', file, '--port', '65536'], {
    env: { ...process.env, DAG_REGISTRY: join(scratch, 'projects.json') }, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.match(/after the runner exited/g)?.length, 2, result.stderr);
  assert.match(result.stderr, /restart limit reached/);
  assert.equal(loadRun(file).id, run.id);
});
