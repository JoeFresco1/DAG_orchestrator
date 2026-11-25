/** AC-02 and AC-03 for specs/019-ux-journey-graph on a real Chromium engine:
 * the sealed reference cases replayed end to end against the pilot fixture,
 * plus the reliability conditions (launch failure, mid-run termination,
 * timeout) and isolation between participant sessions. The suite is opt-in:
 * when the engine is not installed it skips with the remedy, so ordinary
 * `pnpm test` runs never require a browser (install with pnpm ux:browser:install). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealUxGraph, type UxSealedPlan } from './compiler.js';
import { replayCase, verifyAttemptEvidence, type UxAdapter, type UxAttemptReport } from './replay.js';
import { chromiumAvailable, UxBrowserPool } from './browser.js';
import { createPilotAdapter } from './pilot.js';
import { startCaseSubmissionFixture, type CaseSubmissionFaultMode, type CaseSubmissionFixture } from './fixture.js';
import type { UxJourneyGraph } from './graph.js';

const EXAMPLE = 'specs/019-ux-journey-graph/case-submission.graph.json';
const DESKTOP = 'ux:v1:submit-and-review:desktop-happy-path';
const PHONE = 'ux:v1:submit-and-review:phone-lost-response';
const exampleGraph = (): UxJourneyGraph => JSON.parse(readFileSync(EXAMPLE, 'utf8')) as UxJourneyGraph;
const sealedPlan = (): UxSealedPlan => {
  const result = sealUxGraph(exampleGraph(), { root: process.cwd() });
  assert.ok(result.plan, JSON.stringify(result.diagnostics));
  return result.plan!;
};
const engine = await chromiumAvailable();
const skipReason = 'Chromium engine not installed; run pnpm ux:browser:install';
const evidenceRoot = (): string => mkdtempSync(join(tmpdir(), 'uxb-'));

async function replayFixtureCase(options: {
  faultMode: CaseSubmissionFaultMode;
  caseId: string;
  pool?: UxBrowserPool;
  /** Runs after a binding completes; used to kill the browser mid-journey. */
  afterBinding?: (binding: string) => Promise<void>;
  fixtureOptions?: { hiddenTargets?: string[]; submitHoldMs?: number };
}): Promise<{ report: UxAttemptReport; evidenceDir: string }> {
  const fixture: CaseSubmissionFixture = await startCaseSubmissionFixture({
    faultMode: options.faultMode,
    submitHoldMs: options.fixtureOptions?.submitHoldMs ?? 250,
    ...(options.fixtureOptions?.hiddenTargets ? { hiddenTargets: options.fixtureOptions.hiddenTargets } : {}),
  });
  const pool = options.pool ?? new UxBrowserPool();
  let adapter: UxAdapter = createPilotAdapter({ fixtureUrl: fixture.url, pool });
  if (options.afterBinding) {
    const inner = adapter;
    const after = options.afterBinding;
    adapter = {
      ...inner,
      runBinding: async (session, binding, context) => {
        await inner.runBinding(session, binding, context);
        await after(binding);
      },
    };
  }
  const evidenceDir = evidenceRoot();
  try {
    const plan = sealedPlan();
    const report = await replayCase({
      plan,
      case: plan.cases.find((c) => c.id === options.caseId)!,
      adapter,
      fixtureValues: { submissionRef: fixture.seed.submissionRef, draftTitle: fixture.seed.draftTitle },
      evidenceDir,
    });
    return { report, evidenceDir };
  } finally {
    await fixture.close();
  }
}

const cleanup = (dir: string): void => rmSync(dir, { recursive: true, force: true });

test('AC-02: the desktop happy path passes on a real browser with verified evidence', { skip: engine ? false : skipReason }, async () => {
  const { report, evidenceDir } = await replayFixtureCase({ faultMode: 'none', caseId: DESKTOP });
  try {
    assert.equal(report.verdict, 'passed', report.error ?? JSON.stringify(report.firstMismatch));
    assert.equal(report.steps.length, 5);
    assert.ok(report.evidence);
    assert.deepEqual(
      verifyAttemptEvidence(evidenceDir, { caseId: DESKTOP, planDigest: report.planDigest }),
      { verified: true },
    );
    assert.ok(report.evidence.artifactBytes > 0 && report.evidence.artifactBytes < 2 * 1024 * 1024, 'evidence stays small');
    console.log(`[ux-baseline] desktop happy path: ${report.steps.length} steps, ${report.evidence.artifactBytes} evidence bytes`);
  } finally {
    cleanup(evidenceDir);
  }
});

test('AC-02: the phone lost-response recovery path passes on a real browser', { skip: engine ? false : skipReason }, async () => {
  const { report, evidenceDir } = await replayFixtureCase({ faultMode: 'lose-first-response-after-save', caseId: PHONE });
  try {
    assert.equal(report.verdict, 'passed', report.error ?? JSON.stringify(report.firstMismatch));
    assert.equal(report.steps.length, 7, 'the recovery loop replays in full');
    const lost = report.steps.find((s) => s.transition === 'response-lost')!;
    const retained = lost.assertions.find((a) => a.id === 'draft-retained')!;
    assert.equal(retained.passed, true, 'the requester keeps their draft through the loss');
    assert.deepEqual(verifyAttemptEvidence(evidenceDir, { caseId: PHONE, planDigest: report.planDigest }), { verified: true });
  } finally {
    cleanup(evidenceDir);
  }
});

