/** Deterministic journey replay over a sealed UX case — specs/019-ux-journey-graph
 * UXG-04/UXG-08/UXG-09 (Increment 2 scope). The replay walks the compiled case
 * steps; an adapter resolves named bindings and targets against a real browser
 * session, so the executor holds no hardcoded journey interpretation of its
 * own. Verdicts are fail-closed: only a complete path with verified evidence
 * can pass; assertion mismatches are `failed` (product), infrastructure trouble
 * is `inconclusive` (browser/fixture/timeout/replay), evidence trouble is
 * `inconclusive` (evidence), and compile-time gaps stay `blocked`. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from './graph.js';
import type { UxCase, UxSealedPlan } from './compiler.js';

export type UxAttemptVerdict = 'passed' | 'failed' | 'inconclusive' | 'blocked';
export type UxExecutionFailureClass = 'browser' | 'fixture' | 'replay' | 'timeout' | 'product' | 'evidence';

/** Adapter-side failure: carries the class so infrastructure trouble never masquerades as a product failure. */
export class UxAdapterError extends Error {
  constructor(message: string, readonly failureClass: 'browser' | 'fixture' | 'timeout' | 'replay' | 'product') {
    super(message);
    this.name = 'UxAdapterError';
  }
}

/** A disposable participant session; an adapter resolves the role to a real browser context. */
export interface UxSession {
  readonly actor: string;
  readonly profile: string;
}

export interface UxCaseContext {
  readonly caseId: string;
  readonly fixture: Record<string, string>;
  /** Captured context values, committed after the capturing step's assertions pass. */
  readonly captured: Record<string, string>;
}

/** Named-binding adapter over the application under test (UXG-04). */
export interface UxAdapter {
  readonly name: string;
  openSession(actor: string, profile: string): Promise<UxSession>;
  /** Perform an action, wait for an event, or run a handoff through the destination actor's session. */
  runBinding(session: UxSession, binding: string, context: UxCaseContext): Promise<void>;
  visible(session: UxSession, target: string): Promise<boolean>;
  value(session: UxSession, target: string, context: UxCaseContext): Promise<string>;
  screenshot(session: UxSession, name: string): Promise<Buffer>;
  closeSession(session: UxSession): Promise<void>;
  dispose(): Promise<void>;
}

export interface UxAssertionOutcome {
  id: string;
  source: string;
  kind: 'visible' | 'equals';
  passed: boolean;
  expected?: string;
  observed?: string;
}

export interface UxStepReceipt {
  index: number;
  transition: string;
  from: string;
  to: string;
  actor: string;
  trigger: { kind: string; binding: string };
  assertions: UxAssertionOutcome[];
  captures?: Record<string, string>;
  screenshot?: { file: string; sha256: string; bytes: number };
  failureClass?: UxExecutionFailureClass;
  error?: string;
}

export interface UxAttemptReport {
  caseId: string;
  planDigest: string;
  graphDigest: string;
  verdict: UxAttemptVerdict;
  failureClass?: UxExecutionFailureClass;
  firstMismatch?: { step: string; assertion: string; source: string; expected: string; observed: string };
  error?: string;
  steps: UxStepReceipt[];
  evidence?: { manifest: string; artifactCount: number; artifactBytes: number };
}

export interface UxReplayOptions {
  plan: UxSealedPlan;
  case: UxCase;
  adapter: UxAdapter;
  /** Seeded fixture values such as submissionRef and draftTitle (UXG-04 fixture seeding). */
  fixtureValues?: Record<string, string>;
  /** Directory that receives step receipts, screenshots and the published manifest. */
  evidenceDir: string;
}

const digest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
const NOT_VISIBLE = '(not visible)';

const stepsDir = (root: string): string => join(root, 'steps');
const artifactsDir = (root: string): string => join(root, 'artifacts');

