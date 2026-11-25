/** Replay integrity tests over the sealed reference plan with a scripted mock
 * adapter — the execution semantics of UXG-04/UXG-08/UXG-09 without a browser:
 * fail-closed verdicts, first-mismatch reporting, handoff context, session
 * isolation, evidence identity and deterministic replay. The mock implements
 * the same named bindings and targets the real adapter does, so the replay is
 * exercised against genuine compiler output. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealUxGraph, type UxSealedPlan } from './compiler.js';
import { replayCase, verifyAttemptEvidence, UxAdapterError, type UxAdapter, type UxCaseContext, type UxSession } from './replay.js';
import type { UxJourneyGraph } from './graph.js';

const EXAMPLE = 'specs/019-ux-journey-graph/case-submission.graph.json';
const CASE_ID = 'ux:v1:submit-and-review:desktop-happy-path';
const PHONE_ID = 'ux:v1:submit-and-review:phone-lost-response';
const CASE_RECORD = 'CS-SUB-2026-001';

const graph = (): UxJourneyGraph => JSON.parse(readFileSync(EXAMPLE, 'utf8')) as UxJourneyGraph;
const plan = (): UxSealedPlan => {
  const result = sealUxGraph(graph(), { root: process.cwd() });
  assert.ok(result.plan);
  assert.deepEqual(result.diagnostics, []);
  return result.plan!;
};
const fixtureValues = (): Record<string, string> => ({ submissionRef: 'SUB-2026-001', draftTitle: 'Quarterly pension reconciliation' });
const caseOf = (sealed: UxSealedPlan, id: string) => sealed.cases.find((c) => c.id === id)!;

interface MockScript {
  /** Override observed values, e.g. a decoy record id on the detail page. */
  values?: Record<string, string>;
  /** Targets reported not visible. */
  invisible?: string[];
  /** Bindings that fail with the given class. */
  failingBindings?: Record<string, 'browser' | 'fixture' | 'timeout' | 'replay' | 'product'>;
  /** Throw while capturing a screenshot. */
  screenshotFailure?: boolean;
  /** Unknown binding names to exercise the replay class. */
  dropBindings?: string[];
}

/** Scripted adapter: tracks sessions, implements the reference graph's bindings and targets virtually. */
function mockAdapter(script: MockScript = {}): UxAdapter & { state: { opened: string[]; closed: string[]; disposed: boolean } } {
  const state = { opened: [] as string[], closed: [] as string[], disposed: false };
  const defaultValues: Record<string, string> = {
    'requester.confirmation-case-id': CASE_RECORD,
    'requester.confirmation-status': 'Submitted',
    'requester.next-step': 'A reviewer will check your case.',
    'requester.draft-title': fixtureValues().draftTitle,
    'reviewer.matching-case-count': '1',
    'reviewer.queue-case-id': CASE_RECORD,
    'reviewer.detail-case-id': CASE_RECORD,
    'reviewer.detail-title': fixtureValues().draftTitle,
  };
  return {
    name: 'mock',
    state,
    async openSession(actor: string, profile: string): Promise<UxSession> {
      state.opened.push(`${actor}:${profile}`);
      return { actor, profile };
    },
    async runBinding(session: UxSession, binding: string): Promise<void> {
      if (script.dropBindings?.includes(binding)) {
        throw new UxAdapterError(`the mock adapter has no binding named ${JSON.stringify(binding)}`, 'replay');
      }
      const failure = script.failingBindings?.[binding];
      if (failure) throw new UxAdapterError(`scripted ${failure} failure in ${binding}`, failure);
      void session;
    },
    async visible(_session: UxSession, target: string): Promise<boolean> {
      return !(script.invisible ?? []).includes(target);
    },
    async value(_session: UxSession, target: string, context: UxCaseContext): Promise<string> {
      if (target === 'reviewer.queue-case-id' || target === 'reviewer.detail-case-id') {
        return script.values?.[target] ?? context.captured.caseId ?? defaultValues[target] ?? '';
      }
      return script.values?.[target] ?? defaultValues[target] ?? '';
    },
    async screenshot(): Promise<Buffer> {
      if (script.screenshotFailure) throw new Error('camera offline');
      return Buffer.from(`fake-png-${Math.floor(Math.random() * 1e9)}`);
    },
    async closeSession(session: UxSession): Promise<void> {
      state.closed.push(session.actor);
    },
    async dispose(): Promise<void> {
      state.disposed = true;
    },
  };
}

const evidenceDir = (): string => mkdtempSync(join(tmpdir(), 'uxr-'));

async function run(script: MockScript, sealed: UxSealedPlan = plan(), id: string = CASE_ID) {
  const adapter = mockAdapter(script);
  const dir = evidenceDir();
  const report = await replayCase({ plan: sealed, case: caseOf(sealed, id), adapter, fixtureValues: fixtureValues(), evidenceDir: dir });
  return { report, adapter, dir };
}

