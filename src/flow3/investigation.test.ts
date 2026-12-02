import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DagRunner, shellExecutor, type Executor } from '../runner.js';
import { gitRepo } from '../test-helpers.js';
import { git } from '../git-worktree.js';
import { killOrphans, killPid, loadRun, orphanedPids, recoverInterrupted, recordOrphan, resolveAmbiguousAttempt, retryTask, saveRun } from '../store.js';
import { compileFlowPlan } from './graph.js';
import { validateFlowSettings, type FlowSettings } from './contracts.js';

const ok = { exitCode: 0, output: 'ok' };
const broken = 'export const amount = 41;\n', fixed = 'export const amount = 42;\n';
function fixture(settings: FlowSettings = {}, checkFile = 'check.mjs') {
  const cwd = gitRepo(), file = join(cwd, 'dag.run.json');
  writeFileSync(join(cwd, checkFile), "import {amount} from './amount.mjs'; if(amount!==42){console.error('DOMAIN_AMOUNT_MISMATCH');process.exit(1)}console.log('amount verified');\n");
  git(cwd, ['add', checkFile]);
  git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'immutable check']);
  const { run } = compileFlowPlan({ version: 3, title: 'last resort', nodes: [
    { id: 'amount', goal: 'Return the required amount', depends_on: [], touches: ['amount.mjs'], creates: ['amount.mjs'], relies_on: [], cmd: 'implement', verify: `node ${checkFile}` },
    { id: 'peer', goal: 'Independent work', depends_on: [], touches: ['peer.txt'], creates: [], relies_on: [], cmd: 'implement', verify: 'git diff --check' },
  ], settings: { waveChecks: ['git diff --check'], finalChecks: [`node ${checkFile}`], repairCommand: 'agent {spec}', ...settings } });
  return { cwd, file, run };
}
type Fixture = ReturnType<typeof fixture>;
function proposal(f: Fixture, action = 'repair') {
  return { action, fingerprint: Object.values(f.run.flowState!.investigations!).at(-1)!.fingerprint,
    reason: 'The implementation returns 41 while the existing behavioral check requires 42',
    diagnostic: 'DOMAIN_AMOUNT_MISMATCH', file: 'amount.mjs', excerpt: 'amount = 41' };
}
function runner(f: Fixture, investigation?: Executor, repair = true) {
  const real = shellExecutor(f.cwd), calls: string[] = [];
  const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: state => saveRun(state, f.file), executor: async (t, c, cmd) => {
    const phase = c.env!.DAG_PHASE!; calls.push(phase);
    if (phase === 'work') { writeFileSync(join(c.cwd!, t.id === 'amount' ? 'amount.mjs' : 'peer.txt'), t.id === 'amount' ? broken : 'independent'); return ok; }
    if (phase === 'investigate') {
      assert.equal(c.readOnly, true);
      assert.equal(loadRun(f.file).flowState!.nodeRepairs!.amount?.used ?? 0, 0);
      assert.equal(Object.values(loadRun(f.file).flowState!.investigations!).at(-1)!.status, 'started');
      if (investigation) return investigation(t, c, cmd);
      writeFileSync(c.reviewOutputFile!, JSON.stringify(proposal(f))); return ok;
    }
    if (phase === 'repair') { if (repair) writeFileSync(join(c.cwd!, 'amount.mjs'), fixed); return ok; }
    return real(t, c, cmd);
  } });
  return { r, calls };
}

