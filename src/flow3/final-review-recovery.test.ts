import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { git } from '../git-worktree.js';
import { DagRunner, shellExecutor } from '../runner.js';
import { loadRun, saveRun } from '../store.js';
import { gitRepo } from '../test-helpers.js';
import type { FlowSettings } from './contracts.js';
import { compileFlowPlan } from './graph.js';

const doc = 'docs/contract.md';
const stale = 'No standalone preflight API is implemented.\n';
const updated = 'The standalone preflight API is implemented. Host integration is pending.\n';
const finding = `${doc} denies the existence of the preflight API exported by core.mjs`;
const ok = { exitCode: 0, output: 'ok' };

function fixture(settings: FlowSettings = {}) {
  const cwd = gitRepo(), file = join(cwd, 'dag.run.json');
  writeFileSync(join(cwd, 'check.mjs'), "import assert from 'node:assert/strict'; import {preflight} from './core.mjs'; assert.equal(preflight(), 'ready'); console.log('preflight verified');\n");
  git(cwd, ['add', 'check.mjs']);
  git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'immutable behavioral check']);
  const { run } = compileFlowPlan({ version: 3, title: 'Recover stale integration docs', nodes: [
    { id: 'contract', goal: 'Record the initial API surface', depends_on: [], touches: [doc], creates: [doc], relies_on: [], cmd: 'implement', verify: 'git diff --check' },
    { id: 'core', goal: 'Export the standalone preflight API', depends_on: ['contract'], touches: ['core.mjs'], creates: ['core.mjs'], relies_on: [doc], cmd: 'implement', verify: 'node check.mjs' },
  ], settings: { waveChecks: ['git diff --check'], finalChecks: ['node check.mjs'], repairCommand: 'agent {spec}', ...settings } });
  Object.assign(run.settings, { finalReview: 'run', finalReviewCmd: 'review', concurrency: 1 });
  return { cwd, file, run };
}

function runner(f: ReturnType<typeof fixture>, mode: 'repair' | 'dispute' | 'different-finding' | 'no-verdict' | 'outside-scope' | 'quota' = 'repair', interruptAtIntent = false) {
  const real = shellExecutor(f.cwd), calls: string[] = [];
  const packets: { task: string; diff: string; files: string; head: string; checkout: string }[] = [];
  const persist = (run: typeof f.run) => {
    saveRun(run, f.file);
    if (interruptAtIntent && run.flowState?.repairIntents?.some(intent => intent.status === 'pending')) {
      interruptAtIntent = false;
      throw Error('Fixture interrupted after recording repair authority');
    }
  };
  const quotaProbe = mode === 'quota' ? async () => ({ observedAt: Date.now(), remainingPercent: calls.includes('repair') ? 5 : 80 }) : undefined;
  const runner = new DagRunner(f.run, { cwd: f.cwd, file: f.file, persist, quotaProbe, executor: async (task, context, command) => {
    const phase = context.env!.DAG_PHASE!;
    const cwd = context.cwd!;
    calls.push(phase);
    if (phase === 'work') {
      if (task.id === 'contract') {
        mkdirSync(dirname(join(cwd, doc)), { recursive: true });
        writeFileSync(join(cwd, doc), stale);
      } else {
        writeFileSync(join(cwd, 'core.mjs'), "export const preflight = () => 'ready';\n");
      }
      return ok;
    }
    if (phase === 'review') {
      assert.equal(context.readOnly, true);
      packets.push({ task: task.id, diff: readFileSync(context.diffFile!, 'utf8'), files: context.files!, head: context.diffHead!, checkout: git(cwd, ['rev-parse', 'HEAD']).stdout });
      const reason = readFileSync(join(cwd, doc), 'utf8').trim() === stale.trim() ? finding : mode === 'different-finding' ? `${doc} still omits a fact` : undefined;
      const output = mode === 'no-verdict' ? finding : reason ? `${reason}\nVERDICT: FAIL: ${reason}` : 'VERDICT: PASS';
      return { exitCode: 0, output };
    }
    if (phase === 'investigate') {
      assert.equal(context.readOnly, true);
      const persisted = loadRun(f.file).flowState!;
      assert.equal(persisted.reviewHistory!.at(-1)!.status, 'fail');
      const claim = Object.values(persisted.investigations!).at(-1)!;
      assert.equal(claim.status, 'started');
      const response = mode === 'dispute'
        ? { action: 'hold', fingerprint: claim.fingerprint, reason: 'The claim needs adjudication' }
        : { action: 'repair', fingerprint: claim.fingerprint, reason: 'The integrated API contradicts the discovery document', diagnostic: finding, file: doc, excerpt: stale.trim() };
      writeFileSync(context.reviewOutputFile!, JSON.stringify(response));
      return ok;
    }
    if (phase === 'repair') {
      const intent = loadRun(f.file).flowState!.repairIntents!.at(-1)!;
      assert.deepEqual(intent.context.scope, [doc]);
      assert.equal(intent.context.failedChecks[0].origin, 'final-review');
      assert.equal(intent.context.charge.used, 1);
      writeFileSync(join(cwd, doc), updated);
      if (mode === 'outside-scope') writeFileSync(join(cwd, 'core.mjs'), 'export const preflight = () => null;\n');
      return ok;
    }
    return real(task, context, command);
  } });
  return { runner, calls, packets };
}