interface Manifest {
  schemaVersion: 1;
  caseId: string;
  planDigest: string;
  graphDigest: string;
  verdict: UxAttemptVerdict;
  fixtureDigest: string;
  profiles: Record<string, string>;
  startedAt: string;
  finishedAt: string;
  steps: Array<{ index: number; transition: string; assertions: Array<{ id: string; passed: boolean }>; screenshot?: { file: string; sha256: string; bytes: number } }>;
  assertionDigest: string;
  artifacts: Array<{ file: string; sha256: string; bytes: number }>;
}

/**
 * Replays one sealed case. Never throws for execution trouble: the report
 * carries the verdict, the failure class and the first mismatch. Sessions and
 * the adapter are always closed, success or not.
 */
export async function replayCase(options: UxReplayOptions): Promise<UxAttemptReport> {
  const { plan, case: subject, adapter, evidenceDir } = options;
  const fixtureValues = options.fixtureValues ?? {};
  const startedAt = new Date().toISOString();
  mkdirSync(stepsDir(evidenceDir), { recursive: true });
  mkdirSync(artifactsDir(evidenceDir), { recursive: true });

  const base = {
    caseId: subject.id,
    planDigest: plan.planDigest,
    graphDigest: plan.graphDigest,
  };
  if (subject.blockedBy) {
    return { ...base, verdict: 'blocked', failureClass: 'replay', steps: [], error: `case is blocked by unresolved gap ${subject.blockedBy}` };
  }

  const captured: Record<string, string> = {};
  const sessions = new Map<string, UxSession>();
  const receipts: UxStepReceipt[] = [];
  let verdict: UxAttemptVerdict = 'passed';
  let failureClass: UxExecutionFailureClass | undefined;
  let firstMismatch: UxAttemptReport['firstMismatch'];
  let errorMessage: string | undefined;

  const sessionFor = async (actor: string): Promise<UxSession> => {
    const existing = sessions.get(actor);
    if (existing) return existing;
    const profile = subject.profiles[actor];
    if (!profile) {
      throw new UxAdapterError(`case ${subject.id} has no profile binding for actor ${JSON.stringify(actor)}`, 'replay');
    }
    const session = await adapter.openSession(actor, profile);
    sessions.set(actor, session);
    return session;
  };

  try {
    for (const step of subject.steps) {
      const context: UxCaseContext = { caseId: subject.id, fixture: fixtureValues, captured };
      const receipt: UxStepReceipt = {
        index: receipts.length,
        transition: step.transition,
        from: step.from,
        to: step.to,
        actor: step.actor,
        trigger: { kind: step.trigger.kind, binding: step.trigger.binding },
        assertions: [],
      };
      receipts.push(receipt);

      try {
        if (step.trigger.kind === 'handoff') {
          // UXG-04: a handoff names the only edge that changes actors; resolve its
          // required values from the case context before entering the recipient state.
          const missing = (step.trigger.requires ?? []).filter((name) => captured[name] === undefined && fixtureValues[name] === undefined);
          if (missing.length) {
            throw new UxAdapterError(`handoff ${step.trigger.binding} requires ${missing.map((n) => JSON.stringify(n)).join(', ')} which the case context does not provide`, 'replay');
          }
        }
        await adapter.runBinding(step.trigger.kind === 'handoff' ? await sessionFor(step.toActor) : await sessionFor(step.actor), step.trigger.binding, context);

        // Captures bind for this step; downstream steps see them only after the assertions pass.
        const observingActor = step.trigger.kind === 'handoff' ? step.toActor : step.actor;
        const pending: Record<string, string> = {};
        for (const [name, target] of Object.entries(step.captures ?? {})) {
          pending[name] = await adapter.value(sessions.get(observingActor)!, target, context);
        }

        const stepContext: UxCaseContext = { caseId: subject.id, fixture: fixtureValues, captured: { ...captured, ...pending } };
        let failed: UxAssertionOutcome | undefined;
        for (const assertion of step.assertions) {
          const observed = assertion.kind === 'visible'
            ? ((await adapter.visible(sessions.get(observingActor)!, assertion.target)) ? '(visible)' : NOT_VISIBLE)
            : await adapter.value(sessions.get(observingActor)!, assertion.target, stepContext);
          // valueRef resolves against this step's captures first, then committed
          // captures, then fixture-seeded values (UXG-04 fixture seeding).
          const referenced = assertion.valueRef !== undefined
            ? stepContext.captured[assertion.valueRef] ?? fixtureValues[assertion.valueRef] ?? ''
            : assertion.value;
          const expected = assertion.kind === 'visible' ? '(visible)' : normalize(String(referenced ?? ''));
          const passed = assertion.kind === 'visible' ? observed !== NOT_VISIBLE : normalize(observed) === expected;
          const outcome: UxAssertionOutcome = { id: assertion.id, source: assertion.source, kind: assertion.kind, passed,
            ...(assertion.kind === 'equals' ? { expected, observed: normalize(observed) } : { observed }) };
          receipt.assertions.push(outcome);
          if (!passed && !failed) failed = outcome;
        }
        Object.assign(captured, pending);
        if (Object.keys(pending).length) receipt.captures = { ...pending };
        if (failed) {
          verdict = 'failed';
          failureClass = 'product';
          firstMismatch = { step: step.transition, assertion: failed.id, source: failed.source, expected: failed.expected ?? '', observed: failed.observed ?? '' };
          receipt.failureClass = 'product';
          break;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errorMessage = `${step.trigger.kind} ${step.trigger.binding} at step ${receipt.index} (${step.transition}): ${message}`;
        receipt.error = message;
        receipt.failureClass = error instanceof UxAdapterError ? error.failureClass : 'browser';
        verdict = receipt.failureClass === 'product' ? 'failed' : 'inconclusive';
        failureClass = receipt.failureClass;
        break;
      }

      // Evidence: one screenshot per step, content-hashed; a missing artifact makes the attempt inconclusive.
      try {
        const shotSession = step.trigger.kind === 'handoff' ? sessions.get(step.toActor)! : sessions.get(step.actor)!;
        const file = `${receipt.index}-${step.transition}.png`;
        const bytes = await adapter.screenshot(shotSession, file);
        writeFileSync(join(artifactsDir(evidenceDir), file), bytes);
        receipt.screenshot = { file, sha256: digest(bytes), bytes: bytes.byteLength };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        receipt.error = `evidence capture failed at step ${receipt.index} (${step.transition}): ${message}`;
        receipt.failureClass = 'evidence';
        verdict = 'inconclusive';
        failureClass = 'evidence';
        errorMessage = receipt.error;
        break;
      }
      writeFileSync(join(stepsDir(evidenceDir), `${receipt.index}-${step.transition}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    }
  } finally {
    for (const session of sessions.values()) await adapter.closeSession(session).catch(() => {});
    await adapter.dispose().catch(() => {});
  }

  const finishedAt = new Date().toISOString();
  if (verdict === 'passed') {
    // Fail closed on evidence: a pass requires a manifest that verifies against
    // this exact case and plan digest, with intact artifacts on disk.
    const manifest: Manifest = {
      schemaVersion: 1,
      caseId: subject.id,
      planDigest: plan.planDigest,
      graphDigest: plan.graphDigest,
      verdict: 'passed',
      fixtureDigest: digest(canonicalJson(fixtureValues)),
      profiles: subject.profiles,
      startedAt,
      finishedAt,
      steps: receipts.map((receipt) => ({
        index: receipt.index,
        transition: receipt.transition,
        assertions: receipt.assertions.map((a) => ({ id: a.id, passed: a.passed })),
        ...(receipt.screenshot ? { screenshot: receipt.screenshot } : {}),
      })),
      assertionDigest: digest(canonicalJson(receipts.map((receipt) => receipt.assertions))),
      artifacts: receipts.flatMap((receipt) => (receipt.screenshot ? [receipt.screenshot] : [])),
    };
    const manifestPath = join(evidenceDir, 'manifest.json');
    writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(`${manifestPath}.tmp`, manifestPath);
    const verification = verifyAttemptEvidence(evidenceDir, { caseId: subject.id, planDigest: plan.planDigest });
    if (!verification.verified) {
      verdict = 'inconclusive';
      failureClass = 'evidence';
      errorMessage = `evidence verification failed: ${verification.reason}`;
    } else {
      return {
        ...base,
        verdict,
        steps: receipts,
        evidence: {
          manifest: manifestPath,
          artifactCount: manifest.artifacts.length,
          artifactBytes: manifest.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0),
        },
      };
    }
  }
  return { ...base, verdict, ...(failureClass ? { failureClass } : {}), ...(firstMismatch ? { firstMismatch } : {}), ...(errorMessage ? { error: errorMessage } : {}), steps: receipts };
}

export interface UxEvidenceIdentity {
  caseId: string;
  planDigest: string;
}

export interface UxEvidenceVerification {
  verified: boolean;
  reason?: string;
}

/**
 * Evidence identity and integrity (UXG-08): the manifest must belong to this
 * exact case and plan revision, every artifact must exist with a matching
 * content hash, and every assertion must have passed. Evidence from another
 * revision or case, or anything missing or corrupt, never verifies.
 */
export function verifyAttemptEvidence(evidenceDir: string, identity: UxEvidenceIdentity): UxEvidenceVerification {
  const manifestPath = join(evidenceDir, 'manifest.json');
  if (!existsSync(manifestPath)) return { verified: false, reason: 'no published manifest in the evidence directory' };
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  } catch (error) {
    return { verified: false, reason: `manifest is not readable JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (manifest.schemaVersion !== 1) return { verified: false, reason: `unsupported manifest schemaVersion ${JSON.stringify(manifest.schemaVersion)}` };
  if (manifest.verdict !== 'passed') return { verified: false, reason: `manifest verdict is ${JSON.stringify(manifest.verdict)}, not passed` };
  if (manifest.caseId !== identity.caseId) return { verified: false, reason: `manifest belongs to case ${JSON.stringify(manifest.caseId)}, not ${JSON.stringify(identity.caseId)}` };
  if (manifest.planDigest !== identity.planDigest) return { verified: false, reason: `manifest belongs to plan revision ${manifest.planDigest.slice(0, 12)}, not ${identity.planDigest.slice(0, 12)}` };
  if (!manifest.artifacts.length) return { verified: false, reason: 'manifest lists no evidence artifacts' };
  for (const artifact of manifest.artifacts) {
    const path = join(artifactsDir(evidenceDir), artifact.file);
    if (!existsSync(path)) return { verified: false, reason: `evidence artifact ${artifact.file} is missing` };
    const bytes = readFileSync(path);
    if (bytes.byteLength !== artifact.bytes) return { verified: false, reason: `evidence artifact ${artifact.file} has ${bytes.byteLength} bytes, manifest records ${artifact.bytes}` };
    if (digest(bytes) !== artifact.sha256) return { verified: false, reason: `evidence artifact ${artifact.file} does not match its recorded content hash` };
  }
  const stepFiles = manifest.steps.map((step) => join(stepsDir(evidenceDir), `${step.index}-${step.transition}.json`));
  if (stepFiles.some((path) => !existsSync(path))) return { verified: false, reason: 'a step receipt is missing from the evidence directory' };
  const receipts = stepFiles.map((path) => JSON.parse(readFileSync(path, 'utf8')) as UxStepReceipt);
  if (receipts.some((receipt) => receipt.assertions.some((a) => !a.passed))) return { verified: false, reason: 'a step receipt records a failed assertion' };
  if (digest(canonicalJson(receipts.map((receipt) => receipt.assertions))) !== manifest.assertionDigest) {
    return { verified: false, reason: 'step receipts do not match the manifest assertion digest' };
  }
  return { verified: true };
}