test('last-resort simulated LLM diagnoses an unfamiliar failure; real checks and integration still decide acceptance', async () => {
  const f = fixture(), { r, calls } = runner(f); await r.start();
  assert.equal(r.result?.flow3?.passed, true, JSON.stringify(r.result));
  assert.equal(f.run.flowState!.productComplete, true);
  assert.equal(calls.filter(p => p === 'investigate').length, 1);
  assert.equal(calls.filter(p => p === 'repair').length, 1);
  assert.equal(f.run.tasks.amount.attempts, 1); assert.equal(f.run.tasks.peer.status, 'completed');
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1); assert.equal(f.run.flowState!.repairRound, 0);
  const record = Object.values(loadRun(f.file).flowState!.investigations!)[0];
  assert.equal(record.status, 'finished'); assert.equal(record.decision!.action, 'repair');
  assert.ok(existsSync(record.outputFile)); assert.equal(existsSync(record.workspace!), false);
  assert.equal(f.run.tasks.amount.nodeState!.latestFailedChecks![0].passed, false);
  assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:amount.mjs`]).stdout, fixed.trim());
});

test('an unresolved live worker from an earlier resume still holds investigation', async () => {
  const f = fixture();
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
  assert.ok(child.pid);
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  try {
    recordOrphan(f.run, child.pid, 'task', 'amount');
    const { r, calls } = runner(f);
    await r.start();
    assert.equal(calls.filter(phase => phase === 'investigate').length, 0);
    assert.equal(f.run.tasks.peer.status, 'completed');
    assert.equal(r.result?.flow3?.passed, false);
    assert.ok(f.run.orphanLedger.some(entry => entry.pid === child.pid));
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
    await closed;
  }
});

function workRecoveryFixture(mode: 'unknown' | 'exhausted' | 'retry' | 'protected' | 'unowned' | 'auth' | 'dispute' | 'quota') {
  const f = fixture(mode === 'protected' ? { repairProtectedPaths: ['amount.mjs'] } : mode === 'quota' ? { quotaReservePercent: 5 } : {});
  delete f.run.tasks.peer;
  f.run.tasks.amount.model = 'selected-model';
  f.run.tasks.amount.variant = 'xhigh';
  if (mode === 'unknown') {
    f.run.tasks.amount.node!.touches.push('amount.test.mjs');
    f.run.tasks.amount.node!.creates.push('amount.test.mjs');
  }
  f.run.settings.concurrency = 1;
  const real = shellExecutor(f.cwd), calls: string[] = [];
  const diagnostic = mode === 'exhausted' || mode === 'retry' ? 'AssertionError: amount rejected' : 'Unexpected application worker exit';
  const note = '// Useful implementation already saved\n';
  const quotaProbe = mode === 'quota' ? async () => ({ observedAt: Date.now(), remainingPercent: calls.includes('investigate') ? 5 : 80 }) : undefined;
  const runner = new DagRunner(f.run, { cwd: f.cwd, file: f.file, quotaProbe, persist: state => saveRun(state, f.file), executor: async (task, context, command) => {
    const phase = context.env!.DAG_PHASE!, cwd = context.cwd!;
    calls.push(phase);
    if (phase === 'work') {
      if (mode === 'retry' && calls.filter(call => call === 'work').length > 1) {
        writeFileSync(join(cwd, 'amount.mjs'), fixed + note);
        return ok;
      }
      writeFileSync(join(cwd, 'amount.mjs'), broken + note);
      if (mode === 'unknown') writeFileSync(join(cwd, 'amount.test.mjs'), '// New test owned by this task\n');
      if (mode === 'unowned') writeFileSync(join(cwd, 'not-owned.txt'), 'keep for inspection');
      return { exitCode: 1, output: mode === 'auth' ? 'HTTP 401 authentication failed' : diagnostic };
    }
    if (phase === 'investigate') {
      assert.equal(context.readOnly, true);
      assert.equal(task.model, 'selected-model');
      assert.equal(task.variant, 'xhigh');
      assert.match(readFileSync(join(cwd, 'amount.mjs'), 'utf8'), /Useful implementation already saved/);
      const persisted = loadRun(f.file).flowState!;
      const claim = Object.values(persisted.investigations!).at(-1)!;
      assert.equal(claim.status, 'started');
      const response = mode === 'dispute' ? { action: 'hold', fingerprint: claim.fingerprint, reason: 'Cause is inconclusive' }
        : { ...proposal(f), diagnostic, fingerprint: claim.fingerprint };
      writeFileSync(context.reviewOutputFile!, JSON.stringify(response));
      return ok;
    }
    if (phase === 'repair') {
      assert.equal(task.model, 'selected-model');
      assert.equal(task.variant, 'xhigh');
      assert.equal(loadRun(f.file).flowState!.nodeRepairs!.amount.used, 1);
      const path = join(cwd, 'amount.mjs');
      writeFileSync(path, readFileSync(path, 'utf8').replace('amount = 41', 'amount = 42'));
      return ok;
    }
    return real(task, context, command);
  } });
  return { ...f, runner, calls };
}

test('work recovery diagnoses the first unfamiliar failure or a concrete failure after the normal retry', async () => {
  await Promise.all((['unknown', 'exhausted', 'retry'] as const).map(async mode => {
    const f = workRecoveryFixture(mode);
    await f.runner.start();
    assert.equal(f.runner.result?.flow3?.passed, true, JSON.stringify(f.runner.result));
    const workCalls = f.calls.filter(phase => ['work', 'investigate', 'repair'].includes(phase));
    assert.deepEqual(workCalls, mode === 'unknown' ? ['work', 'investigate', 'repair']
      : mode === 'exhausted' ? ['work', 'work', 'investigate', 'repair'] : ['work', 'work']);
    assert.equal(f.run.tasks.amount.attempts, mode === 'unknown' ? 1 : 2);
    assert.equal(f.run.flowState!.nodeRepairs?.amount?.used ?? 0, mode === 'retry' ? 0 : 1);
    if (mode !== 'retry') assert.equal(f.run.flowState!.nodeRepairs!.amount.history[0].failedChecks[0].origin, 'work');
    assert.equal(f.run.flowState!.repairRound, 0);
    assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:amount.mjs`]).stdout, (fixed + '// Useful implementation already saved\n').trim());
    if (mode === 'unknown') assert.match(git(f.cwd, ['show', `dag/${f.run.id}:amount.test.mjs`]).stdout, /New test owned by this task/);
  }));
});

