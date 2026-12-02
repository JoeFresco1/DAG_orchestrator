// ---------------------------------------------------------------------------
// Domain types for a run. Defines task statuses, event shapes, the Task and
// RunSettings records, and the split between definition fields (dag.run.json)
// and dynamic fields (state.json). Pure types, constants, and the settings
// validator; this module performs no I/O.
// ---------------------------------------------------------------------------
export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped';

export const TASK_STATUSES: TaskStatus[] = [
  'pending',
  'ready',
  'running',
  'completed',
  'failed',
  'skipped',
];

// End-of-run review scope: none, one reviewer per task, or one for the run.
export type FinalReviewMode = 'off' | 'per-task' | 'run';

// Facts about the tasks a chain-review task covers, gathered when it runs.
export interface TaskCoverage {
  dir: string;
  manifest: string;
  base: string | null;
  head: string | null;
  stat: string;
  files: string;
  tasks: string[];
}

// Outcome of one end-of-run review pass over a task or the whole run.
export interface FinalReviewVerdict {
  verdict: 'pass' | 'fail' | 'error';
  reason: string;
  at: string;
  round: number;
}

import { validateFlowSettings } from './flow3/contracts.js';

// Statuses from which a task will not run again without an explicit retry.
export type TerminalStatus = 'completed' | 'failed' | 'skipped';

// What the UI/CLI show: real status plus two derived states.
export type DisplayStatus = TaskStatus | 'blocked' | 'gated';

// Why an attempt ended badly; lets retries and reports distinguish a real
// command failure from infrastructure trouble.
export type FailureKind =
  | 'exit'
  | 'spawn'
  | 'timeout'
  | 'stalled'
  | 'killed'
  | 'manual'
  | 'interrupted'
  | 'review'
  | 'review-protocol'
  | 'budget'
  | 'integration'
  | 'merge'
  | 'worktree'
  | 'setup'
  | 'plan';

/** Durable outcome state for one Flow 3 external-command dispatch.
 * `not-dispatched` = the attempt is open but the executor has not run yet;
 * `ambiguous` = dispatched and durably marked so, result not yet captured;
 * `captured` = the outcome (exit code, output digest) is durably known;
 * `resolved` = the operator recorded an explicit safe-to-repeat decision. */
export interface DispatchRecord {
  attempt: number;
  attemptId: string;
  phase?: 'setup' | 'work' | 'repair' | 'resolve';
  commandDigest?: string;
  disposition: 'not-dispatched' | 'ambiguous' | 'captured' | 'resolved';
  createdAt: string;
  dispatchedAt?: string;
  terminalAt?: string;
  exitCode?: number | null;
  outputDigest?: string;
  /** Successful result persisted before a crash left the work unverified. */
  requiresReconciliation?: boolean;
  resolution?: 'safe-to-repeat';
  resolvedAt?: string;
  resolutionReason?: string;
  /** An interrupted attempt from before dispatch markers existed: its outcome was never recorded. */
  recoveredAsAmbiguous?: 'legacy-missing-dispatch-record';
}

// Event vocabulary written to events.jsonl and the viewer's live feed.
export type EventType =
  | 'run-start'
  | 'run-stop'
  | 'run-end'
  | 'task-start'
  | 'task-done'
  | 'task-fail'
  | 'task-retry'
  | 'task-timeout'
  | 'task-stalled'
  | 'task-killed'
  | 'task-skip'
  | 'task-interrupted'
  | 'task-review'
  | 'task-repair'
  | 'task-plan'
  | 'task-stall-warning'
  | 'task-review-start'
  | 'task-review-pass'
  | 'task-review-fail'
  | 'run-review'
  | 'notify'
  | 'edit'
  | 'note';

export interface DagEvent {
  // Absolute monotonic cursor; survives ring rotation.
  seq: number;
  ts: string;
  type: EventType;
  taskId: string | null;
  message: string;
}

import type { Reviewer } from './review-policy.js';
import type { HarnessCandidate } from './harness-chain.js';

// One named reviewer's outcome for the most recent review pass.
export interface ReviewerVerdict {
  verdict: 'pass' | 'fail' | 'skipped' | 'error';
  reason: string;
  at: string;
}