test('final review recovery repairs the stale owned document and repeats final verification on a different commit', async () => {
  const f = fixture(), { runner: r, calls } = runner(f);
  await r.start();
  assert.equal(r.result?.flow3?.passed, true, JSON.stringify(r.result));
  const flow = loadRun(f.file).flowState!;
  assert.deepEqual(flow.reviewHistory!.map(review => review.status), ['fail', 'pass']);
  const finals = flow.checkpoints.filter(check => check.kind === 'final');
  assert.equal(finals.length, 2);
  assert.ok(finals.every(check => check.passed && check.results.some(result => result.command === 'node check.mjs' && result.passed)));
  assert.notEqual(finals[0].identity!.source, finals[1].identity!.source);
  assert.deepEqual(flow.reviewHistory!.map(review => review.identity), finals.map(check => check.identity!.digest));
  assert.deepEqual(calls.filter(phase => ['review', 'investigate', 'repair'].includes(phase)), ['review', 'investigate', 'repair', 'review']);
  assert.equal(flow.repairRound, 1);
  assert.equal(f.run.tasks.contract.attempts, 1);
  assert.equal(f.run.tasks.core.attempts, 1);
  assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:${doc}`]).stdout, updated.trim());
});

test('per-task re-review sends the repaired file at the accepted revision and keeps the other task diff scoped', async () => {
  const f = fixture();
  f.run.settings.finalReview = 'per-task';
  const { runner: r, packets } = runner(f);
  await r.start();
  assert.equal(r.result?.flow3?.passed, true, JSON.stringify(r.result));
  const contract = packets.filter(packet => packet.task === 'contract');
  assert.equal(contract.length, 2);
  assert.ok(contract[0].diff.includes(`+${stale.trim()}`));
  assert.ok(contract[1].diff.includes(`+${updated.trim()}`));
  assert.ok(!contract[1].diff.includes(stale.trim()));
  assert.equal(contract[1].files, doc);
  assert.equal(contract[1].head, contract[1].checkout);
  const core = packets.find(packet => packet.task === 'core')!;
  assert.equal(core.files, 'core.mjs');
  assert.equal(core.head, f.run.tasks.core.diffHead);
  assert.ok(!core.diff.includes(doc));
});

test('final review recovery holds on a protected file, a dispute, an absent verdict, or exhausted recovery authority', async () => {
  await Promise.all((['protected', 'dispute', 'no-verdict', 'disabled', 'exhausted'] as const).map(async mode => {
    const f = fixture(mode === 'protected' ? { repairProtectedPaths: [doc] } : mode === 'disabled' ? { failureInvestigation: false } : mode === 'exhausted' ? { repairRounds: 0 } : {});
    const execution = runner(f, mode === 'dispute' || mode === 'no-verdict' ? mode : 'repair');
    await execution.runner.start();
    assert.equal(execution.runner.result?.flow3?.reviewStatus, 'fail', mode);
    assert.equal(execution.runner.result?.flow3?.passed, false, mode);
    assert.equal(f.run.flowState!.repairRound, 0, mode);
    assert.equal(execution.calls.includes('repair'), false, mode);
    assert.equal(execution.calls.includes('investigate'), mode === 'protected' || mode === 'dispute', mode);
    assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:${doc}`]).stdout, stale.trim(), mode);
  }));
});

test('final review recovery rejects edits outside its authorized file', async () => {
  const f = fixture(), { runner: r, calls } = runner(f, 'outside-scope');
  await r.start();
  assert.equal(r.result?.flow3?.passed, false);
  assert.equal(calls.filter(phase => phase === 'repair').length, 1);
  assert.match(f.run.tasks[f.run.flowState!.repairIntents![0].id].result!, /outside allowed scope: core.mjs/);
  assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:${doc}`]).stdout, stale.trim());
});

test('final review recovery stays bounded across rephrased findings and resume', async () => {
  const f = fixture(), { runner: first, calls } = runner(f, 'different-finding');
  await first.start();
  assert.deepEqual(calls.filter(phase => ['review', 'investigate', 'repair'].includes(phase)), ['review', 'investigate', 'repair', 'review']);
  assert.equal(first.result?.flow3?.reviewStatus, 'fail');
  assert.equal(first.result?.flow3?.passed, false);
  f.run = loadRun(f.file);
  const resumed = runner(f, 'different-finding');
  await resumed.runner.start();
  assert.deepEqual(resumed.calls.filter(phase => ['review', 'investigate', 'repair'].includes(phase)), ['review']);
  assert.equal(resumed.runner.result?.flow3?.passed, false);
  assert.equal(f.run.flowState!.repairRound, 1);
});

test('resume dispatches a persisted final-review repair without another diagnosis or charge', async () => {
  const f = fixture(), first = runner(f, 'repair', true);
  await first.runner.start();
  assert.equal(first.calls.includes('repair'), false);
  f.run = loadRun(f.file);
  const pending = f.run.flowState!.repairIntents![0];
  assert.equal(pending.status, 'pending');
  assert.equal(f.run.flowState!.repairRound, 1);
  assert.equal(f.run.tasks[pending.id], undefined);

  const resumed = runner(f);
  await resumed.runner.start();
  assert.deepEqual(resumed.calls.filter(phase => ['work', 'investigate', 'repair', 'review'].includes(phase)), ['repair', 'review']);
  assert.equal(f.run.tasks[pending.id].status, 'completed');
  assert.equal(f.run.flowState!.repairRound, 1);
  assert.equal(resumed.runner.result?.flow3?.passed, true, JSON.stringify(resumed.runner.result));
});

test('a depleted reserve holds the follow-up final review after recovery', async () => {
  const f = fixture({ quotaReservePercent: 5 }), { runner: r, calls } = runner(f, 'quota');
  await r.start();
  assert.deepEqual(calls.filter(phase => ['review', 'investigate', 'repair'].includes(phase)), ['review', 'investigate', 'repair']);
  assert.equal(r.result?.flow3?.passed, false);
  assert.match(f.run.flowState!.review!.output!, /configured quota reserve/);
  assert.equal(git(f.cwd, ['show', `dag/${f.run.id}:${doc}`]).stdout, updated.trim());
});