test('work recovery holds before dispatch if a failed worker weakens an existing check in its own scope', async () => {
  const checkFile = 'prove-amount.mjs';
  const f = fixture({}, checkFile);
  delete f.run.tasks.peer;
  f.run.tasks.amount.node!.touches.push(checkFile);
  const calls: string[] = [], real = shellExecutor(f.cwd);
  const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: state => saveRun(state, f.file), executor: async (task, ctx, command) => {
    const phase = ctx.env!.DAG_PHASE!;
    calls.push(phase);
    if (phase === 'work') {
      const check = join(ctx.cwd!, checkFile);
      writeFileSync(join(ctx.cwd!, 'amount.mjs'), broken);
      writeFileSync(check, readFileSync(check, 'utf8').replace('!==42', '!==41'));
      return { exitCode: 1, output: 'Unexpected application worker exit' };
    }
    return real(task, ctx, command);
  } });
  await r.start();
  assert.deepEqual(calls.filter(phase => ['investigate', 'repair', 'verify'].includes(phase)), []);
  assert.equal(r.result?.flow3?.passed, false);
  assert.match(f.run.tasks.amount.result!, /pre-existing verification input: prove-amount.mjs/);
  assert.match(git(f.cwd, ['show', `${f.run.tasks.amount.commit}:${checkFile}`]).stdout, /!==41/);
  assert.match(git(f.cwd, ['show', `dag/${f.run.id}:${checkFile}`]).stdout, /!==42/);
});

test('work recovery preserves failed source and holds for protected edits, scope violations, auth, quota, or a disputed diagnosis', async () => {
  await Promise.all((['protected', 'unowned', 'auth', 'dispute', 'quota'] as const).map(async mode => {
    const f = workRecoveryFixture(mode);
    await f.runner.start();
    assert.equal(f.runner.result?.flow3?.passed, false, mode);
    assert.equal(f.run.tasks.amount.status, 'failed', mode);
    assert.deepEqual(f.calls.filter(phase => ['work', 'investigate', 'repair'].includes(phase)), mode === 'dispute' || mode === 'quota' ? ['work', 'investigate'] : ['work'], mode);
    assert.equal(f.run.flowState!.nodeRepairs?.amount?.used ?? 0, 0, mode);
    assert.match(git(f.cwd, ['show', `${f.run.tasks.amount.commit}:amount.mjs`]).stdout, /Useful implementation already saved/, mode);
  }));
});

