import type { SettingsProblem } from '../types.js';
import type { PlanningCheck } from '../planning/contracts.js';

export const PHASES = ['setup', 'work', 'verify', 'repair', 'land', 'resolve', 'checkpoint', 'integration', 'advisory', 'review', 'investigate'] as const;
export type Phase = typeof PHASES[number];
export const PHASE_TIMEOUTS: Record<Phase, number> = {
  setup: 300_000, work: 900_000, verify: 30_000, repair: 300_000, land: 120_000, resolve: 120_000,
  checkpoint: 180_000, integration: 900_000, advisory: 30_000, review: 300_000, investigate: 60_000,
};

export interface NodeBrief {
  goal: string;
  touches: string[];
  creates: string[];
  /** File names, symbols, or signatures supplied by declared prerequisites. */
  relies_on: string[];
  verify: string;
  /** Explicit local test authority; behavior names a passing TAP test case. */
  local_check?: PlanningCheck & { behavior: string };
  /** Producers needed by this node's check; admission adds acyclic prerequisite edges. */
  verify_requires?: string[];
  /** Runner-authored checkpoint repair identity, retained across explicit retry. */
  repair_of?: string;
}
export interface FlowNode extends NodeBrief {
  id: string;
  depends_on: string[];
  cmd?: string;
}
export interface CompletionScope {
  mode: 'scoped' | 'whole-product';
  required: string[];
  optional: string[];
  excluded: string[];
}
export interface AcceptanceIdentity {
  digest: string;
  source: string;
  requirements: string;
  checks: string;
  inputs: string;
  environment: string;
}
export interface RepairContext {
  authority: 'flow3-automatic';
  command?: string;
  checkpoint?: string;
  identity?: AcceptanceIdentity;
  diagnosis: RepairDecision;
  failedChecks: CheckResult[];
  owners: string[];
  prerequisites: string[];
  scope: string[];
  protectedPaths: string[];
  verification: string[];
  charge: { pool: 'node' | 'checkpoint'; used: number; limit: number };
  escalation: string;
}
export interface RepairIntent {
  id: string;
  context: RepairContext;
  status: 'pending' | 'scheduled';
}
export interface FlowSettings {
  /** Read-only diagnosis of otherwise unresolved work, verification and review failures. Default true. */
  failureInvestigation?: boolean;
  quotaReservePercent?: number;
  completion?: { mode: 'scoped' | 'whole-product'; required: string[]; optional: string[] };
  /** Include ignored fixtures/data and external environment revisions explicitly. */
  acceptanceInputs?: string[];
  environmentIdentity?: string;
  /** Required nonempty evidence files, keyed by exact check command. */
  requiredEvidence?: Record<string, string[]>;
  phaseTimeouts?: Partial<Record<Phase, number>>;
  idleTimeoutMs?: number;
  cachePaths?: string[];
  waveChecks?: string[];
  /** Deterministic wave commands whose evidence may satisfy final acceptance in the same execution. */
  reusableWaveChecks?: string[];
  finalChecks?: string[];
  /** Retained v2 acceptance checks, appended to the normal full integration suite. */
  additionalFinalChecks?: string[];
  /** These are worker commands with {spec}; advisory output never gates execution. */
  advisoryCommand?: string;
  repairCommand?: string;
  conflictCommand?: string;
  repairRounds?: number;
  /** In-place verification repairs per node, independent of implementation attempts. Default 1. */
  nodeRepairRounds?: number;
  /** Commands may wait for these producer IDs without consuming a repair round. */
  checkPrerequisites?: Record<string, string[]>;
  /** Additional immutable acceptance/configuration paths during agent repair. */
  repairProtectedPaths?: string[];
}
export interface FlowPlan {
  version: 3;
  title: string;
  nodes: FlowNode[];
  settings?: FlowSettings;
  cmd?: string;
}
export interface Candidate {
  commit: string;
  base: string;
  attempt: number;
  definition: string;
}
export interface NodeState {
  /** One frozen staging correction per authored definition, not a new retry allowance. */
  verificationCorrection?: {
    definition: string;
    original: string;
    local: string;
    requires: string[];
    checkSources: Record<string, string>;
    work: { commit: string; base: string; attempt: number };
  };
  /** Unverified edits awaiting a diagnosed producer; never a landing candidate. */
  dependencyWork?: { commit: string; definition: string; attempt: number };
  quotaCapture?: { path: string; head: string; definition: string; attempt: number; remainingMs: number; session: import('../agent-session.js').WorkerSession };
  quotaWork?: { commit: string; definition: string; attempt: number; remainingMs: number; session?: import('../agent-session.js').WorkerSession; dispatching?: boolean };
  candidate?: Candidate;
  worker?: string;
  session?: string;
  repairAttempts?: number;
  repairFailures?: string[];
  decision?: RepairDecision;
  /** Identifies a checkpoint repair whose whole work phase needs scope enforcement. */
  repairCheckpoint?: string;
  repairContext?: RepairContext;
  diagnosisHistory?: { decision: RepairDecision; checks: CheckResult[]; at: string }[];
  latestFailedChecks?: CheckResult[];
  repairBaseline?: { head: string; files: [string, string][]; protectedPaths: string[] };
}
export interface RepairDecision {
  action: 'repair' | 'defer' | 'hold';
  category: 'implementation' | 'dependency' | 'environment' | 'policy' | 'unknown' | 'no-progress' | 'analytical' | 'review' | 'acceptance-gap';
  reason: string;
  requires?: string[];
  /** Exact owned file authorized by a final-review investigation. */
  file?: string;
  fingerprint: string;
}
export interface CheckResult {
  command: string;
  origin?: 'work' | 'final-review';
  passed: boolean;
  output: string;
  decision?: RepairDecision;
  outcome?: 'passed' | 'failed' | 'deferred' | 'interrupted' | 'inconclusive' | 'invalidated';
  identity?: string;
  reusedFrom?: string;
  evidenceRef?: string;
  exitCode?: number | null;
  outputDigest?: string;
  artifacts?: Record<string, string>;
}
export interface Checkpoint {
  id: string;
  kind: 'wave' | 'final';
  outcome?: 'running' | 'passed' | 'failed' | 'interrupted';
  identity?: AcceptanceIdentity;
  repairTask?: string;
  head: string;
  nodes: string[];
  results: CheckResult[];
  passed: boolean;
}
export interface FlowState {
  version: 3;
  userStopped?: boolean;
  quotaWait?: { provider: string; pendingProviders?: string[]; confirmed?: boolean; since?: number; reason: string; nextProbeAt?: number; manual?: boolean; reading?: import('./quota.js').QuotaReading };
  repairRound: number;
  checkpoints: Checkpoint[];
  advisory?: { status: 'started' | 'finished' | 'warning'; output?: string };
  issues: string[];
  repairFailures?: string[];
  completion?: CompletionScope;
  integrationBase?: string;
  deadlineAt?: number;
  nodeRepairs?: Record<string, { used: number; failures: string[]; history: RepairContext[] }>;
  repairIntents?: RepairIntent[];
  /** Claimed before dispatch; a crash never grants another investigation of this identity. */
  investigations?: Record<string, { status: 'started' | 'finished' | 'failed'; fingerprint: string;
    command: string; task: string; source: string; at: string; workspace?: string; outputFile: string; pid?: number | null;
    decision?: RepairDecision; reason?: string }>;
  review?: { identity: string; status: 'off' | 'pending' | 'pass' | 'fail' | 'error'; output?: string; results?: { task: string; verdict: 'pass' | 'fail' | 'error'; output: string; evidenceRef?: string }[] };
  reviewHistory?: NonNullable<FlowState['review']>[];
  implementationComplete?: boolean;
  acceptanceStatus?: 'pending' | 'passed' | 'failed';
  productComplete?: boolean;
  mergeStatus?: 'integration-only';
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function safeRelativePath(v: unknown): v is string {
  return typeof v === 'string' && !!v && !/^[A-Za-z]:|^[\\/]|[\0\r\n]/.test(v) &&
    !v.replaceAll('\\', '/').split('/').some(p => !p || p === '..' || p === '.git');
}
export function validateFlowSettings(value: unknown): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  const fail = (field: string, reason: string) => problems.push({ field: `flow3.${field}`, reason });
  if (!record(value)) return [{ field: 'flow3', reason: 'must be an object' }];
  const allowed = new Set(['failureInvestigation', 'quotaReservePercent', 'phaseTimeouts', 'idleTimeoutMs', 'cachePaths', 'waveChecks', 'reusableWaveChecks', 'finalChecks', 'additionalFinalChecks', 'advisoryCommand', 'repairCommand', 'conflictCommand', 'repairRounds', 'nodeRepairRounds', 'checkPrerequisites', 'repairProtectedPaths', 'completion', 'acceptanceInputs', 'environmentIdentity', 'requiredEvidence']);
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(key, 'unknown setting');
  if (value.failureInvestigation !== undefined && typeof value.failureInvestigation !== 'boolean') fail('failureInvestigation', 'must be a boolean');
  if (value.quotaReservePercent !== undefined && (!Number.isFinite(value.quotaReservePercent) || Number(value.quotaReservePercent) < 0 || Number(value.quotaReservePercent) >= 100)) fail('quotaReservePercent', 'must be 0..<100');
  if (value.completion !== undefined) {
    const c = value.completion;
    if (!record(c) || !['scoped', 'whole-product'].includes(String(c.mode)) ||
      !Array.isArray(c.required) || !Array.isArray(c.optional) ||
      ![...c.required, ...c.optional].every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) ||
      new Set([...c.required, ...c.optional]).size !== c.required.length + c.optional.length) fail('completion', 'must declare mode and disjoint required/optional task IDs');
  }
  if (value.acceptanceInputs !== undefined && (!Array.isArray(value.acceptanceInputs) || !value.acceptanceInputs.every(safeRelativePath))) fail('acceptanceInputs', 'must contain relative paths');
  if (value.environmentIdentity !== undefined && (typeof value.environmentIdentity !== 'string' || !value.environmentIdentity.trim())) fail('environmentIdentity', 'must be nonempty');
  if (value.requiredEvidence !== undefined && (!record(value.requiredEvidence) || !Object.entries(value.requiredEvidence).every(([cmd, paths]) => cmd.trim() && Array.isArray(paths) && paths.every(safeRelativePath)))) fail('requiredEvidence', 'must map commands to relative evidence paths');
  if (value.phaseTimeouts !== undefined) {
    if (!record(value.phaseTimeouts)) fail('phaseTimeouts', 'must be an object');
    else for (const [phase, ms] of Object.entries(value.phaseTimeouts)) {
      const max = ['verify', 'advisory', 'investigate'].includes(phase) ? 60_000 : 86_400_000;
      if (!PHASES.includes(phase as Phase) || !Number.isSafeInteger(ms) || Number(ms) < 1 || Number(ms) > max) {
        fail(`phaseTimeouts.${phase}`, `must name a phase and be between 1 and ${max} milliseconds`);
      }
    }
  }
  if (value.idleTimeoutMs !== undefined && (!Number.isSafeInteger(value.idleTimeoutMs) || Number(value.idleTimeoutMs) < 1 || Number(value.idleTimeoutMs) > 86_400_000)) fail('idleTimeoutMs', 'must be 1..86400000');
  if (value.repairRounds !== undefined && (!Number.isInteger(value.repairRounds) || Number(value.repairRounds) < 0 || Number(value.repairRounds) > 2)) fail('repairRounds', 'must be 0..2');
  if (value.nodeRepairRounds !== undefined && (!Number.isInteger(value.nodeRepairRounds) || Number(value.nodeRepairRounds) < 0 || Number(value.nodeRepairRounds) > 2)) fail('nodeRepairRounds', 'must be 0..2');
  if (value.repairProtectedPaths !== undefined && (!Array.isArray(value.repairProtectedPaths) || !value.repairProtectedPaths.every(safeRelativePath))) fail('repairProtectedPaths', 'must contain repository relative paths');
  if (value.checkPrerequisites !== undefined) {
    if (!record(value.checkPrerequisites)) fail('checkPrerequisites', 'must map check commands to producer ID arrays');
    else for (const [command, ids] of Object.entries(value.checkPrerequisites)) {
      if (!command.trim() || /[\0\r\n]/.test(command) || !Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))) fail('checkPrerequisites', 'must map check commands to producer ID arrays');
    }
  }
  for (const key of ['waveChecks', 'reusableWaveChecks', 'finalChecks', 'additionalFinalChecks'] as const) if (value[key] !== undefined &&
    (!Array.isArray(value[key]) || !(value[key] as unknown[]).every(v => typeof v === 'string' && !!v.trim() && !v.includes('\0')))) fail(key, 'must be an array of commands');
  if (value.cachePaths !== undefined && (!Array.isArray(value.cachePaths) || !(value.cachePaths as unknown[]).every(safeRelativePath))) fail('cachePaths', 'must contain repository relative paths');
  for (const key of ['advisoryCommand', 'repairCommand', 'conflictCommand']) if (value[key] !== undefined && (typeof value[key] !== 'string' || !(value[key] as string).trim() || (value[key] as string).includes('\0'))) fail(key, 'must be a nonempty command');
  return problems;
}