test('a valid journey passes with committed captures and verified evidence', async () => {
  const { report, dir } = await run({});
  assert.equal(report.verdict, 'passed');
  assert.equal(report.steps.length, 5);
  const confirm = report.steps.find((s) => s.transition === 'confirm')!;
  assert.deepEqual(confirm.captures, { caseId: CASE_RECORD }, 'captures commit after the step asserts');
  assert.ok(report.evidence);
  assert.equal(report.evidence.artifactCount, 5, 'one screenshot per step');
  assert.ok(existsSync(report.evidence.manifest));
  assert.deepEqual(verifyAttemptEvidence(dir, { caseId: CASE_ID, planDigest: report.planDigest }), { verified: true });
  rmSync(dir, { recursive: true, force: true });
});

test('a mismatch stops at the first failed assertion and names expected and observed', async () => {
  const { report, adapter, dir } = await run({ values: { 'reviewer.detail-case-id': 'CS-DECOY-900' } });
  assert.equal(report.verdict, 'failed');
  assert.equal(report.failureClass, 'product');
  assert.equal(report.firstMismatch?.step, 'open-case');
  assert.equal(report.firstMismatch?.assertion, 'detail-id-matches');
  assert.equal(report.firstMismatch?.expected, CASE_RECORD);
  assert.equal(report.firstMismatch?.observed, 'CS-DECOY-900');
  assert.ok(!existsSync(join(dir, 'manifest.json')), 'a failed attempt publishes no passing manifest');
  assert.ok(adapter.state.disposed && adapter.state.closed.includes('reviewer'), 'sessions and adapter close after a failure');
  rmSync(dir, { recursive: true, force: true });
});

test('later passing assertions never override an earlier failure', async () => {
  const { report } = await run({ invisible: ['requester.confirmation-case-id'] });
  assert.equal(report.verdict, 'failed');
  assert.equal(report.firstMismatch?.assertion, 'confirmation-id-visible');
  assert.equal(report.steps.length, 2, 'replay stops at the failing step');
  const failedStep = report.steps[1]!;
  assert.equal(failedStep.assertions.filter((a) => a.passed).length, 2, 'the sibling passing assertions are recorded but do not rescue the step');
});

test('a handoff without its required value cannot run', async () => {
  const sealed = plan();
  const adapter = mockAdapter({});
  const dir = evidenceDir();
  const report = await replayCase({
    plan: sealed,
    case: caseOf(sealed, CASE_ID),
    adapter,
    // submissionRef is seeded by the fixture; withholding it starves the handoff.
    fixtureValues: { draftTitle: fixtureValues().draftTitle },
    evidenceDir: dir,
  });
  assert.equal(report.verdict, 'inconclusive');
  assert.equal(report.failureClass, 'replay');
  assert.match(report.error ?? '', /"submissionRef"/);
  assert.ok(report.steps.length < 5, 'the journey stops at the handoff');
  assert.ok(adapter.state.closed.includes('requester'), 'the opened requester session is closed');
  rmSync(dir, { recursive: true, force: true });
});

test('a missing binding is an inconclusive replay failure, never a pass', async () => {
  const { report } = await run({ dropBindings: ['requester.confirmation-ready'] });
  assert.equal(report.verdict, 'inconclusive');
  assert.equal(report.failureClass, 'replay');
  rmSync(report.evidence?.manifest ?? '', { force: true });
});

test('browser and timeout failures stay distinguishable from product failures', async () => {
  for (const failureClass of ['browser', 'fixture', 'timeout'] as const) {
    const { report } = await run({ failingBindings: { 'requester.reload-confirmation': failureClass } });
    assert.equal(report.verdict, 'inconclusive', `${failureClass} is never a pass`);
    assert.equal(report.failureClass, failureClass);
  }
});

/** A second sealed plan that differs from the reference: used to prove evidence
 * from one plan revision cannot satisfy another. */
const revisedPlan = (): UxSealedPlan => {
  const revised = JSON.parse(JSON.stringify(graph())) as UxJourneyGraph;
  const confirm = revised.journeys[0]!.transitions.find((t) => t.id === 'confirm')!;
  confirm.assertions.push({ id: 'same-step-case-id', kind: 'equals', target: 'requester.confirmation-case-id', valueRef: 'caseId', source: 'PILOT-01' });
  return sealUxGraph(revised, { root: process.cwd() }).plan!;
};