function interruptedWorkRecovery() {
  const f = fixture();
  delete f.run.tasks.peer;
  saveRun(f.run, f.file);
  const script = `
    import { DagRunner, shellExecutor } from ${JSON.stringify(new URL('../runner.js', import.meta.url).href)};
    import { loadRun, saveRun } from ${JSON.stringify(new URL('../store.js', import.meta.url).href)};
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const [file, cwd] = process.argv.slice(1), run = loadRun(file), real = shellExecutor(cwd);
    await new DagRunner(run, { cwd, file, persist: state => saveRun(state, file), executor: async (task, ctx, cmd) => {
      switch (ctx.env.DAG_PHASE) {
        case 'work':
          writeFileSync(join(ctx.cwd, 'amount.mjs'), ${JSON.stringify(broken)});
          return { exitCode: 1, output: 'Unexpected application worker exit' };
        case 'investigate':
          writeFileSync(ctx.reviewOutputFile, JSON.stringify({ action: 'repair', fingerprint: Object.values(run.flowState.investigations)[0].fingerprint,
            reason: 'Incorrect saved amount', diagnostic: 'Unexpected application worker exit', file: 'amount.mjs', excerpt: 'amount = 41' }));
          return { exitCode: 0, output: 'diagnosed' };
        case 'repair':
          writeFileSync(join(ctx.cwd, 'amount.mjs'), ${JSON.stringify(fixed)});
          process.exit(73);
        default: return real(task, ctx, cmd);
      }
    } }).start();`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.file, f.cwd], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.equal(child.status, 73, child.stderr);
  f.run = loadRun(f.file);
  return f;
}

test('work recovery resumes and verifies edits after process death without another worker or recovery dispatch', async () => {
  const f = interruptedWorkRecovery();
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1);
  assert.equal(f.run.tasks.amount.attempts, 1);
  const real = shellExecutor(f.cwd), calls: string[] = [];
  const resumed = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: state => saveRun(state, f.file), executor: (task, ctx, cmd) => {
    calls.push(ctx.env!.DAG_PHASE!);
    return real(task, ctx, cmd);
  } });
  await resumed.start();
  assert.ok(!calls.some(phase => ['work', 'investigate', 'repair'].includes(phase)));
  assert.equal(resumed.result?.flow3?.passed, true, JSON.stringify(resumed.result));
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1);
  assert.equal(f.run.tasks.amount.attempts, 1);
});

test('work recovery refuses old saved repair state whose baseline already contains a weakened verifier', async () => {
  const f = interruptedWorkRecovery();
  const state = f.run.tasks.amount.nodeState!;
  const check = join(state.worker!, 'check.mjs');
  const weakened = readFileSync(check, 'utf8').replace('!==42', '!==41');
  writeFileSync(check, weakened);
  // A previous runner could record the edited verifier as part of its pre-repair snapshot.
  state.repairBaseline!.files = state.repairBaseline!.files.map(([file, digest]) =>
    [file, file === 'check.mjs' ? createHash('sha256').update(weakened).digest('hex') : digest]);
  saveRun(f.run, f.file);

  const calls: string[] = [], real = shellExecutor(f.cwd);
  const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: run => saveRun(run, f.file), executor: (task, context, command) => {
    calls.push(context.env!.DAG_PHASE!);
    return real(task, context, command);
  } });
  await r.start();
  assert.deepEqual(calls.filter(phase => ['work', 'investigate', 'repair', 'verify'].includes(phase)), []);
  assert.equal(r.result?.flow3?.passed, false);
  assert.match(f.run.tasks.amount.result!, /pre-existing verification input: check.mjs/);
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1);
  assert.match(git(f.cwd, ['show', `dag/${f.run.id}:check.mjs`]).stdout, /!==42/);
});