// A human checkpoint: the runner waits at `question` until approved/rejected.
export interface ApprovalGate {
  question: string;
  options: string[];
  approved: boolean | null;
}

export interface Task {
  /** Flow 3.0's turn-one brief and single deterministic acceptance command. */
  node?: import('./flow3/contracts.js').NodeBrief;
  nodeState?: import('./flow3/contracts.js').NodeState;
  executionBudget?: import('./execution-budget.js').ExecutionBudget;
  integrationReceipt?: string;
  integrationQueuedAt?: string;
  reviewSourceCommit?: string;
  phaseHistory?: Array<{ attempt: number; phase: string; startedAt: string; finishedAt: string; durationMs: number; outcome: string }>;
  // Lifetime history of Flow 3 external-command dispatches, including explicit
  // recovery decisions; the latest open record holds replay authority.
  dispatchHistory?: DispatchRecord[];
  milestones?: { implementedAt?: string; checkedAt?: string; reviewedAt?: string; integratedAt?: string };
  id: string;
  title: string;
  // Self-contained instructions: inputs, outputs, acceptance criteria.
  spec: string;
  deps: string[];
  status: TaskStatus;
  // Shell command the runner executes. Null = manual task, never auto-run.
  cmd: string | null;
  gate: ApprovalGate | null;
  // Human-readable outcome or failure summary from the last attempt.
  result: string | null;
  createdAt: string;
  // Monotonic creation order; deterministic tiebreak for launch order.
  seq: number;
  // Lifetime command attempts (also the unique attempt-log number).
  attempts: number;
  // Attempts used in the current retry cycle. An explicit `dag retry` resets
  // this without reusing lifetime attempt/log numbers.
  attemptsInCycle: number;
  // Attempt budget for one retry cycle. A harness chain can raise it.
  maxAttempts: number;
  // 0 = no limit. Null = inherit run settings.
  timeoutMs: number | null;
  silenceMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  failureKind: FailureKind | null;
  // Liveness: touched on every stdout/stderr chunk, persisted throttled.
  lastOutputAt: string | null;
  lastOutput: string | null;
  // Child pid while running; used for orphan detection after a crash.
  pid: number | null;
  // Postcondition reviewer: run after the command succeeds. A non-zero exit
  // means the work is not accepted and gets redone (bounded by reviewRounds).
  reviewCmd: string | null;
  reviewRounds: number;
  // Review passes already spent, against the reviewRounds budget.
  reviews: number;
  reviewResult: string | null;
  reviewExitCode: number | null;
  // Integration repair: on permanent failure, requeue upstream deps and redo
  // this node, bounded by repairRounds.
  repairRounds: number;
  repairs: number;
  // Worktree isolation (set when the run uses worktrees): the branch this
  // task's work was committed to and its commit sha.
  branch: string | null;
  commit: string | null;
  // Merge-conflict redos used (separate from command attempts: a conflict is
  // an artifact of parallel work, not a failed command).
  mergeRetries: number;
  // Planning phase: the plan text and where it was written, so the work
  // command can follow it (`{plan}` / `{planFile}` tokens).
  planCmd: string | null;
  plan: string | null;
  // Per-reviewer outcomes for the last review pass, keyed by reviewer name.
  reviewerVerdicts: Record<string, ReviewerVerdict>;
  reviewProtocolAttempts?: Record<string, number>;
  // Why the previous attempt was rejected, fed back to the redo via {lastRejection}.
  lastRejection: string | null;
  // Per-task override for the worktree prepare command.
  prepareCmd: string | null;
  // Reviewers for this task: each emits its own verdict, and the task passes
  // only if every applicable one passes. `when` decides applicability.
  reviewers: Reviewer[];
  // Fallback chain: each attempt advances to the next tool. Null = inherit
  // the run default; [] = no chain (use cmd as written).
  harnessChain: HarnessCandidate[] | null;
  // Tool used by the last attempt, when a chain applied.
  harness: string | null;
  // End-of-run review: the diff this task merged (integration before/after).
  diffBase: string | null;
  diffHead: string | null;
  finalReview: FinalReviewVerdict | null;
  // A task whose subject is other tasks ("review the chain"): the ids it
  // covers. Its spec is a template, rendered with the covered tasks' facts
  // when it runs (see {coverage} tokens), and its verdict decides its status.
  covers: string[] | null;
  coverage: TaskCoverage | null;
  // Model selection: null = use the run default. Commands reference these as
  // {model} / {variant}, so the UI can retarget tasks without editing text.
  model: string | null;
  variant: string | null;
}