test('missing or foreign evidence never verifies as a pass', async () => {
  const base = await run({});
  assert.equal(base.report.verdict, 'passed');
  const identity = { caseId: CASE_ID, planDigest: base.report.planDigest };
  assert.deepEqual(verifyAttemptEvidence(base.dir, identity), { verified: true });

  // Foreign case identity: another case's identity cannot satisfy this manifest.
  const wrongCase = verifyAttemptEvidence(base.dir, { caseId: PHONE_ID, planDigest: base.report.planDigest });
  assert.equal(wrongCase.verified, false, 'a manifest from another case is rejected');
  assert.match(wrongCase.reason ?? '', /belongs to case/);

  // Foreign plan revision: a different sealed plan cannot satisfy this case.
  const revision = await run({}, revisedPlan());
  assert.notEqual(revision.report.planDigest, base.report.planDigest, 'the revised plan is a different revision');
  assert.equal(verifyAttemptEvidence(revision.dir, identity).verified, false, 'a manifest from another plan revision is rejected');

  // Missing artifact: delete one screenshot from the passing evidence.
  rmSync(join(base.dir, 'artifacts', '4-open-case.png'), { force: true });
  const missing = verifyAttemptEvidence(base.dir, identity);
  assert.equal(missing.verified, false);
  assert.match(missing.reason ?? '', /missing/);

  // Corrupt artifact: same name and length, different content.
  const artifact = join(revision.dir, 'artifacts', '0-submit.png');
  const original = readFileSync(artifact);
  writeFileSync(artifact, Buffer.alloc(original.byteLength, 0x74));
  const corrupt = verifyAttemptEvidence(revision.dir, { caseId: CASE_ID, planDigest: revision.report.planDigest });
  assert.equal(corrupt.verified, false);
  assert.match(corrupt.reason ?? '', /content hash/);

  rmSync(base.dir, { recursive: true, force: true });
  rmSync(revision.dir, { recursive: true, force: true });
});

test('a screenshot failure makes the attempt inconclusive, not passed', async () => {
  const { report } = await run({ screenshotFailure: true });
  assert.equal(report.verdict, 'inconclusive');
  assert.equal(report.failureClass, 'evidence');
  assert.match(report.error ?? '', /evidence capture failed/);
});

test('replaying the same sealed case against equivalent state is consistent', async () => {
  const first = await run({});
  const second = await run({});
  assert.equal(first.report.verdict, 'passed');
  assert.equal(second.report.verdict, 'passed');
  const digestOf = (dir: string): string => (JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { assertionDigest: string }).assertionDigest;
  assert.equal(digestOf(first.dir), digestOf(second.dir), 'equivalent fixture state yields the same assertion digest');
  rmSync(first.dir, { recursive: true, force: true });
  rmSync(second.dir, { recursive: true, force: true });
});

test('a blocked required case does not execute and stays in the required denominator', async () => {
  const blockedGraph = JSON.parse(JSON.stringify(graph())) as UxJourneyGraph;
  blockedGraph.gaps = [{ id: 'pending-decision', variants: ['desktop-happy-path'], decision: 'Decide retention for withdrawn cases.' }];
  const sealed = sealUxGraph(blockedGraph, { root: process.cwd() }).plan!;
  assert.equal(sealed.requiredCount, 2);
  const adapter = mockAdapter({});
  const report = await replayCase({ plan: sealed, case: caseOf(sealed, CASE_ID), adapter, fixtureValues: fixtureValues(), evidenceDir: evidenceDir() });
  assert.equal(report.verdict, 'blocked');
  assert.deepEqual(report.steps, []);
  assert.deepEqual(adapter.state.opened, []);
});

test('an advisory case failing leaves the required inventory untouched', async () => {
  const advisoryGraph = JSON.parse(JSON.stringify(graph())) as UxJourneyGraph;
  advisoryGraph.journeys[0]!.variants.find((v) => v.id === 'phone-lost-response')!.priority = 'advisory';
  const sealed = sealUxGraph(advisoryGraph, { root: process.cwd() }).plan!;
  assert.equal(sealed.requiredCount, 1);
  assert.equal(sealed.advisoryCount, 1);
  const failedAdvisory = await run({ values: { 'reviewer.detail-case-id': 'CS-DECOY-900' } }, sealed, PHONE_ID);
  assert.equal(failedAdvisory.report.verdict, 'failed');
  const passedRequired = await run({}, sealed, CASE_ID);
  assert.equal(passedRequired.report.verdict, 'passed');
  assert.equal(sealed.requiredCount, 1, 'case outcomes never change the compiled denominator');
  rmSync(passedRequired.dir, { recursive: true, force: true });
  rmSync(failedAdvisory.dir, { recursive: true, force: true });
});

test('the handoff opens the reviewer session; actions stay in the requester session', async () => {
  const { report, adapter } = await run({});
  assert.deepEqual(adapter.state.opened, ['requester:desktop-requester', 'reviewer:desktop-reviewer'], 'sessions are per actor, in first-touch order');
  assert.equal(report.steps.filter((s) => s.actor === 'requester').length, 4);
  assert.deepEqual(adapter.state.closed, ['requester', 'reviewer'], 'both sessions close');
});

test("same-step assertions may use this step's captures", async () => {
  const sealed = revisedPlan();
  const { report } = await run({}, sealed);
  assert.equal(report.verdict, 'passed', 'the capture of the current step satisfies the same-step assertion');
  rmSync(report.evidence?.manifest ?? '', { force: true });
});