test('invalid, speculative, protected, transcript-only and source-mutating proposals hold; independent work continues', async () => {
  for (const mode of ['malformed', 'speculative', 'protected', 'transcript', 'mutation', 'hold', 'extra-command', 'wrong-identity', 'provider']) {
    const f = fixture();
    const { r, calls } = runner(f, async (_t, c) => {
      const p = proposal(f);
      if (mode === 'provider') return { exitCode: 1, output: 'HTTP 503 provider temporarily unavailable' };
      if (mode === 'wrong-identity') p.fingerprint = 'another failure';
      if (mode === 'speculative') p.excerpt = 'imaginary source';
      if (mode === 'protected') p.file = 'check.mjs';
      if (mode === 'mutation') writeFileSync(join(c.cwd!, 'amount.mjs'), fixed);
      if (mode === 'hold') p.action = 'hold';
      const response = mode === 'extra-command' ? { ...p, command: 'replace tests' } : p;
      if (mode !== 'transcript') writeFileSync(c.reviewOutputFile!, mode === 'malformed' ? '{' : JSON.stringify(response));
      return { exitCode: 0, output: JSON.stringify(p) };
    });
    await r.start();
    assert.equal(f.run.tasks.amount.status, 'failed', mode); assert.equal(f.run.tasks.peer.status, 'completed');
    assert.equal(r.result?.flow3?.passed, false); assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 0);
    assert.equal(calls.includes('repair'), false); assert.equal(f.run.flowState!.productComplete, false);
    const n = calls.filter(p => p === 'investigate').length;
    f.run = loadRun(f.file);
    const resumed = runner(f); await resumed.r.start();
    assert.equal(resumed.calls.includes('investigate'), false);
    assert.equal(Object.keys(f.run.flowState!.investigations!).length, n);
  }
});

test('an unchanged rejected investigation remains claimed across explicit retry', async () => {
  const f = fixture(); delete f.run.tasks.peer;
  const first = runner(f, async (_t, c) => { writeFileSync(c.reviewOutputFile!, '{'); return ok; });
  await first.r.start();
  assert.equal(first.calls.filter(p => p === 'investigate').length, 1);
  f.run = loadRun(f.file); retryTask(f.run, 'amount');
  const next = runner(f); await next.r.start();
  assert.equal(next.calls.includes('investigate'), false);
  assert.equal(Object.keys(f.run.flowState!.investigations!).length, 1);
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 0);
  assert.equal(f.run.tasks.amount.status, 'failed');
});

test('a diagnosis cannot pass a failed check or replenish an unsuccessful repair', async () => {
  const f = fixture(), { r, calls } = runner(f, undefined, false); await r.start();
  assert.equal(r.result?.flow3?.passed, false); assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1);
  assert.equal(calls.filter(p => p === 'investigate').length, 1); assert.equal(calls.filter(p => p === 'repair').length, 1);
  f.run = loadRun(f.file); retryTask(f.run, 'amount'); const resumed = runner(f); await resumed.r.start();
  assert.equal(resumed.calls.includes('investigate'), false); assert.equal(resumed.calls.includes('repair'), false);
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 1); assert.equal(f.run.flowState!.productComplete, false);
});