// What happens to tasks whose dependency failed. 'block' waits for a human;
// 'skip' marks them skipped so unattended runs still converge.
export type DepFailurePolicy = 'block' | 'skip';
// What happens to tasks sitting on an unapproved gate.
export type GatePolicy = 'wait' | 'skip';

// Settings that arrive from an API body, a CLI flag or a hand-edited file
// are validated in one place: a wrong value must not silently change the
// execution model (an unknown isolation mode used to mean "no isolation").
export interface SettingsProblem {
  field: string;
  reason: string;
}

const PROBLEM = (field: string, reason: string): SettingsProblem => ({ field, reason });

/**
 * Validate a raw settings patch from any entry point. Returns every problem
 * found (never throws) so callers can report them all at once.
 */
export function validateSettingsPatch(patch: Record<string, unknown>): SettingsProblem[] {
  const problems: SettingsProblem[] = [];
  const num = (field: string, min: number, max: number, integer = true): void => {
    const value = patch[field];
    if (value === undefined || value === null) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      problems.push(PROBLEM(field, 'must be a finite number'));
      return;
    }
    if (integer && !Number.isInteger(value)) problems.push(PROBLEM(field, 'must be an integer'));
    if (value < min || value > max) problems.push(PROBLEM(field, `must be between ${min} and ${max}`));
  };
  const oneOf = (field: string, allowed: readonly string[]): void => {
    const value = patch[field];
    if (value === undefined || value === null) return;
    if (typeof value !== 'string' || !allowed.includes(value)) {
      problems.push(PROBLEM(field, `must be one of ${allowed.join('|')}`));
    }
  };
  const text = (field: string, maxLength: number, allowNull = true): void => {
    const value = patch[field];
    if (value === undefined) return;
    if (value === null) {
      if (!allowNull) problems.push(PROBLEM(field, 'cannot be null'));
      return;
    }
    if (typeof value !== 'string') problems.push(PROBLEM(field, 'must be a string'));
    else if (value.length > maxLength) problems.push(PROBLEM(field, `must be at most ${maxLength} characters`));
  };

  num('concurrency', 1, 64);
  num('maxAttempts', 1, 100);
  num('timeoutMs', 0, 24 * 3600_000);
  num('silenceMs', 0, 24 * 3600_000);
  num('maxWallClockMs', 0, 30 * 24 * 3600_000);
  num('finalReviewRounds', 0, 50);
  num('reviewRounds', 0, 50);
  num('repairRounds', 0, 50);
  oneOf('worktree', ['none', 'task']);
  oneOf('executionProfile', ['legacy', 'lean', 'flow3']);
  oneOf('reviewVerdict', ['marker', 'exit-code', 'structured']);
  num('mergeRounds', 0, 50);
  num('taskDeadlineMs', 1, 86_400_000);
  num('implementationAttempts', 1, 50);
  num('infrastructureRetries', 0, 2);
  oneOf('finalReview', ['off', 'per-task', 'run']);
  oneOf('silenceAction', ['warn', 'kill']);
  oneOf('onDepFailure', ['block', 'skip']);
  oneOf('onGateBlocked', ['wait', 'skip']);
  // null is meaningful (auto) for the exit policy.
  if (patch.failOnNonZeroExit !== undefined && patch.failOnNonZeroExit !== null &&
      typeof patch.failOnNonZeroExit !== 'boolean') {
    problems.push(PROBLEM('failOnNonZeroExit', 'must be true, false or null'));
  }
  if (patch.autoPlan !== undefined && typeof patch.autoPlan !== 'boolean') {
    problems.push(PROBLEM('autoPlan', 'must be true or false'));
  }
  text('model', 300);
  text('variant', 100);
  text('notifyCmd', 4000);
  text('finalReviewCmd', 8000);
  text('worktreePrepareCmd', 4000);
  if (patch.flow3 !== undefined) {
    problems.push(...validateFlowSettings(patch.flow3));
  }
  // harnessChain is an array of candidates, validated by parseHarnessChain.
  return problems;
}