test('AC-03: a wrong-record link fails at the detail identity assertion and names both ids', { skip: engine ? false : skipReason }, async () => {
  const { report, evidenceDir } = await replayFixtureCase({ faultMode: 'wrong-record-link', caseId: DESKTOP });
  try {
    assert.equal(report.verdict, 'failed');
    assert.equal(report.failureClass, 'product');
    assert.equal(report.firstMismatch?.step, 'open-case');
    assert.equal(report.firstMismatch?.assertion, 'detail-id-matches');
    assert.equal(report.firstMismatch?.expected, 'CS-SUB-2026-001');
    assert.equal(report.firstMismatch?.observed, 'CS-DECOY-900');
    assert.equal(report.steps.length, 5, 'the replay stops at the failing step');
    assert.ok(!existsSync(join(evidenceDir, 'manifest.json')), 'final UX acceptance refuses the pass');
  } finally {
    cleanup(evidenceDir);
  }
});

test('requester and reviewer sessions share no authentication or browser state', { skip: engine ? false : skipReason }, async () => {
  const fixture = await startCaseSubmissionFixture({ faultMode: 'none', submitHoldMs: 50 });
  const pool = new UxBrowserPool();
  try {
    const requester = await pool.openSession('requester', 'desktop-requester', { viewport: { width: 1280, height: 720 } }, fixture.url);
    const reviewer = await pool.openSession('reviewer', 'desktop-reviewer', { viewport: { width: 1280, height: 720 } }, fixture.url);
    await requester.goto('/');
    await reviewer.goto('/reviewer/signin');
    const requesterCookies = (await requester.cookies()).map((c) => c.name);
    const reviewerCookies = (await reviewer.cookies()).map((c) => c.name);
    assert.ok(requesterCookies.includes('sid'), 'the requester holds only their own session');
    assert.ok(!requesterCookies.includes('actor'), 'the requester session carries no reviewer identity');
    assert.ok(reviewerCookies.includes('actor'), 'the reviewer holds their signed-in identity');
    assert.ok(!reviewerCookies.includes('sid'), 'the reviewer session carries no requester state');
    // App level: a requester session cannot read the queue without the reviewer identity.
    await requester.goto('/queue');
    const wall = await requester.page.locator('[data-ux="reviewer.signin-required"]').innerText({ timeout: 2_000 });
    assert.match(wall, /Sign in to review submitted cases/);
  } finally {
    await pool.close();
    await fixture.close();
  }
});

test('replaying the same sealed case from clean fixture state is consistent', { skip: engine ? false : skipReason }, async () => {
  const first = await replayFixtureCase({ faultMode: 'none', caseId: DESKTOP });
  const second = await replayFixtureCase({ faultMode: 'none', caseId: DESKTOP });
  try {
    assert.equal(first.report.verdict, 'passed');
    assert.equal(second.report.verdict, 'passed');
    const digestOf = (dir: string): string => (JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { assertionDigest: string }).assertionDigest;
    assert.equal(digestOf(first.evidenceDir), digestOf(second.evidenceDir), 'two clean replays agree exactly');
  } finally {
    cleanup(first.evidenceDir);
    cleanup(second.evidenceDir);
  }
});

test('a browser launch failure is inconclusive with the browser class', { skip: engine ? false : skipReason }, async () => {
  const pool = new UxBrowserPool({ executablePath: 'Z:/no-such-browser/chrome.exe' });
  const { report, evidenceDir } = await replayFixtureCase({ faultMode: 'none', caseId: DESKTOP, pool });
  try {
    assert.equal(report.verdict, 'inconclusive');
    assert.equal(report.failureClass, 'browser');
    assert.match(report.error ?? '', /no-such-browser|Executable/);
  } finally {
    cleanup(evidenceDir);
  }
});

test('terminating the browser mid-journey is inconclusive, never a pass', { skip: engine ? false : skipReason }, async () => {
  const pool = new UxBrowserPool();
  const { report, evidenceDir } = await replayFixtureCase({
    faultMode: 'none',
    caseId: DESKTOP,
    pool,
    afterBinding: async (binding) => {
      if (binding === 'requester.reload-confirmation') await pool.terminate();
    },
  });
  try {
    assert.equal(report.verdict, 'inconclusive', JSON.stringify(report.firstMismatch));
    assert.equal(report.failureClass, 'browser');
    assert.ok(report.steps.length < 5, 'the journey stops where the engine died');
    assert.ok(!existsSync(join(evidenceDir, 'manifest.json')), 'an interrupted journey publishes no passing manifest');
  } finally {
    cleanup(evidenceDir);
  }
});

test('a missing product element surfaces as a timeout failure, not a pass', { skip: engine ? false : skipReason }, async () => {
  const pool = new UxBrowserPool({ visibleTimeoutMs: 500 });
  const { report, evidenceDir } = await replayFixtureCase({
    faultMode: 'none',
    caseId: DESKTOP,
    pool,
    fixtureOptions: { hiddenTargets: ['requester.confirmation-case-id'] },
  });
  try {
    assert.equal(report.verdict, 'inconclusive');
    assert.equal(report.failureClass, 'timeout');
    assert.match(report.error ?? '', /confirmation-case-id/);
  } finally {
    cleanup(evidenceDir);
  }
});

test('browser startup baseline', { skip: engine ? false : skipReason }, async () => {
  const pool = new UxBrowserPool();
  const started = Date.now();
  await pool.launch();
  await pool.openSession('requester', 'desktop-requester', { viewport: { width: 1280, height: 720 } }, 'http://127.0.0.1:1');
  const elapsed = Date.now() - started;
  await pool.close();
  assert.ok(elapsed < 20_000, `startup took ${elapsed}ms`);
  console.log(`[ux-baseline] chromium launch + context: ${elapsed}ms`);
});