test('known resource, permission and human gates, disabled investigation and exhausted budgets never dispatch an investigator', async () => {
  for (const mode of ['human approval required', 'HTTP 503 provider temporarily unavailable', 'authentication failed', 'disabled', 'exhausted']) {
    const f = fixture(mode === 'disabled' ? { failureInvestigation: false } : mode === 'exhausted' ? { nodeRepairRounds: 0 } : {});
    const real = shellExecutor(f.cwd); let investigations = 0;
    const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: s => saveRun(s, f.file), executor: async (t, c, cmd) => {
      if (c.env!.DAG_PHASE === 'work') { writeFileSync(join(c.cwd!, t.id === 'amount' ? 'amount.mjs' : 'peer.txt'), t.id === 'amount' ? broken : 'peer'); return ok; }
      if (c.env!.DAG_PHASE === 'investigate') { investigations++; return ok; }
      if (cmd === 'node check.mjs' && !['disabled', 'exhausted'].includes(mode)) return { exitCode: 1, output: mode };
      return real(t, c, cmd);
    } });
    await r.start(); assert.equal(investigations, 0, mode); assert.equal(r.result?.flow3?.passed, false);
  }
  assert.ok(validateFlowSettings({ failureInvestigation: 'yes' }).length);
  assert.ok(validateFlowSettings({ phaseTimeouts: { investigate: 60001 } }).length);
});

test('investigator processes use existing durable orphan inspection and cleanup', async () => {
  const f = fixture();
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
  const pid = child.pid!;
  try {
    f.run.flowState = { version: 3, repairRound: 0, checkpoints: [], issues: [], investigations: {
      claimed: { status: 'started', fingerprint: 'failure', command: 'agent', task: 'amount', source: 'source', at: new Date().toISOString(), outputFile: join(f.cwd, 'response.json'), pid },
    } };
    recordOrphan(f.run, pid, 'investigation', 'claimed', child);
    const entry = f.run.orphanLedger.find(item => item.pid === pid)!;
    const deadline = Date.now() + 5_000;
    while (!entry.startTime && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(entry.startTime && entry.identitySource === 'spawn', 'live child identity is attested before recovery');
    saveRun(f.run, f.file); f.run = loadRun(f.file);
    assert.deepEqual(orphanedPids(f.run), [pid]);
    assert.deepEqual(recoverInterrupted(f.run).orphanPids, [pid]);
    const result = killOrphans(f.run); assert.deepEqual(result, [{ pid, killed: true }]);
    assert.deepEqual(orphanedPids(f.run), []);
    assert.equal(f.run.flowState!.investigations!.claimed.status, 'started');
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
  } finally { if (child.exitCode === null && child.signalCode === null) killPid(pid); }
});

test('an unfamiliar final defect routes through existing checkpoint repair intent and lifetime charge', async () => {
  const f = fixture({ repairRounds: 1 }); f.run.tasks.amount.node!.verify = 'git diff --check';
  const real = shellExecutor(f.cwd); let investigations = 0, repairs = 0;
  const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: s => saveRun(s, f.file), executor: async (t, c, cmd) => {
    if (c.env!.DAG_PHASE === 'work' && !t.node!.repair_of) { writeFileSync(join(c.cwd!, t.id === 'amount' ? 'amount.mjs' : 'peer.txt'), t.id === 'amount' ? broken : 'peer'); return ok; }
    if (c.env!.DAG_PHASE === 'investigate') { investigations++; writeFileSync(c.reviewOutputFile!, JSON.stringify(proposal(f))); return ok; }
    if (c.env!.DAG_PHASE === 'repair') { repairs++; writeFileSync(join(c.cwd!, 'amount.mjs'), fixed); return ok; }
    return real(t, c, cmd);
  } });
  await r.start();
  assert.equal(r.result?.flow3?.passed, true, JSON.stringify(r.result)); assert.equal(investigations, 1); assert.equal(repairs, 1);
  assert.equal(f.run.flowState!.repairRound, 1); assert.equal(f.run.flowState!.repairIntents!.length, 1);
  assert.ok(f.run.flowState!.checkpoints.some(c => !c.passed && c.results.some(r => !r.passed)));
});