/** Render validation problems as a single human-readable line. */
export function describeSettingsProblems(problems: SettingsProblem[]): string {
  return problems.map((p) => `${p.field}: ${p.reason}`).join('; ');
}

export interface RunSettings {
  flow3?: import('./flow3/contracts.js').FlowSettings;
  taskDeadlineMs?: number;
  implementationAttempts?: number;
  infrastructureRetries?: number;
  /** Named policy preset; absent in older saved runs means legacy. */
  executionProfile?: 'legacy' | 'lean' | 'flow3';
  // Workers a single runner may run at once, and the hard per-task wall clock.
  concurrency: number;
  timeoutMs: number;
  silenceMs: number;
  // How a reviewer's verdict is read. 'marker' requires a machine-readable
  // VERDICT: PASS / VERDICT: FAIL: reason line (agent harnesses exit 0
  // either way); 'exit-code' trusts the exit status alone (shell reviewers).
  reviewVerdict: 'marker' | 'exit-code' | 'structured';
  // What a quiet task means. Agents legitimately go minutes without output
  // (buffered tool calls: pytest, mypy, long model turns), so the default is
  // to warn and let the hard timeout bound the task, not to kill on silence.
  silenceAction: 'warn' | 'kill';
  // Default retry budget; an individual task may override it.
  maxAttempts: number;
  onDepFailure: DepFailurePolicy;
  onGateBlocked: GatePolicy;
  // 0 = unlimited. Reaching it stops launching new tasks gracefully.
  maxWallClockMs: number;
  // Per-attempt log file cap.
  logCapBytes: number;
  // Command run on failures/stalls/run end; DAG_EVENT/DAG_TASK/DAG_MESSAGE
  // are set in its environment. Empty = no notifications.
  notifyCmd: string;
  // Model and effort used wherever a command references {model} /
  // {variant}; an individual task can override either.
  model: string;
  variant: string;
  // Command run once per task worktree before the phases (uv sync, pnpm
  // install, …). Without it a suite reviewer in a fresh checkout has no
  // environment to run in. Non-zero exit fails the task as `setup`.
  worktreePrepareCmd: string;
  // Fallback chain for every task that does not define its own; empty = none.
  harnessChain: HarnessCandidate[];
  // End-of-run review: off, one reviewer per task, or one for the whole run.
  finalReview: FinalReviewMode;
  // How many times a failed end-of-run review may send work back.
  finalReviewRounds: number;
  // Command override for the end-of-run reviewer (defaults to the preset).
  finalReviewCmd: string | null;
  // Treat a non-zero work exit as a failure. null = auto: on when a chain is
  // set (a dead tool should hand over), off otherwise (agents lie about codes).
  failOnNonZeroExit: boolean | null;
  // 'task' gives every task its own git worktree on a per-run integration
  // branch; 'none' runs agents directly in the project directory.
  worktree: 'none' | 'task';
  // How many times a task may be redone after a merge conflict with the
  // integration branch (worktree mode only).
  mergeRounds: number;
  // Plan-then-execute by default: when true, a task with no explicit planCmd
  // still runs a planning phase resolved from its harness chain (or inferred
  // from its command prefix), and the work command receives the plan even if
  // it never mentions {plan}/{planFile}. Empty-string planCmd opts a task out.
  autoPlan: boolean;
}

// Baseline settings every run starts from; user settings layer on top.
export const DEFAULT_SETTINGS: RunSettings = {
  concurrency: 4,
  timeoutMs: 60 * 60 * 1000,
  silenceMs: 10 * 60 * 1000,
  silenceAction: 'warn',
  autoPlan: true,
  reviewVerdict: 'marker',
  maxAttempts: 1,
  onDepFailure: 'block',
  onGateBlocked: 'wait',
  maxWallClockMs: 0,
  logCapBytes: 1024 * 1024,
  notifyCmd: '',
  model: '',
  variant: '',
  worktree: 'none',
  worktreePrepareCmd: '',
  harnessChain: [],
  failOnNonZeroExit: null,
  finalReview: 'off',
  finalReviewRounds: 1,
  finalReviewCmd: null,
  mergeRounds: 2,
};