test('new investigation respects the configured quota reserve without charging a repair', async () => {
  const f = fixture({ quotaReservePercent: 5 });
  delete f.run.tasks.peer; f.run.settings.concurrency = 1;
  const real = shellExecutor(f.cwd); let probes = 0, investigations = 0;
  const r = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist: s => saveRun(s, f.file),
    quotaProbe: async () => ({ observedAt: Date.now(), remainingPercent: ++probes === 1 ? 80 : 5 }),
    executor: async (t, c, cmd) => {
      if (c.env!.DAG_PHASE === 'work') { writeFileSync(join(c.cwd!, 'amount.mjs'), broken); return ok; }
      if (c.env!.DAG_PHASE === 'investigate') { investigations++; return ok; }
      return real(t, c, cmd);
    },
  });
  await r.start(); assert.equal(investigations, 0); assert.equal(probes, 2);
  assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 0);
  assert.match(f.run.tasks.amount.nodeState!.decision!.reason, /quota reserve/);
  assert.equal(r.result?.flow3?.passed, false);
});

test('process death after claim or diagnosis preserves the investigation and never repeats its provider dispatch', async () => {
  for (const boundary of ['started', 'finished']) {
    const f = fixture(); f.run.settings.concurrency = 1; saveRun(f.run, f.file);
    const script = `
      import {DagRunner,shellExecutor} from ${JSON.stringify(new URL('../runner.js', import.meta.url).href)};
      import {loadRun,saveRun} from ${JSON.stringify(new URL('../store.js', import.meta.url).href)};
      import {writeFileSync,appendFileSync} from 'node:fs';import {join} from 'node:path';
      const [file,cwd]=process.argv.slice(1),run=loadRun(file),real=shellExecutor(cwd);
      await new DagRunner(run,{cwd,file,persist:s=>{saveRun(s,file);if(Object.values(s.flowState?.investigations??{}).some(i=>i.status===${JSON.stringify(boundary)}))process.exit(71)},executor:async(t,c,cmd)=>{
        if(c.env.DAG_PHASE==='work'){writeFileSync(join(c.cwd,t.id==='amount'?'amount.mjs':'peer.txt'),t.id==='amount'?${JSON.stringify(broken)}:'peer');return {exitCode:0,output:'simulated worker'}}
        if(c.env.DAG_PHASE==='investigate'){appendFileSync(join(cwd,'investigator-calls.log'),'call\\n');writeFileSync(c.reviewOutputFile,JSON.stringify({action:'repair',fingerprint:Object.values(run.flowState.investigations).at(-1).fingerprint,reason:'wrong amount',diagnostic:'DOMAIN_AMOUNT_MISMATCH',file:'amount.mjs',excerpt:'amount = 41'}));return {exitCode:0,output:'simulated diagnosis'}}
        return real(t,c,cmd);
      }}).start();`;
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.file, f.cwd], { encoding: 'utf8', windowsHide: true, timeout: 90000 });
    assert.equal(died.status, 71, died.stderr);
    f.run = loadRun(f.file); const record = Object.values(f.run.flowState!.investigations!)[0];
    assert.equal(record.status, boundary); assert.equal(f.run.flowState!.nodeRepairs!.amount.used, 0);
    assert.deepEqual(recoverInterrupted(f.run).ambiguous, ['amount']);
    assert.equal(f.run.tasks.amount.attempts, 1);
    // The fixture's coding command only overwrites the same local source file.
    // Resolve that hold to exercise investigation reuse independently.
    resolveAmbiguousAttempt(f.run, 'amount', 'the fixture only overwrites the same local source file');
    saveRun(f.run, f.file);
    const resumed = runner(f); await resumed.r.start();
    assert.equal(resumed.calls.includes('investigate'), false);
    assert.equal(Object.keys(f.run.flowState!.investigations!).length, 1);
    assert.equal(f.run.flowState!.productComplete, boundary === 'finished', JSON.stringify(resumed.r.result));
    assert.equal(f.run.flowState!.nodeRepairs!.amount.used, boundary === 'finished' ? 1 : 0);
    assert.equal(existsSync(join(f.cwd, 'investigator-calls.log')) ? readFileSync(join(f.cwd, 'investigator-calls.log'), 'utf8') : '', boundary === 'finished' ? 'call\n' : '');
  }
});