/** A child process recorded at spawn so crash recovery can reap it safely. */
export interface OrphanProcess {
  pid: number;
  /** OS process start time captured when recorded; null when unverifiable. */
  startTime: string | null;
  /** Set only by the live spawn path in the current identity scheme. */
  identitySource?: 'spawn';
  source: 'task' | 'investigation';
  ref: string;
  recordedAt: string;
}

export interface Run {
  flowState?: import('./flow3/contracts.js').FlowState;
  reviewCircuits?: import('./review-protocol.js').AdapterCircuits;
  executionPolicy?: import('./execution-policy.js').ExecutionPolicySnapshot;
  planning?: import('./planning/contracts.js').CompiledPlanning;
  planningState?: import('./planning/contracts.js').PlanningState;
  // Run-level ledger of child pids with their process start times: kept orphans
  // stay reapable across resumes, and no kill happens on pid alone.
  orphanLedger: OrphanProcess[];
  storageVersion: number;
  id: string;
  objective: string;
  createdAt: string;
  updatedAt: string;
  // Bumped on every persist; viewers use it to skip unchanged polls.
  rev: number;
  // Highest event seq ever written; the ring may hold fewer.
  eventSeq: number;
  settings: RunSettings;
  tasks: Record<string, Task>;
  // Ring of recent events for the API; full history lives in events.jsonl.
  events: DagEvent[];
}

// Bumped when the on-disk shape changes; older files are migrated on load.
export const STORAGE_VERSION = 2;
// One runner, many workers: this caps how many workers it can run at once.
export const MAX_CONCURRENCY = 64;
// In-memory events kept for API responses; events.jsonl holds the full history.
export const EVENT_RING_LIMIT = 200;
// Rotate the event log past this size so tail reads stay cheap.
export const EVENT_LOG_ROTATE_BYTES = 20 * 1024 * 1024;
// Truncation limits for values surfaced in status/list output.
export const RESULT_LIMIT = 4000;
export const OUTPUT_TAIL_LIMIT = 2000;
export const ATTEMPT_LOG_CAP_DEFAULT = 1024 * 1024;

// Task fields stored in the definition file. Everything here is authored, not
// observed, so it changes only when a user edits the task.
export const DEFINITION_FIELDS = [
  'node',
  'id',
  'title',
  'spec',
  'deps',
  'cmd',
  'gate',
  'createdAt',
  'seq',
  'maxAttempts',
  'timeoutMs',
  'silenceMs',
  'reviewCmd',
  'reviewRounds',
  'repairRounds',
  'planCmd',
  'model',
  'variant',
  'reviewers',
  'prepareCmd',
  'harnessChain',
  'covers',
] as const;

// Task fields stored in the state sidecar. These change constantly as a run
// progresses, which is exactly why they live apart from the definition.
export const DYNAMIC_FIELDS = [
  'nodeState',
  'executionBudget', 'integrationReceipt', 'phaseHistory', 'dispatchHistory', 'milestones',
  'integrationQueuedAt',
  'reviewSourceCommit',
  'status',
  'result',
  'attempts',
  'attemptsInCycle',
  'startedAt',
  'finishedAt',
  'exitCode',
  'failureKind',
  'lastOutputAt',
  'lastOutput',
  'pid',
  'reviews',
  'reviewResult',
  'reviewExitCode',
  'repairs',
  'branch',
  'commit',
  'mergeRetries',
  'plan',
  'reviewerVerdicts',
  'reviewProtocolAttempts',
  'lastRejection',
  'harness',
  'diffBase',
  'diffHead',
  'finalReview',
  'coverage',
] as const;

// Cap on stored plan text; plans are prompts, not deliverables.
export const PLAN_LIMIT = 20000;

export type DagConvergence = 'empty' | 'all-done' | 'active';
