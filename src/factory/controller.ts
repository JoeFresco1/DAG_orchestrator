/**
 * Closed-loop factory controller. This module compiles each control-plane
 * phase into ordinary run tasks and delegates every launch, retry, review,
 * dependency decision, and recovery step to DagRunner.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve, relative, posix } from 'node:path';
import {
  addTask,
  atomicWriteJson,
  loadRun,
  readAttemptLog,
  readJsonFileWithBackup,
  runPaths,
  saveRun,
  newRun,
} from '../store.js';
import { DagRunner, type Executor } from '../runner.js';
import type { Run, Task, DagEvent } from '../types.js';
import type { Reviewer } from '../review-policy.js';
import { ensureIntegrationWorktree, snapshotExcludes } from '../git-worktree.js';
import { createFactoryGraphModel, validateFactoryGraphModel, type FactoryGraphModel } from './graph-model.js';
import type { FactoryEvidenceRef, FactorySidecarManifest } from './contracts.js';
import { buildCodeGraph, validateCodeGraphIndex, type CodeGraphIndex } from './code-graph.js';
import { compileContext, expandContext, type ContextPacket } from './context-compiler.js';
import { analyzeObservations, type NormalizedObservation, type RawObservation } from './observations.js';
import { createHypotheses, validateHypothesisSet, type DefectHypothesis, type HypothesisSet } from './hypotheses.js';
import { preverifyHypothesis, type PreverificationResult } from './preverification.js';
import { createVerificationPacket, adjudicateVerification, renderVerificationPrompt, type VerificationPacket, type VerificationResult } from './verification.js';
import { createRootCauseGraph, validateRootCauseGraph, type RootCauseAssessment, type VerifiedDefect } from './root-causes.js';
import { compileRemediation, createRemediationTasks } from './remediation.js';
import { analyzeSemanticImpact } from './impact.js';
import { generateReviewUnits } from './review-units.js';
import { createRecertificationPlan, completeRecertification, type RecertificationPlan } from './recertification.js';
import { createCertification, saveCertification, type Certification, type CertificationEvidence, type CertificationInput } from './certification.js';
import { createBaseline, saveBaseline, type BaselinePolicy, type BaselinePromotion } from './baseline.js';
import { validateCertificationClaims, type CertificationClaim } from './certification-invalidation.js';
import { evaluateAndSaveConvergence, type ConvergenceAssessment, type ConvergencePolicy } from './convergence.js';
import { buildConfidenceFrontier } from './confidence-frontier.js';
import { accountReviewUsage, createReviewBudget } from './review-budget.js';
import { calculateRiskCoverage } from './risk-coverage.js';
import { rankReviewableUnits } from './risk.js';
import { summarizeFactoryTelemetry } from './telemetry.js';
import type { PlanningManifest } from '../planning/contracts.js';
import { validatePlan } from '../planning/validation.js';
import { compilePlan, attachPlanning, checkCommand, planningDefinition } from '../planning/compile.js';
import { missingPlanningAcceptance } from '../planning/runtime.js';

export interface FactoryRequirementInput {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

export interface FactoryImplementationInput {
  id: string;
  title: string;
  spec: string;
  cmd: string;
  deps?: string[];
  requirementIds: string[];
  /** Repository-relative files this task owns or is expected to change. */
  codeUnits: string[];
  reviewCmd?: string;
  maxAttempts?: number;
}

export interface FactoryCheckInput {
  id: string;
  title: string;
  cmd: string;
  requirementIds?: string[];
}

export interface StructuredFactoryGoal {
  schemaVersion: 1;
  /** Internal normalized view of explicitly upgraded schemaVersion 2 input. */
  planning?: PlanningManifest;
  planningReview?: import('../planning/contracts.js').PlanningReview;
  mode?: 'build' | 'review';
  goal: { id: string; title: string; description: string };
  requirements: FactoryRequirementInput[];
  implementation: FactoryImplementationInput[];
  review?: { codeUnits?: string[]; sourceRunFile?: string };
  checks: FactoryCheckInput[];
  phases: {
    review: { command: string };
    verification: { command: string };
    rootCause: { command: string };
    remediation: { command: string; maxTasks?: number };
    regression: { command: string };
    recertification: { reviewCmd: string };
  };
  coverage: { criticalFlow: number; weightedRisk: number };
  certificationPolicy?: BaselinePolicy;
  convergencePolicy?: ConvergencePolicy;
}

export interface StructuredFactoryGoalV2 extends Omit<StructuredFactoryGoal, 'schemaVersion' | 'implementation' | 'requirements' | 'checks' | 'planning'> {
  schemaVersion: 2;
  planning: PlanningManifest;
  /** Existing project certification checks, distinct from task-local acceptance. */
  checks?: FactoryCheckInput[];
}

/** Factory orchestration consumes a generated view of the canonical contract. */
export function normalizeFactoryGoal(input: StructuredFactoryGoal | StructuredFactoryGoalV2): StructuredFactoryGoal {
  if (input.schemaVersion === 1) return input;
  if (input.schemaVersion !== 2) throw Error('Unsupported structured factory goal version');
  if ('implementation' in input || 'requirements' in input) throw Error('Version 2 factory goals must not define competing implementation or requirement records');
  const plan = input.planning, report = validatePlan(plan);
  if (!report.valid) throw Error(`Invalid factory planning contract: ${report.findings.map(f => `${f.rule}: ${f.message}`).join('; ')}`);
  if (input.mode === 'review') throw Error('Use legacy review-only goals for existing-repository review; version 2 plans describe executable task ownership');
  const compiled = compilePlan(plan);
  return { ...input, schemaVersion: 1, planning: plan,
    requirements: plan.requirements.map(r => ({ id: r.id, title: r.title, description: r.description,
      acceptanceCriteria: r.acceptance.map(id => plan.criteria.find(c => c.id === id)!.text) })),
    implementation: plan.tasks.map(t => ({ id: t.id, title: t.title, spec: compiled.tasks[t.id]!.spec, cmd: compiled.tasks[t.id]!.cmd!,
      deps: compiled.tasks[t.id]!.deps, requirementIds: t.requirements,
      codeUnits: (t.files ?? []).filter(f => f.role !== 'frozen').map(f => f.path), reviewCmd: t.reviewCmd, maxAttempts: t.maxAttempts })),
    checks: [...(input.checks ?? []), ...plan.tasks.flatMap(t => t.checks.map(c => ({ id: `${t.id}/${c.id}`, title: `${t.title}: ${c.id}`, cmd: checkCommand(c), requirementIds: t.requirements })))],
  };
}

/** Explicit fresh-goal upgrade: require authored ownership, never guess it from prose. */
export function upgradeFactoryGoal(legacy: StructuredFactoryGoal, planning: PlanningManifest): StructuredFactoryGoalV2 {
  if (legacy.schemaVersion !== 1 || legacy.mode === 'review') throw Error('Upgrade requires a version 1 implementation goal');
  const upgraded: StructuredFactoryGoalV2 = { ...legacy, schemaVersion: 2, planning };
  delete (upgraded as unknown as Record<string, unknown>).implementation;
  delete (upgraded as unknown as Record<string, unknown>).requirements;
  const generated = normalizeFactoryGoal(upgraded);
  for (const original of legacy.requirements) {
    const replacement = generated.requirements.find(r => r.id === original.id);
    if (!replacement || replacement.description !== original.description) throw Error(`Upgrade loses original requirement acceptance: ${original.id}`);
    const remaining = [...replacement.acceptanceCriteria];
    for (const text of original.acceptanceCriteria) {
      const index = remaining.indexOf(text);
      if (index < 0) throw Error(`Upgrade loses original requirement acceptance: ${original.id}`);
      remaining.splice(index, 1);
    }
  }
  return upgraded;
}

export type FactoryStage = 'implementation' | 'quality' | 'verification' | 'root_cause' | 'report' | 'reported' | 'remediation' | 'remediation_verification' | 'recertification' | 'convergence' | 'complete';
export type FactoryStatus = 'ready' | 'running' | 'waiting' | 'completed';

export interface FactoryTaskGroups {
  implementation: Record<string, string>;
  checks: Record<string, string>;
  review: string | null;
  verification: Record<string, string>;
  rootCause: string | null;
  remediation: Record<string, string>;
  remediationVerification: Record<string, string>;
  regression: string | null;
  recertification: Record<string, string>;
}

export interface FactoryControllerState {
  schemaVersion: 1;
  runId: string;
  goalHash: string;
  stage: FactoryStage;
  status: FactoryStatus;
  tasks: FactoryTaskGroups;
  lastError: string | null;
  reviewSourceCommit?: string;
  updatedAt: string;
}

export interface FactoryReviewReport {
  schemaVersion: 1;
  runId: string;
  goalTitle: string;
  sourceCommit: string;
  reviewedCodeUnits: string[];
  observations: ReturnType<typeof analyzeObservations>['observations'];
  verificationResults: VerificationResult[];
  verifiedDefects: VerifiedDefect[];
  rootCauses: ReturnType<typeof createRootCauseGraph>['root_causes'];
  proposedRemediationTasks: number;
}

export interface FactoryControllerOptions {
  executor?: Executor;
  cwd?: string;
  onEvent?: (event: DagEvent) => void;
  convergenceAssessment?: Omit<ConvergenceAssessment, 'runId' | 'certification' | 'currentCertificationState'>;
  convergencePolicy?: ConvergencePolicy;
}

export interface FactoryControllerResult {
  state: FactoryControllerState;
  runId: string;
  file: string;
  certification: Certification | null;
  summary: string;
}

const CONTROLLER_FILE = 'controller-v1.json';
const MANIFEST_FILE = 'manifest.json';
const GRAPH_FILE = 'graph-model-v1.json';
const CODE_GRAPH_FILE = 'code-v1.json';
const REGRESSION_TEST_ID = 'code:v1:test/factory-regression' as const;
const NOOP_CMD = 'node -e "process.exit(0)"';

/** Create and execute a factory run. Repeating start with the same goal resumes it. */
export async function startFactory(
  inputGoal: StructuredFactoryGoal | StructuredFactoryGoalV2,
  runFile: string,
  options: FactoryControllerOptions = {},
): Promise<FactoryControllerResult> {
  const goal = normalizeFactoryGoal(inputGoal);
  validateFactoryGoal(goal);
  const file = resolve(runFile);
  const paths = runPaths(file);
  const statePath = join(paths.factory, CONTROLLER_FILE);
  const goalHash = sha256(canonicalJson(goal));
  let run: Run;
  let state: FactoryControllerState;

  if (existsSync(statePath)) {
    run = loadRun(file);
    state = loadControllerState(file, run.id);
    if (state.goalHash !== goalHash) throw new Error('factory run already belongs to a different structured goal; use a new run file');
    const persistedGoal = loadArtifact<StructuredFactoryGoal>(file, goalHash, 'goal-v1.json');
    validateFactoryGoal(persistedGoal);
  } else {
    run = existsSync(file) ? loadRun(file) : newRun(goal.goal.title);
    if (Object.keys(run.tasks).length > 0) {
      throw new Error(`run ${run.id} already has tasks and no factory controller state; use a fresh run file`);
    }
    run.objective = goal.goal.title;
    if (!existsSync(file)) saveRun(run, file);
    initializeManifest(file, run.id);
    saveArtifact(file, run.id, 'goal-v1.json', goal);
    const graph = createRequirementGraph(goal);
    validateFactoryGraphModel(graph);
    saveArtifact(file, run.id, GRAPH_FILE, graph);
    state = {
      schemaVersion: 1,
      runId: run.id,
      goalHash,
      stage: 'implementation',
      status: 'ready',
      tasks: emptyTaskGroups(),
      lastError: null,
      ...(goal.mode === 'review' ? { reviewSourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: options.cwd ?? dirname(file), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    compileImplementationTasks(run, goal, state, graph, goalHash);
    validateFactoryGraphModel(graph);
    saveArtifact(file, run.id, GRAPH_FILE, graph);
    saveControllerState(file, state);
    saveRun(run, file);
  }

  return driveFactory(run, state, file, goal, options);
}

/** Continue from the controller checkpoint and the normal persisted DAG task state. */
export async function resumeFactory(runFile: string, options: FactoryControllerOptions = {}): Promise<FactoryControllerResult> {
  const file = resolve(runFile);
  const run = loadRun(file);
  const state = loadControllerState(file, run.id);
  const goal = loadArtifact<StructuredFactoryGoal>(file, state.goalHash, 'goal-v1.json');
  validateFactoryGoal(goal);
  if (sha256(canonicalJson(goal)) !== state.goalHash) throw new Error('persisted factory goal hash mismatch');
  return driveFactory(run, state, file, goal, options);
}

/** Read the review report without changing the run or authorizing repairs. */
export function factoryReviewReport(runFile: string): FactoryReviewReport {
  const file = resolve(runFile);
  const run = loadRun(file);
  const state = loadControllerState(file, run.id);
  return loadArtifact<FactoryReviewReport>(file, state.goalHash, 'review-report-v1.json');
}

/** Explicitly authorize the proposed remediation DAG after inspecting the report. */
export async function fixFactoryReview(runFile: string, options: FactoryControllerOptions = {}): Promise<FactoryControllerResult> {
  const file = resolve(runFile);
  const run = loadRun(file);
  const state = loadControllerState(file, run.id);
  if (state.stage !== 'report' && state.stage !== 'reported') throw new Error('factory review has no pending repair decision');
  const goal = loadArtifact<StructuredFactoryGoal>(file, state.goalHash, 'goal-v1.json');
  validateFactoryGoal(goal);
  const report = factoryReviewReport(file);
  if (report.verifiedDefects.length === 0) throw new Error('review report has no verified defects to repair');
  const root = factoryWorkingRoot(run, file, options.cwd ?? dirname(file));
  if (repositoryCommit(root, run, file) !== report.sourceCommit) {
    throw new Error('source changed since the review report; start a fresh review before repairing');
  }
  scheduleRemediationStage(run, state, file, goal, state.goalHash);
  state.stage = 'remediation';
  state.status = 'ready';
  state.lastError = null;
  checkpoint(file, state);
  saveRun(run, file);
  return driveFactory(run, state, file, goal, options);
}

/** Finish a review with unresolved findings recorded, without running repairs. */
export function closeFactoryReview(runFile: string): FactoryControllerResult {
  const file = resolve(runFile);
  const run = loadRun(file);
  const state = loadControllerState(file, run.id);
  if (state.stage !== 'report') throw new Error('factory review is not awaiting a repair decision');
  factoryReviewReport(file);
  state.stage = 'reported';
  state.status = 'completed';
  state.lastError = null;
  checkpoint(file, state);
  return factoryStatus(file);
}

/** Read the versioned controller checkpoint without modifying the run. */
export function factoryStatus(runFile: string): FactoryControllerResult {
  const file = resolve(runFile);
  const run = loadRun(file);
  const state = loadControllerState(file, run.id);
  const certification = loadArtifact<Certification>(file, state.goalHash, 'certification-v1.json', true);
  if (state.stage === 'report' || state.stage === 'reported') {
    const report = factoryReviewReport(file);
    try {
      const root = dirname(file);
      const current = run.settings.worktree === 'task'
        ? execFileSync('git', ['rev-parse', `dag/${run.id}`], { cwd: root, encoding: 'utf8' }).trim()
        : repositoryCommit(root, run, file);
      if (current !== report.sourceCommit) throw new Error('source commit changed since the report');
    } catch (error) {
      const stale = { ...state, status: 'waiting' as const, lastError: `review report is stale: ${error instanceof Error ? error.message : String(error)}; start a new review run` };
      return { state: stale, runId: run.id, file, certification, summary: summarizeController(run, stale) };
    }
  }
  if (state.stage === 'complete' && certification) {
    try {
      const root = dirname(file);
      const current = run.settings.worktree === 'task'
        ? execFileSync('git', ['rev-parse', `dag/${run.id}`], { cwd: root, encoding: 'utf8' }).trim()
        : repositoryCommit(root, run, file);
      if (current !== certification.commit) throw new Error('source commit changed since certification');
    } catch (error) {
      const stale = { ...state, status: 'waiting' as const, lastError: `certificate is stale: ${error instanceof Error ? error.message : String(error)}; start a new review run` };
      return { state: stale, runId: run.id, file, certification, summary: summarizeController(run, stale) };
    }
  }
  return { state, runId: run.id, file, certification, summary: summarizeController(run, state) };
}

async function driveFactory(
  run: Run,
  state: FactoryControllerState,
  file: string,
  goal: StructuredFactoryGoal,
  options: FactoryControllerOptions,
): Promise<FactoryControllerResult> {
  if (state.stage === 'complete') return factoryStatus(file);
  if (state.stage === 'reported') return factoryStatus(file);
  if (state.stage === 'report') {
    state.status = 'waiting';
    state.lastError = 'review report ready; inspect dag factory report, then run dag factory fix or dag factory close';
    checkpoint(file, state);
    return factoryStatus(file);
  }
  let turns = 0;
  state.lastError = null;
  while (state.stage !== 'complete' && turns++ < 12) {
    if (state.stage === 'implementation') {
      const graph = loadArtifact<FactoryGraphModel>(file, state.goalHash, GRAPH_FILE);
      compileImplementationTasks(run, goal, state, graph, state.goalHash);
      validateFactoryGraphModel(graph);
      saveArtifact(file, run.id, GRAPH_FILE, graph);
      saveRun(run, file);
      checkpoint(file, state);
    }
    state.status = 'running';
    checkpoint(file, state);
    const scope = stageTaskIds(state);
    if (scope.length > 0) {
      const runner = new DagRunner(run, {
        file,
        cwd: options.cwd ?? dirname(file),
        executor: options.executor,
        persist: (current) => saveRun(current, file),
        onEvent: options.onEvent,
      });
      await runner.start(new Set(scope));
      saveRun(run, file);
      if (scope.some((id) => run.tasks[id]?.status !== 'completed')) {
        state.status = 'waiting';
        checkpoint(file, state);
        return resultOf(run, state, file);
      }
    }

    try {
      switch (state.stage) {
        case 'implementation':
          prepareQualityStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = 'quality';
          break;
        case 'quality':
          processQualityStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = 'verification';
          break;
        case 'verification':
          processVerificationStage(run, state, file, goal, state.goalHash);
          state.stage = 'root_cause';
          break;
        case 'root_cause':
          processRootCauseStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = goal.mode === 'review' && factoryReviewReport(file).verifiedDefects.length > 0 ? 'report' : 'remediation';
          break;
        case 'report':
          break;
        case 'remediation':
          prepareRemediationVerificationStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = 'remediation_verification';
          break;
        case 'remediation_verification':
          processRemediationVerificationStage(run, state, file, state.goalHash);
          prepareRecertificationStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = 'recertification';
          break;
        case 'recertification':
          processRecertificationStage(run, state, file, goal, state.goalHash, factoryWorkingRoot(run, file, options.cwd ?? dirname(file)));
          state.stage = 'convergence';
          break;
        case 'convergence':
          processConvergenceStage(run, state, file, goal, options);
          state.stage = 'complete';
          state.status = 'completed';
          break;
      }
      checkpoint(file, state);
      saveRun(run, file);
    } catch (error) {
      state.status = 'waiting';
      state.lastError = error instanceof Error ? error.message : String(error);
      checkpoint(file, state);
      saveRun(run, file);
      return resultOf(run, state, file);
    }
  }
  if (state.stage !== 'complete') {
    state.status = 'waiting';
    state.lastError = 'factory stage limit reached; resume to continue';
  } else {
    state.status = 'completed';
  }
  checkpoint(file, state);
  return resultOf(run, state, file);
}

function prepareQualityStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, goalHash: string, rootDir: string): void {
  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  const index = buildGoalCodeGraph(goal, rootDir);
  attachCodeGraph(model, index, goal, goalHash);
  addCodeEntity(index, model, REGRESSION_TEST_ID, 'test', 'Factory regression suite');
  saveArtifact(file, run.id, CODE_GRAPH_FILE, index);
  saveArtifact(file, run.id, GRAPH_FILE, model);

  const implementationIds = Object.values(state.tasks.implementation);
  for (const check of goal.checks) {
    const task = ensureTask(run, taskId(goalHash, 'check', check.id), {
      title: check.title,
      spec: renderCheckSpec(goal, check),
      deps: implementationIds,
      cmd: check.cmd,
    });
    state.tasks.checks[check.id] = task.id;
    ensureExecutionEntity(model, task, 'verification_task');
    for (const implementationId of implementationIds) addExecutionEdge(model, 'verifies', task.id, implementationId);
  }
  const review = ensureTask(run, taskId(goalHash, 'review', 'implementation'), {
    title: `Factory review: ${goal.goal.title}`,
    spec: renderReviewSpec(goal, file, index),
    deps: implementationIds,
    cmd: goal.phases.review.command,
  });
  state.tasks.review = review.id;
  ensureExecutionEntity(model, review, 'review_task');
  for (const implementationId of implementationIds) addExecutionEdge(model, 'reviews', review.id, implementationId);
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);
  saveRun(run, file);
}

function processQualityStage(
  run: Run,
  state: FactoryControllerState,
  file: string,
  goal: StructuredFactoryGoal,
  goalHash: string,
  rootDir: string,
): void {
  const reviewTask = requiredTask(run, state.tasks.review, 'implementation review');
  const reviewOutput = parseJsonOutput(taskOutput(file, reviewTask), 'review observations');
  const raw = normalizeRawObservations(reviewOutput);
  const index = loadArtifact<CodeGraphIndex>(file, goalHash, CODE_GRAPH_FILE);
  const requestedFiles = goal.mode === 'review' ? reviewCodePaths(goal, index) :
    [...new Set(goal.implementation.flatMap((task) => task.codeUnits.map(normalizeRepoPath)))].sort();
  const reviewedFiles = normalizeReviewedFiles(reviewOutput, requestedFiles);
  saveArtifact(file, run.id, 'review-coverage-v1.json', {
    schemaVersion: 1, requestedFiles, reviewedFiles,
    sourceFiles: index.files.filter((entry) => requestedFiles.includes(entry.path)),
    reviewTaskId: reviewTask.id,
  });
  const analyzed = analyzeObservations(raw, { codeGraph: index });
  const hypotheses = createHypotheses(analyzed.observations, analyzed.clusters);
  validateHypothesisSet(hypotheses);
  const packets: Record<string, { context: ContextPacket; preverification: PreverificationResult; packet: VerificationPacket }> = {};
  for (const hypothesis of hypotheses.hypotheses) {
    const observations = analyzed.observations.filter((item) => hypothesis.observations.includes(item.id as DefectHypothesis['observations'][number]));
    const context = compileContext({
      index,
      rootDir,
      request: `Adversarially verify: ${hypothesis.claim}`,
      previousFindings: observations.map((item) => ({ id: item.id, title: item.title, content: JSON.stringify(item), sourcePath: item.files[0] })),
    });
    const preverification = preverifyHypothesis(hypothesis, {
      rootDir,
      observations,
      codeGraph: index,
      graphIsComplete: true,
    });
    const packet = createVerificationPacket(hypothesis, context, preverification);
    packets[hypothesis.id] = { context, preverification, packet };
  }

  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  const observationIdBySource = new Map<string, string[]>();
  for (const observation of analyzed.observations) {
    addDefectEntity(model, observation.id, 'observation', observation.title, [observation.id]);
    for (const source of observation.files) {
      const ids = observationIdBySource.get(source) ?? [];
      ids.push(observation.id);
      observationIdBySource.set(source, ids);
      for (const codeEntity of index.graph.entities.filter((entity) => entity.sourcePath === source && entity.kind === 'symbol')) {
        addCrossLink(model, { type: 'involves', from: codeEntity.id as `code:v1:${string}`, to: observation.id as `defect:v1:${string}` });
      }
    }
  }
  for (const link of analyzed.corroborates) addDefectEdge(model, link.type, link.from, link.to);
  for (const hypothesis of hypotheses.hypotheses) {
    addDefectEntity(model, hypothesis.id, 'hypothesis', hypothesis.claim, hypothesis.observations);
    for (const observationId of hypothesis.observations) addDefectEdge(model, 'supports', observationId, hypothesis.id);
  }
  for (const observationId of analyzed.observations.map((item) => item.id)) {
    if (reviewTask.id) addCrossLink(model, { type: 'produced', from: executionEntityId(reviewTask.id), to: observationId as `defect:v1:${string}` });
  }
  // Keep the requirement -> code -> execution -> observation chain explicit.
  for (const [logicalId, implementationTaskId] of Object.entries(state.tasks.implementation)) {
    const input = goal.implementation.find((item) => item.id === logicalId)!;
    const files = new Set(input.codeUnits.map(normalizeRepoPath));
    const relevant = new Set([...files].flatMap((path) => observationIdBySource.get(path) ?? []));
    for (const observationId of relevant) addCrossLink(model, {
      type: 'produced', from: executionEntityId(implementationTaskId), to: observationId as `defect:v1:${string}`,
    });
  }

  const initialEvidence = qualityEvidence(file, state, run, goal);
  const currentCommit = repositoryCommit(rootDir, run, file);
  if (goal.mode === 'review' && currentCommit !== state.reviewSourceCommit) {
    throw new Error('review source changed before the report; start a fresh review without source edits');
  }
  const specHash = sha256(canonicalJson(model.graphs.requirement));
  const codeHash = sha256(canonicalJson(index.graph));
  const testHash = sha256(canonicalJson(initialEvidence.deterministicChecks));
  const residualFindings = analyzed.observations.map((item) => ({
    id: `observation:${item.id}`,
    severity: 'medium' as const,
    description: `Unverified reviewer observation: ${item.title}`,
    evidence: [initialEvidence.reviewEvidence.evidence[0]!],
  }));
  const certInput: CertificationInput = {
    runId: run.id,
    commit: currentCommit,
    specificationGraphHash: specHash,
    architectureGraphHash: codeHash,
    testStateHash: testHash,
    deterministicChecks: initialEvidence.deterministicChecks,
    reviewEvidence: [initialEvidence.reviewEvidence],
    acceptedRisks: [],
    residualFindings,
    criticalFlowCoverage: goal.coverage.criticalFlow,
    weightedRiskCoverage: goal.coverage.weightedRisk,
  };
  const baseline = createBaseline(certInput, goal.certificationPolicy);
  saveBaseline(file, baseline);
  saveArtifact(file, run.id, 'baseline-initial-v1.json', baseline);
  if (baseline.status !== 'certified') {
    throw new Error(`initial quality evidence did not certify a baseline: ${baseline.reasons.join('; ')}`);
  }
  const claims = createInitialClaims(goal, index, baseline);
  validateCertificationClaims(claims);
  saveArtifact(file, run.id, 'certification-claims-v1.json', claims);
  saveArtifact(file, run.id, 'observations-v1.json', analyzed);
  saveArtifact(file, run.id, 'hypotheses-v1.json', hypotheses);
  saveArtifact(file, run.id, 'verification-packets-v1.json', packets);
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);

  for (const hypothesis of hypotheses.hypotheses) {
    const packet = packets[hypothesis.id]!.packet;
    const linkedTaskIds = implementationTasksForHypothesis(goal, state, hypothesis, analyzed.observations);
    const task = ensureTask(run, taskId(goalHash, 'verification', hypothesis.id), {
      title: `Verify defect hypothesis: ${hypothesis.claim}`,
      spec: renderVerificationPrompt(packet),
      deps: [reviewTask.id],
      cmd: goal.phases.verification.command,
    });
    state.tasks.verification[hypothesis.id] = task.id;
    ensureExecutionEntity(model, task, 'verification_task');
    for (const implementationId of linkedTaskIds) addExecutionEdge(model, 'verifies', task.id, implementationId);
  }
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);
  saveRun(run, file);
}

function processVerificationStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, goalHash: string): void {
  const hypotheses = loadArtifact<HypothesisSet>(file, goalHash, 'hypotheses-v1.json');
  const packets = loadArtifact<Record<string, { context: ContextPacket; preverification: PreverificationResult; packet: VerificationPacket }>>(
    file, goalHash, 'verification-packets-v1.json',
  );
  const results: VerificationResult[] = [];
  const updated = hypotheses.hypotheses.map((hypothesis) => {
    const taskIdValue = state.tasks.verification[hypothesis.id];
    if (!taskIdValue) return { ...hypothesis, status: 'rejected' as const };
    const task = requiredTask(run, taskIdValue, `verification for ${hypothesis.id}`);
    const assessment = parseJsonOutput(taskOutput(file, task), `verification assessment for ${hypothesis.id}`);
    const result = adjudicateVerification(packets[hypothesis.id]!.packet, assessment);
    results.push(result);
    return { ...hypothesis, status: result.verdict === 'verified' ? 'verified' as const : result.verdict === 'rejected' ? 'rejected' as const : 'disputed' as const };
  });
  const updatedSet: HypothesisSet = { schemaVersion: 1, hypotheses: updated };
  const observations = loadArtifact<ReturnType<typeof analyzeObservations>>(file, goalHash, 'observations-v1.json');
  const defectByHypothesis = new Map<string, VerifiedDefect>();
  for (const result of results.filter((item) => item.verdict === 'verified')) {
    const hypothesis = updated.find((item) => item.id === result.hypothesis_id)!;
    const linkedObservations = observations.observations.filter((item) => hypothesis.observations.includes(item.id as DefectHypothesis['observations'][number]));
    const components = [...new Set(linkedObservations.flatMap((item) => [...item.files, ...item.symbols, ...item.dependencies]))].sort();
    const defect: VerifiedDefect = {
      id: `defect:v1:defect.${sha256(hypothesis.id)}`,
      title: hypothesis.claim,
      severity: severityFrom(linkedObservations),
      affected_components: components,
      verification: result,
    };
    defectByHypothesis.set(hypothesis.id, defect);
  }
  validateHypothesisSet(updatedSet);
  saveArtifact(file, run.id, 'hypotheses-v1.json', updatedSet);
  saveArtifact(file, run.id, 'verification-v1.json', {
    schemaVersion: 1,
    results,
    verifiedDefects: [...defectByHypothesis.values()],
  });
  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  for (const [hypothesisId, defect] of defectByHypothesis) {
    addDefectEntity(model, defect.id, 'defect', defect.title, defect.verification.evidence_for.map((item) => item.evidenceId));
    addDefectEdge(model, 'supports', hypothesisId, defect.id);
    for (const observationId of updated.find((item) => item.id === hypothesisId)!.observations) {
      addCrossLink(model, { type: 'supports', from: observationId as `defect:v1:${string}`, to: defect.id as `defect:v1:${string}` });
    }
  }
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);

  const verified = [...defectByHypothesis.values()];
  if (verified.length > 0) {
    const task = ensureTask(run, taskId(goalHash, 'root-cause', 'assessment'), {
      title: 'Assess shared root causes for verified defects',
      spec: renderRootCauseSpec(verified),
      deps: Object.values(state.tasks.verification),
      cmd: goal.phases.rootCause.command,
    });
    state.tasks.rootCause = task.id;
    ensureExecutionEntity(model, task, 'verification_task');
    validateFactoryGraphModel(model);
    saveArtifact(file, run.id, GRAPH_FILE, model);
  }
  saveRun(run, file);
}

function processRootCauseStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, goalHash: string, rootDir: string): void {
  const verification = loadArtifact<{ verifiedDefects: VerifiedDefect[]; results: VerificationResult[] }>(file, goalHash, 'verification-v1.json');
  let assessments: RootCauseAssessment[] = [];
  if (verification.verifiedDefects.length > 0) {
    const task = requiredTask(run, state.tasks.rootCause, 'root-cause assessment');
    const raw = parseJsonOutput(taskOutput(file, task), 'root-cause assessments');
    if (!Array.isArray(raw)) throw new Error('root-cause command must emit a JSON array of RootCauseAssessment objects');
    assessments = raw as RootCauseAssessment[];
  }
  const graph = createRootCauseGraph(verification.verifiedDefects, assessments);
  validateRootCauseGraph(graph);
  saveArtifact(file, run.id, 'root-causes-v1.json', graph);
  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  for (const defect of graph.defects) {
    addDefectEntity(model, defect.id, 'defect', defect.title, defect.verification.evidence_for.map((item) => item.evidenceId));
  }
  for (const cause of graph.root_causes) {
    addDefectEntity(model, cause.id, 'root_cause', cause.title, cause.evidence.map((item) => item.evidence_id));
    for (const defectId of cause.defects) {
      addDefectEdge(model, 'explains', cause.id, defectId);
      addCrossLink(model, { type: 'explained_by', from: defectId as `defect:v1:${string}`, to: cause.id as `defect:v1:${string}` });
    }
  }
  const codeGraph = loadArtifact<CodeGraphIndex>(file, goalHash, CODE_GRAPH_FILE);
  const remediation = compileRemediation({
    defects: graph.defects,
    rootCauses: graph.root_causes,
    codeGraph,
    maxTasks: goal.phases.remediation.maxTasks,
  });
  saveArtifact(file, run.id, 'remediation-plan-v1.json', remediation);
  const observations = loadArtifact<ReturnType<typeof analyzeObservations>>(file, goalHash, 'observations-v1.json');
  const reviewCoverage = loadArtifact<{ reviewedFiles: string[] }>(file, goalHash, 'review-coverage-v1.json');
  const report: FactoryReviewReport = {
    schemaVersion: 1, runId: run.id, goalTitle: goal.goal.title,
    sourceCommit: repositoryCommit(rootDir, run, file),
    reviewedCodeUnits: reviewCoverage.reviewedFiles,
    observations: observations.observations,
    verificationResults: verification.results,
    verifiedDefects: verification.verifiedDefects,
    rootCauses: graph.root_causes,
    proposedRemediationTasks: remediation.nodes.length,
  };
  if (goal.mode === 'review' && report.sourceCommit !== state.reviewSourceCommit) {
    throw new Error('review source changed before the report; start a fresh review without source edits');
  }
  saveArtifact(file, run.id, 'review-report-v1.json', report);
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);
  if (goal.mode !== 'review' || verification.verifiedDefects.length === 0) {
    scheduleRemediationStage(run, state, file, goal, goalHash);
  }
}

function scheduleRemediationStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, goalHash: string): void {
  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  const remediation = loadArtifact<ReturnType<typeof compileRemediation>>(file, goalHash, 'remediation-plan-v1.json');
  const prerequisiteIds = state.tasks.rootCause ? [state.tasks.rootCause] : Object.values(state.tasks.verification);
  const created = createRemediationTasks(
    run,
    remediation,
    model,
    (node) => taskId(state.goalHash, 'remediation', node.id),
    prerequisiteIds,
  );
  for (let index = 0; index < remediation.nodes.length; index++) {
    const node = remediation.nodes[index]!;
    const task = created.tasks[index]!;
    task.cmd = goal.phases.remediation.command;
    state.tasks.remediation[node.id] = task.id;
  }
  validateFactoryGraphModel(model);
  saveArtifact(file, run.id, GRAPH_FILE, model);
  saveRun(run, file);
}

function prepareRemediationVerificationStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, goalHash: string, rootDir: string): void {
  const sourceCommit = repositoryCommit(rootDir, run, file);
  const verification = loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, goalHash, 'verification-v1.json');
  if (verification.verifiedDefects.length > 0) {
    const initial = loadArtifact<BaselinePromotion>(file, goalHash, 'baseline-initial-v1.json');
    if (sourceCommit === initial.commit) throw new Error('verified defects require a committed source change before rechecking');
  }
  const hypotheses = loadArtifact<HypothesisSet>(file, goalHash, 'hypotheses-v1.json');
  const observations = loadArtifact<ReturnType<typeof analyzeObservations>>(file, goalHash, 'observations-v1.json');
  const index = buildGoalCodeGraph(goal, rootDir);
  const packets: Record<string, VerificationPacket> = {};
  const sourceEvidenceIds: Record<string, string[]> = {};
  for (const defect of verification.verifiedDefects) {
    const hypothesis = hypotheses.hypotheses.find((item) =>
      `defect:v1:defect.${sha256(item.id)}` === defect.id && item.status === 'verified');
    if (!hypothesis) throw new Error(`verified defect ${defect.id} has no hypothesis to recheck`);
    const linked = observations.observations.filter((item) => hypothesis.observations.includes(item.id as DefectHypothesis['observations'][number]));
    const linkedPaths = new Set(linked.flatMap((item) => item.files.map(normalizeRepoPath)));
    const contextOptions = {
      index, rootDir, request: `After remediation, try to reproduce: ${hypothesis.claim}`,
      previousFindings: linked.map((item) => ({ id: item.id, title: item.title, content: JSON.stringify(item), sourcePath: item.files[0] })),
      maxEvidence: 120, maxChars: 100_000,
    };
    const initialContext = compileContext(contextOptions);
    const context = expandContext(contextOptions, initialContext, {
      entityIds: [...linkedPaths].map((path) => `code:v1:file/${path}` as const),
    });
    const preverification = preverifyHypothesis(hypothesis, { rootDir, observations: linked, codeGraph: index, graphIsComplete: true });
    const packet = createVerificationPacket(hypothesis, context, preverification);
    const currentHashes = new Map(index.graph.entities.filter((entity) => entity.kind === 'file' && entity.sourcePath && entity.sourceHash)
      .map((entity) => [entity.sourcePath!, entity.sourceHash!]));
    const currentCitations = packet.evidence.filter((item) => item.category === 'implementation' &&
      linkedPaths.has(item.source) && item.sha256 === currentHashes.get(item.source)).map((item) => item.id);
    if (currentCitations.length === 0) throw new Error(`post-remediation packet for ${defect.id} lacks current source evidence`);
    packets[defect.id] = packet;
    sourceEvidenceIds[defect.id] = currentCitations;
    const task = ensureTask(run, taskId(goalHash, 'remediation-verification', defect.id), {
      title: `Recheck repaired defect: ${defect.title}`,
      spec: `Check whether the original defect remains after remediation. A resolved defect needs a rejected verdict, refuted reachability, and citations to current evidence.\n${renderVerificationPrompt(packet)}`,
      deps: Object.values(state.tasks.remediation),
      cmd: goal.phases.verification.command,
    });
    state.tasks.remediationVerification[defect.id] = task.id;
  }
  saveArtifact(file, run.id, 'remediation-verification-packets-v1.json', packets);
  saveArtifact(file, run.id, 'remediation-verification-source-v1.json', { sourceCommit, sourceEvidenceIds });
  saveRun(run, file);
}

function processRemediationVerificationStage(run: Run, state: FactoryControllerState, file: string, goalHash: string): void {
  const verification = loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, goalHash, 'verification-v1.json');
  const packets = loadArtifact<Record<string, VerificationPacket>>(file, goalHash, 'remediation-verification-packets-v1.json');
  const source = loadArtifact<{ sourceEvidenceIds: Record<string, string[]> }>(file, goalHash, 'remediation-verification-source-v1.json');
  const results: VerificationResult[] = [];
  for (const defect of verification.verifiedDefects) {
    const task = requiredTask(run, state.tasks.remediationVerification[defect.id], `post-remediation verification for ${defect.id}`);
    const assessment = parseJsonOutput(taskOutput(file, task), `post-remediation verification for ${defect.id}`);
    const result = adjudicateVerification(packets[defect.id]!, assessment);
    results.push(result);
    const currentIds = new Set(source.sourceEvidenceIds[defect.id] ?? []);
    if (result.verdict !== 'rejected' || result.reachability !== 'refuted' || result.confidence < 0.8 ||
      !result.evidence_against.some((citation) => currentIds.has(citation.evidenceId))) {
      throw new Error(`verified defect ${defect.id} remains unresolved or lacks conclusive post-remediation evidence`);
    }
  }
  saveArtifact(file, run.id, 'remediation-verification-v1.json', { schemaVersion: 1, results });
}

function prepareRecertificationStage(
  run: Run,
  state: FactoryControllerState,
  file: string,
  goal: StructuredFactoryGoal,
  goalHash: string,
  rootDir: string,
): void {
  const baselinePromotion = loadArtifact<BaselinePromotion>(file, goalHash, 'baseline-initial-v1.json');
  if (baselinePromotion.status !== 'certified') throw new Error('recertification requires the initial certified baseline');
  const baseline = createCertification(baselinePromotion.certification);
  const claims = loadArtifact<CertificationClaim[]>(file, goalHash, 'certification-claims-v1.json');
  const previousGraph = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  const currentCode = buildGoalCodeGraph(goal, rootDir);
  attachCodeGraph(previousGraph, currentCode, goal, goalHash);
  addCodeEntity(currentCode, previousGraph, REGRESSION_TEST_ID, 'test', 'Factory regression suite');
  saveArtifact(file, run.id, CODE_GRAPH_FILE, currentCode);
  saveArtifact(file, run.id, GRAPH_FILE, previousGraph);

  const regressionDependencies = Object.values(state.tasks.remediation);
  const qualityDependencies = [...Object.values(state.tasks.checks), ...(state.tasks.review ? [state.tasks.review] : [])];
  const regression = ensureTask(run, taskId(goalHash, 'regression', 'final'), {
    title: `Factory regression checks: ${goal.goal.title}`,
    spec: renderRegressionSpec(goal, state),
    deps: regressionDependencies.length ? regressionDependencies : qualityDependencies,
    cmd: goal.phases.regression.command,
  });
  state.tasks.regression = regression.id;
  ensureExecutionEntity(previousGraph, regression, 'verification_task');

  // The regression suite is always a changed certification input, even when a
  // remediation command produces no source diff. This forces fresh evidence
  // into every claim during recertification.
  const impact = analyzeSemanticImpact({
    graph: currentCode,
    change: { change: 'final factory regression suite', changed: [REGRESSION_TEST_ID] },
  });
  const reviewUnits = generateReviewUnits(currentCode).map((unit) => {
    const entity = currentCode.graph.entities.find((item) => item.id === unit.nucleus);
    return {
      ...unit,
      routing: {
        unit: unit.nucleus,
        title: entity?.title ?? unit.nucleus,
        spec: `Re-certify ${entity?.title ?? unit.nucleus} against the structured factory requirements.`,
        changedFiles: entity?.sourcePath ? [entity.sourcePath] : [],
        changedSymbols: [unit.nucleus],
        diffLines: null,
        workExitCode: 0,
        verifiedDefects: loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, goalHash, 'verification-v1.json').verifiedDefects.map((item) => item.id),
      },
    };
  });
  const reviewers: Reviewer[] = [{
    name: 'factory-recertification',
    cmd: goal.phases.recertification.reviewCmd,
    verdict: 'marker',
    when: 'always',
    why: 'final scoped re-certification of requirements touched by the regression baseline',
  }];
  const plan = createRecertificationPlan({ baseline, claims, impact, reviewUnits, reviewers });
  saveArtifact(file, run.id, 'impact-v1.json', impact);
  saveArtifact(file, run.id, 'recertification-plan-v1.json', plan);

  for (const item of plan.reviewPlans) {
    const selected = item.plan.reviewers.filter((route) => route.selected && route.stage !== 'deterministic');
    const routedReviewers = reviewers.filter((reviewer) => selected.some((route) => route.name === reviewer.name));
    if (routedReviewers.length === 0) continue;
    const task = ensureTask(run, taskId(goalHash, 'recertification-review', item.unit), {
      title: `Re-certify ${item.unit}`,
      spec: [
        `Inputs: certification claims ${item.claims.join(', ')}.`,
        `Review unit: ${item.unit}.`,
        `Review plan: ${JSON.stringify(item.plan)}.`,
        `Verified findings: ${JSON.stringify(loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, goalHash, 'verification-v1.json').verifiedDefects)}.`,
        'Acceptance: inspect the current implementation and regression evidence. End with VERDICT: PASS or VERDICT: FAIL: reason.',
      ].join('\n'),
      deps: [regression.id],
      cmd: NOOP_CMD,
      reviewers: routedReviewers,
    });
    state.tasks.recertification[item.unit] = task.id;
    ensureExecutionEntity(previousGraph, task, 'review_task');
    for (const remediationId of Object.values(state.tasks.remediation)) addExecutionEdge(previousGraph, 'reviews', task.id, remediationId);
    for (const implementationId of Object.values(state.tasks.implementation)) addExecutionEdge(previousGraph, 'reviews', task.id, implementationId);
  }
  validateFactoryGraphModel(previousGraph);
  saveArtifact(file, run.id, GRAPH_FILE, previousGraph);
  saveRun(run, file);
}

function processRecertificationStage(
  run: Run,
  state: FactoryControllerState,
  file: string,
  goal: StructuredFactoryGoal,
  goalHash: string,
  rootDir: string,
): void {
  const verification = loadArtifact<{ verifiedDefects: VerifiedDefect[]; results: VerificationResult[] }>(file, goalHash, 'verification-v1.json');
  const verifiedDefects = verification.verifiedDefects;
  if (verification.results.some((item) => item.verdict === 'inconclusive')) {
    throw new Error('final certification requires every original defect hypothesis to be resolved or rejected');
  }
  const repairSource = loadArtifact<{ sourceCommit: string }>(file, goalHash, 'remediation-verification-source-v1.json');
  if (repositoryCommit(rootDir, run, file) !== repairSource.sourceCommit) {
    throw new Error('source changed after defect rechecks; post-remediation evidence is stale');
  }
  const repairChecks = loadArtifact<{ results: VerificationResult[] }>(file, goalHash, 'remediation-verification-v1.json');
  if (repairChecks.results.length !== verifiedDefects.length || verifiedDefects.some((defect) =>
    repairChecks.results.filter((item) => item.hypothesis_id === defect.verification.hypothesis_id &&
      item.verdict === 'rejected' && item.reachability === 'refuted' && item.confidence >= 0.8).length !== 1)) {
    throw new Error('final certification requires conclusive post-remediation checks for every verified defect');
  }
  const baselinePromotion = loadArtifact<BaselinePromotion>(file, goalHash, 'baseline-initial-v1.json');
  const baseline = createCertification(baselinePromotion.certification);
  const plan = loadArtifact<RecertificationPlan>(file, goalHash, 'recertification-plan-v1.json');
  const claims = loadArtifact<CertificationClaim[]>(file, goalHash, 'certification-claims-v1.json');
  const index = loadArtifact<CodeGraphIndex>(file, goalHash, CODE_GRAPH_FILE);
  const model = loadArtifact<FactoryGraphModel>(file, goalHash, GRAPH_FILE);
  const regression = requiredTask(run, state.tasks.regression, 'final regression check');
  const regressionEvidence = evidenceForTask(file, run, regression, 'command');
  const reviewTaskForClaim = new Map<string, Task>();
  for (const review of plan.reviewPlans) {
    const taskIdValue = state.tasks.recertification[review.unit];
    if (!taskIdValue) throw new Error(`recertification reviewer task was not compiled for ${review.unit}`);
    const task = requiredTask(run, taskIdValue, `recertification review for ${review.unit}`);
    const verdicts = Object.values(task.reviewerVerdicts);
    if (!verdicts.length || verdicts.some((item) => item.verdict !== 'pass')) {
      throw new Error(`recertification review did not pass for ${review.unit}`);
    }
    for (const claimId of review.claims) if (!reviewTaskForClaim.has(claimId)) reviewTaskForClaim.set(claimId, task);
  }
  const reviewEvidenceFor = (claimId: string) => {
    const task = reviewTaskForClaim.get(claimId);
    if (!task) throw new Error(`recertification lacks a passing review for claim ${claimId}`);
    const evidence = evidenceForTask(file, run, task, 'review');
    return { id: `recert-${safeKey(claimId)}`, reviewer: 'factory-recertification', verdict: 'pass' as const, evidence: [evidence] };
  };
  const results = plan.invalidation.invalidatedClaimIds.map((claimId) => ({
    claimId,
    deterministicChecks: [{ id: `regression-${safeKey(claimId)}`, status: 'pass' as const, evidence: [regressionEvidence] }],
    reviewEvidence: [reviewEvidenceFor(claimId)],
  }));
  const currentCommit = repositoryCommit(rootDir, run, file);
  const testStateHash = sha256(canonicalJson({ regressionTask: regression.id, evidence: regressionEvidence, output: taskOutput(file, regression) }));
  const recertified = completeRecertification({
    baseline,
    claims,
    plan,
    current: {
      commit: currentCommit,
      specificationGraphHash: sha256(canonicalJson(model.graphs.requirement)),
      architectureGraphHash: sha256(canonicalJson(index.graph)),
      testStateHash,
    },
    results,
    criticalFlowCoverage: goal.coverage.criticalFlow,
    weightedRiskCoverage: goal.coverage.weightedRisk,
    residualFindings: [],
  });
  saveCertification(file, recertified.certification);
  const finalPromotion = createBaseline(certificationInput(recertified.certification), goal.certificationPolicy);
  saveBaseline(file, finalPromotion);
  saveArtifact(file, run.id, 'certification-v1.json', recertified.certification);
  saveArtifact(file, run.id, 'baseline-final-v1.json', finalPromotion);
  saveArtifact(file, run.id, 'certification-claims-final-v1.json', recertified.claims);
  if (recertified.certification.status !== 'certified' || finalPromotion.status !== 'certified') {
    throw new Error(`final recertification did not certify the run: ${finalPromotion.reasons.join('; ')}`);
  }
}

function processConvergenceStage(run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, options: FactoryControllerOptions): void {
  const certification = loadArtifact<Certification>(file, state.goalHash, 'certification-v1.json');
  const policy = options.convergencePolicy ?? goal.convergencePolicy ?? defaultReviewConvergencePolicy(goal, certification);
  const assessment = options.convergenceAssessment ?? measuredReviewAssessment(run, state, file, goal, policy, certification);
  const reviewTaskIds = new Set([
    ...(state.tasks.review ? [state.tasks.review] : []),
    ...Object.values(state.tasks.verification),
    ...Object.values(state.tasks.remediationVerification),
    ...Object.values(state.tasks.recertification),
  ]);
  const verifiedDefects = loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, state.goalHash, 'verification-v1.json').verifiedDefects;
  const reviewUnits = assessment.reviewUnits.map((unit) => {
    if (!reviewTaskIds.has(unit.id)) throw new Error(`convergence review unit ${unit.id} is not a factory review task`);
    const task = requiredTask(run, unit.id, `convergence review unit ${unit.id}`);
    const actual = evidenceForTask(file, run, task, 'review');
    if (!unit.evidence.some((item) => item.uri === actual.uri && item.sha256 === actual.sha256)) {
      throw new Error(`convergence review unit ${unit.id} lacks its recorded task evidence`);
    }
    if (!task.finishedAt) throw new Error(`convergence review unit ${unit.id} has no recorded completion time`);
    const evidence = [toFactoryEvidence(actual, 'review')];
    const newFindings = verifiedDefects.filter((defect) =>
      state.tasks.verification[defect.verification.hypothesis_id] === unit.id).map((defect) => ({
        id: defect.id, severity: defect.severity, verified: true, novel: true, evidence,
      }));
    return {
      ...unit,
      completedAt: task.finishedAt,
      status: 'completed' as const,
      meaningful: Boolean(taskOutput(file, task).trim()),
      requestCount: task.attempts,
      evidence,
      newFindings,
    };
  });
  const decision = evaluateAndSaveConvergence(file, {
    ...assessment,
    reviewUnits,
    runId: run.id,
    certification,
    currentCertificationState: {
      commit: repositoryCommit(factoryWorkingRoot(run, file, options.cwd ?? dirname(file)), run, file),
      specificationGraphHash: certification.specificationGraphHash,
      architectureGraphHash: certification.architectureGraphHash,
      testStateHash: certification.testStateHash,
    },
  }, policy);
  saveArtifact(file, run.id, 'convergence-decision-v1.json', decision);
  const coverage = loadArtifact<ReturnType<typeof calculateRiskCoverage>>(file, state.goalHash, 'risk-coverage-v1.json', true);
  saveArtifact(file, run.id, 'telemetry-v1.json', summarizeFactoryTelemetry(run, {
    requests: reviewUnits.reduce((sum, unit) => sum + unit.requestCount, 0),
    findings: verifiedDefects.map((defect) => ({ id: defect.id, verified: true,
      remediated: assessment.findings.some((finding) => finding.id === defect.id && finding.status === 'resolved') })),
    riskCoverage: coverage ? [{
      totalRisk: coverage.riskCoverage.weightedRisk.totalRisk,
      inspectedRisk: coverage.riskCoverage.weightedRisk.inspectedRisk,
    }] : [],
  }));
  if (decision.status !== 'stop') {
    throw new Error(`factory has not converged (${decision.status}): ${decision.reasons.join('; ')}`);
  }
}

function defaultReviewConvergencePolicy(goal: StructuredFactoryGoal, certification: Certification): ConvergencePolicy {
  // Fail loudly with the remedy instead of letting `required-critical-flows`
  // fail every evaluation: a requirement with no covering check can never be
  // certified, so the run would pause on an unactionable reason forever.
  const covers = (requirementId: string): boolean => certification.deterministicChecks.some((check) =>
    check.status === 'pass' && (check.id.includes(safeKey(requirementId)) || (check.requirementIds ?? []).includes(requirementId)));
  const uncovered = goal.requirements.map((requirement) => requirement.id).filter((id) => !covers(id));
  if (uncovered.length) {
    throw new Error(
      `convergence cannot be satisfied: no passing deterministic check covers requirement(s) ${uncovered.join(', ')}. ` +
      'Give a check in goal.checks a matching `requirementIds` entry, or name a check id that contains the requirement key.',
    );
  }
  return {
    minimumMeaningfulReviewUnits: 1,
    maximumWeightedResidualRisk: 0,
    minimumReleaseConfidence: 1,
    maximumNovelVerifiedDefectsPer1000Requests: 0,
    minimumRequestsForYield: 1,
    minimumWeightedRiskCoverage: goal.coverage.weightedRisk,
    minimumCriticalFlowCoverage: goal.coverage.criticalFlow,
    requiredCriticalFlowIds: goal.requirements.map((requirement) => requirement.id),
    requiredDeterministicCheckIds: certification.deterministicChecks.map((check) => check.id),
    minimumRemainingBudget: { requests: 1 },
  };
}

function measuredReviewAssessment(
  run: Run, state: FactoryControllerState, file: string, goal: StructuredFactoryGoal, policy: ConvergencePolicy, certification: Certification,
): Omit<ConvergenceAssessment, 'runId' | 'certification' | 'currentCertificationState'> {
  const reviewTaskIds = [
    ...(state.tasks.review ? [state.tasks.review] : []),
    ...Object.values(state.tasks.verification),
    ...Object.values(state.tasks.remediationVerification),
    ...Object.values(state.tasks.recertification),
  ];
  const reviewTasks = reviewTaskIds.map((id) => requiredTask(run, id, `convergence review unit ${id}`));
  const regression = requiredTask(run, state.tasks.regression, 'regression check');
  const regressionEvidence = toFactoryEvidence(evidenceForTask(file, run, regression, 'command'), 'command');
  const coverageArtifact = loadArtifact<{
    requestedFiles: string[]; reviewedFiles: string[]; sourceFiles: Array<{ path: string; sha256: string }>;
  }>(file, state.goalHash, 'review-coverage-v1.json');
  const index = loadArtifact<CodeGraphIndex>(file, state.goalHash, CODE_GRAPH_FILE);
  const currentFiles = new Map(index.files.map((entry) => [entry.path, entry.sha256]));
  const recertification = loadArtifact<RecertificationPlan>(file, state.goalHash, 'recertification-plan-v1.json');
  const recertifiedFiles = new Set(recertification.reviewPlans.filter((plan) => {
    const id = state.tasks.recertification[plan.unit];
    if (!id) return false;
    const task = requiredTask(run, id, `recertification review for ${plan.unit}`);
    const verdicts = Object.values(task.reviewerVerdicts);
    return verdicts.length > 0 && verdicts.every((verdict) => verdict.verdict === 'pass');
  }).map((plan) => index.graph.entities.find((entity) => entity.id === plan.unit)?.sourcePath)
    .filter((path): path is string => Boolean(path)));
  const reviewed = new Set(coverageArtifact.requestedFiles.filter((path) =>
    coverageArtifact.reviewedFiles.includes(path) &&
    (coverageArtifact.sourceFiles.some((entry) => entry.path === path && currentFiles.get(path) === entry.sha256) ||
      recertifiedFiles.has(path))));
  const scores = new Map(rankReviewableUnits(index, {
    units: coverageArtifact.requestedFiles.map((path) => `code:v1:file/${path}` as const),
  }).map((score) => [score.unit, score.risk_score]));
  const units = coverageArtifact.requestedFiles.map((path) => ({
    id: path, kind: 'code' as const,
    // risk_score is a product of three 0..1 factors (risk.ts): scale it to the
    // 0..100 weight space this coverage math expects, floored at 1 so an
    // unmeasured file still counts once. Leaving the raw 0..1 value here made
    // every weight collapse to 1 and "risk-weighted" coverage unweighted.
    riskWeight: Math.max(1, Math.round((scores.get(`code:v1:file/${path}`) ?? 0) * 100)),
    reviewed: reviewed.has(path),
  }));
  const coverage = calculateRiskCoverage(units, { files: { total: coverageArtifact.requestedFiles, reviewed: [...reviewed] } });
  saveArtifact(file, run.id, 'risk-coverage-v1.json', coverage);
  if ((coverage.riskCoverage.weightedRisk.percent ?? 0) < policy.minimumWeightedRiskCoverage) {
    throw new Error(`measured reviewed-file risk coverage ${(coverage.riskCoverage.weightedRisk.percent ?? 0).toFixed(3)} is below policy ${policy.minimumWeightedRiskCoverage}`);
  }
  const total = Math.max(1, units.reduce((sum, unit) => sum + unit.riskWeight, 0));
  const frontier = buildConfidenceFrontier(coverageArtifact.requestedFiles.map((path) => ({
    id: `review-file:${path}`, claim: `Source file ${path} was inspected`,
    status: reviewed.has(path) ? 'resolved' as const : 'unresolved' as const,
    releaseImpact: (units.find((unit) => unit.id === path)?.riskWeight ?? 0) / total,
    confidence: reviewed.has(path) ? 1 : 0,
  })), [], [{
    actionId: state.tasks.review!, unit: 'review-scope', reviewType: 'source-inspection',
    effort: Math.max(1, requiredTask(run, state.tasks.review, 'implementation review').attempts),
    observedRiskReduction: units.filter((unit) => unit.reviewed).reduce((sum, unit) => sum + unit.riskWeight, 0) / total,
  }], 1);
  let budget = createReviewBudget();
  const reviewUnits = reviewTasks.map((task) => {
    if (!task.finishedAt) throw new Error(`convergence review unit ${task.id} has no recorded completion time`);
    const evidence = toFactoryEvidence(evidenceForTask(file, run, task, 'review'), 'review');
    budget = accountReviewUsage(budget, { id: task.id, covers: [] }, { requests: task.attempts });
    return {
      id: task.id, completedAt: task.finishedAt, status: 'completed' as const,
      meaningful: Boolean(taskOutput(file, task).trim()), requestCount: task.attempts,
      evidence: [evidence], newFindings: [],
    };
  });
  const verifiedDefects = loadArtifact<{ verifiedDefects: VerifiedDefect[] }>(file, state.goalHash, 'verification-v1.json').verifiedDefects;
  const rechecks = loadArtifact<{ results: VerificationResult[] }>(file, state.goalHash, 'remediation-verification-v1.json');
  const findings = verifiedDefects.map((defect) => ({
    id: defect.id, severity: defect.severity,
    status: rechecks.results.some((result) => result.hypothesis_id === defect.verification.hypothesis_id &&
      result.verdict === 'rejected' && result.reachability === 'refuted' && result.confidence >= 0.8)
      ? 'resolved' as const : 'open' as const,
    verified: true, evidence: [regressionEvidence],
  }));
  return {
    confidenceFrontier: {
      schemaVersion: 1, initialResidualRisk: frontier.initialResidualRisk,
      residualRisk: frontier.residualRisk, unresolvedClaims: frontier.unresolvedClaims,
      effortCurve: frontier.effortCurve, evidence: [regressionEvidence],
    },
    budget: { state: budget, evidence: [regressionEvidence] },
    criticalFlows: policy.requiredCriticalFlowIds.map((flowId) => ({
      flowId, certified: certification.status === 'certified' &&
        goal.requirements.some((requirement) => requirement.id === flowId) &&
        certification.deterministicChecks.some((check) => check.status === 'pass' &&
          (check.id.includes(safeKey(flowId)) || (check.requirementIds ?? []).includes(flowId))),
      evidence: [regressionEvidence],
    })),
    findings,
    reviewUnits,
  };
}

function compileImplementationTasks(
  run: Run,
  goal: StructuredFactoryGoal,
  state: FactoryControllerState,
  graph: FactoryGraphModel,
  goalHash: string,
): void {
  if (goal.planning) {
    const compiled = compilePlan(goal.planning);
    for (const input of Object.values(compiled.tasks)) {
      const task = ensureTask(run, input.id, { title: input.title, spec: input.spec, deps: input.deps, cmd: input.cmd,
        reviewCmd: input.reviewCmd, reviewRounds: run.tasks[input.id]?.reviewRounds ?? input.reviewRounds,
        maxAttempts: input.maxAttempts });
      state.tasks.implementation[task.id] = task.id;
      ensureExecutionEntity(graph, task, 'implementation_task');
    }
    for (const requirement of goal.planning.requirements) requirement.acceptance.forEach((id, index) => {
      const criterion = goal.planning!.criteria.find(c => c.id === id)!;
      const from = requirementId(`acceptance/${goal.goal.id}/${requirement.id}/${index + 1}`), to = executionEntityId(criterion.owner);
      if (!graph.links.some(l => l.type === 'verified_by' && l.from === from && l.to === to)) graph.links.push({ type: 'verified_by', from, to });
    });
    if (!run.planning) {
      attachPlanning(run, goal.planning);
      run.planning!.review = goal.planningReview;
    }
    return;
  }
  for (const input of orderedImplementation(goal.implementation)) {
    const deps = (input.deps ?? []).map((id) => {
      const dependency = state.tasks.implementation[id];
      if (!dependency) throw new Error(`implementation task ${input.id} has an unknown or forward dependency ${id}`);
      return dependency;
    });
    const requirements = input.requirementIds.map((id) => goal.requirements.find((requirement) => requirement.id === id)!);
    const spec = [
      `Goal: ${goal.goal.title}`,
      `Description: ${goal.goal.description}`,
      'Requirements:',
      ...requirements.flatMap((requirement) => [
        `- ${requirement.id}: ${requirement.title}`,
        `  ${requirement.description}`,
        ...requirement.acceptanceCriteria.map((criterion) => `  Acceptance: ${criterion}`),
      ]),
      `Expected code units: ${input.codeUnits.join(', ')}`,
      `Inputs: ${input.spec.trim()}`,
      `Outputs: implement ${input.title} and update the listed tests when needed.`,
      `Acceptance: ${requirements.flatMap((requirement) => requirement.acceptanceCriteria).join('; ')}`,
    ].join('\n');
    const task = ensureTask(run, taskId(goalHash, 'implementation', input.id), {
      title: input.title,
      spec,
      deps,
      cmd: input.cmd,
      reviewCmd: input.reviewCmd ?? null,
      reviewRounds: input.reviewCmd ? 1 : 0,
      maxAttempts: input.maxAttempts,
    });
    state.tasks.implementation[input.id] = task.id;
    ensureExecutionEntity(graph, task, 'implementation_task');
    for (const dependency of deps) addExecutionEdge(graph, 'depends_on', task.id, dependency);
  }
}

function createRequirementGraph(goal: StructuredFactoryGoal): FactoryGraphModel {
  const model = createFactoryGraphModel();
  const goalId = requirementId(`goal/${goal.goal.id}`);
  const specId = requirementId(`spec/${goal.goal.id}`);
  model.graphs.requirement.entities.push(
    { id: goalId, kind: 'goal', title: goal.goal.title, description: goal.goal.description },
    { id: specId, kind: 'spec', title: `Structured goal: ${goal.goal.title}`, description: goal.goal.description },
  );
  model.graphs.requirement.edges.push({ type: 'parent_of', from: goalId, to: specId });
  for (const requirement of goal.requirements) {
    const id = requirementId(`requirement/${goal.goal.id}/${requirement.id}`);
    model.graphs.requirement.entities.push({ id, kind: 'requirement', title: requirement.title, description: requirement.description });
    model.graphs.requirement.edges.push({ type: 'specifies', from: specId, to: id });
    requirement.acceptanceCriteria.forEach((criterion, index) => {
      const criterionId = requirementId(`acceptance/${goal.goal.id}/${requirement.id}/${index + 1}`);
      model.graphs.requirement.entities.push({ id: criterionId, kind: 'acceptance_criterion', title: criterion });
      model.graphs.requirement.edges.push({ type: 'decomposes_to', from: id, to: criterionId });
    });
  }
  validateFactoryGraphModel(model);
  return model;
}

function buildGoalCodeGraph(goal: StructuredFactoryGoal, rootDir: string): CodeGraphIndex {
  const index = buildCodeGraph({ rootDir });
  for (const requirement of goal.requirements) {
    const id = factoryRequirementId(goal, requirement.id);
    if (!index.requirements.some((item) => item.id === id)) {
      index.requirements.push({ id, kind: 'requirement', title: requirement.title, sourcePath: 'factory://structured-goal' });
    }
  }
  const codeEntities = new Map(index.graph.entities.map((entity) => [entity.id, entity]));
  for (const task of goal.implementation) {
    for (const rawPath of task.codeUnits) {
      const path = normalizeRepoPath(rawPath);
      const fileId = `code:v1:file/${path}` as const;
      const sourceFile = codeEntities.get(fileId);
      if (!sourceFile) throw new Error(`implementation code unit is not in the code graph: ${path}`);
      const symbolId = syntheticSymbolId(goal, task.id, path);
      if (!codeEntities.has(symbolId)) {
        const symbol = { id: symbolId, kind: 'symbol' as const, title: `${path} — ${task.title}`, sourcePath: path, sourceHash: sourceFile.sourceHash };
        index.graph.entities.push(symbol);
        codeEntities.set(symbolId, symbol);
      }
      if (!index.graph.edges.some((edge) => edge.type === 'declares' && edge.from === fileId && edge.to === symbolId)) {
        index.graph.edges.push({ type: 'declares', from: fileId, to: symbolId });
      }
      for (const requirement of task.requirementIds) {
        const from = factoryRequirementId(goal, requirement);
        if (!index.links.some((link) => link.type === 'implemented_by' && link.from === from && link.to === symbolId)) {
          index.links.push({ type: 'implemented_by', from, to: symbolId });
        }
      }
    }
  }
  if (goal.mode === 'review') {
    for (const path of reviewCodePaths(goal, index)) {
      const fileId = `code:v1:file/${path}` as const;
      const sourceFile = codeEntities.get(fileId);
      if (!sourceFile) throw new Error(`review code unit is not in the code graph: ${path}`);
      const symbolId = syntheticSymbolId(goal, 'review-scope', path);
      if (!codeEntities.has(symbolId)) {
        const symbol = { id: symbolId, kind: 'symbol' as const, title: `${path} — existing code review`, sourcePath: path, sourceHash: sourceFile.sourceHash };
        index.graph.entities.push(symbol);
        codeEntities.set(symbolId, symbol);
      }
      if (!index.graph.edges.some((edge) => edge.type === 'declares' && edge.from === fileId && edge.to === symbolId)) {
        index.graph.edges.push({ type: 'declares', from: fileId, to: symbolId });
      }
      for (const requirement of goal.requirements) {
        const from = factoryRequirementId(goal, requirement.id);
        if (!index.links.some((link) => link.type === 'implemented_by' && link.from === from && link.to === symbolId)) {
          index.links.push({ type: 'implemented_by', from, to: symbolId });
        }
      }
    }
  }
  index.graph.entities.push({ id: REGRESSION_TEST_ID, kind: 'test', title: 'Factory regression suite' });
  validateCodeGraphIndex(index);
  return index;
}

function reviewCodePaths(goal: StructuredFactoryGoal, index: CodeGraphIndex): string[] {
  const available = new Set(index.graph.entities.filter((entity) => entity.kind === 'file' && entity.sourcePath)
    .map((entity) => entity.sourcePath!));
  const paths = goal.review?.codeUnits?.map(normalizeRepoPath) ?? [...available];
  const unique = [...new Set(paths)].sort();
  if (unique.length === 0) throw new Error('review-only factory found no code files; provide review.codeUnits');
  for (const path of unique) if (!available.has(path)) throw new Error(`review code unit is not in the code graph: ${path}`);
  return unique;
}

function attachCodeGraph(model: FactoryGraphModel, index: CodeGraphIndex, goal: StructuredFactoryGoal, goalHash: string): void {
  validateCodeGraphIndex(index);
  model.graphs.code.entities = index.graph.entities.map((entity) => ({ ...entity }));
  model.graphs.code.edges = index.graph.edges.map((edge) => ({ ...edge }));
  model.links = model.links.filter((link) => {
    if (link.type === 'implemented_by') return false;
    if ('from' in link && link.from.startsWith('code:v1:') && !index.graph.entities.some((entity) => entity.id === link.from)) return false;
    if ('to' in link && link.to.startsWith('code:v1:') && !index.graph.entities.some((entity) => entity.id === link.to)) return false;
    return true;
  });
  for (const link of index.links) {
    if (link.type === 'implemented_by') addCrossLink(model, { type: 'implemented_by', from: link.from as `requirement:v1:${string}`, to: link.to as `code:v1:${string}` });
  }
  for (const task of goal.implementation) {
    const executionId = executionEntityId(goal.planning ? task.id : taskId(goalHash, 'implementation', task.id));
    for (const path of task.codeUnits) {
      const symbolId = syntheticSymbolId(goal, task.id, normalizeRepoPath(path));
      addCrossLink(model, { type: 'modified_by', from: symbolId, to: executionId });
      for (const requirement of task.requirementIds) {
        // Requirement-to-code links are stored in the cross-graph implemented_by
        // relation above; task provenance continues through modified_by.
        if (!goal.requirements.some((item) => item.id === requirement)) throw new Error(`unknown requirement ${requirement}`);
      }
    }
  }
  if (!model.graphs.code.entities.some((entity) => entity.id === REGRESSION_TEST_ID)) {
    model.graphs.code.entities.push({ id: REGRESSION_TEST_ID, kind: 'test', title: 'Factory regression suite' });
  }
  validateFactoryGraphModel(model);
}

function addCodeEntity(index: CodeGraphIndex, model: FactoryGraphModel, id: `code:v1:${string}`, kind: 'test', title: string): void {
  if (!index.graph.entities.some((item) => item.id === id)) index.graph.entities.push({ id, kind, title });
  if (!model.graphs.code.entities.some((item) => item.id === id)) model.graphs.code.entities.push({ id, kind, title });
}

function createInitialClaims(goal: StructuredFactoryGoal, index: CodeGraphIndex, baseline: BaselinePromotion): CertificationClaim[] {
  const evidence: FactoryEvidenceRef[] = [
    ...baseline.certification.deterministicChecks.flatMap((check) => check.evidence.map((item) => toFactoryEvidence(item, 'command'))),
    ...baseline.certification.reviewEvidence.flatMap((review) => review.evidence.map((item) => toFactoryEvidence(item, 'review'))),
  ];
  const claims: CertificationClaim[] = goal.requirements.map((requirement) => {
    const implementation = goal.implementation.filter((task) => task.requirementIds.includes(requirement.id));
    const covers = goal.mode === 'review'
      ? reviewCodePaths(goal, index).map((path) => syntheticSymbolId(goal, 'review-scope', path))
      : implementation.flatMap((task) => task.codeUnits.map((path) => syntheticSymbolId(goal, task.id, normalizeRepoPath(path))));
    covers.push(REGRESSION_TEST_ID);
    return {
      id: `factory-claim:${safeKey(goal.goal.id)}:${safeKey(requirement.id)}`,
      covers: [...new Set(covers)],
      evidence: uniqueEvidence(evidence),
      provenance: { certificationId: baseline.id, runId: baseline.runId, commit: baseline.commit },
      status: 'valid' as const,
    };
  });
  if (claims.some((claim) => claim.covers.length === 0 || claim.evidence.length === 0)) {
    throw new Error('each requirement claim needs implementation code units and certification evidence');
  }
  // Confirm every covered identity is present in the deterministic code graph.
  const ids = new Set(index.graph.entities.map((entity) => entity.id));
  for (const claim of claims) for (const id of claim.covers) if (!ids.has(id)) throw new Error(`certification claim references unknown code entity: ${id}`);
  return claims;
}

function qualityEvidence(file: string, state: FactoryControllerState, run: Run, goal: StructuredFactoryGoal): {
  deterministicChecks: CertificationInput['deterministicChecks'];
  reviewEvidence: CertificationInput['reviewEvidence'][number];
} {
  const missing = missingPlanningAcceptance(run);
  if (missing.length) throw Error(`Missing original planning acceptance evidence: ${missing.join(', ')}`);
  const deterministicChecks = goal.checks.map((check) => {
    const task = requiredTask(run, state.tasks.checks[check.id], `quality check ${check.id}`);
    const evidence = evidenceForTask(file, run, task, 'command');
    return {
      id: check.id, status: 'pass' as const, evidence: [{ uri: evidence.uri, sha256: evidence.sha256 }],
      ...(check.requirementIds?.length ? { requirementIds: [...check.requirementIds] } : {}),
    };
  });
  const reviewTask = requiredTask(run, state.tasks.review, 'implementation review');
  const review = evidenceForTask(file, run, reviewTask, 'review');
  return {
    deterministicChecks,
    reviewEvidence: { id: 'factory-implementation-review', reviewer: 'factory-review', verdict: 'pass', evidence: [{ uri: review.uri, sha256: review.sha256 }] },
  };
}

function renderCheckSpec(goal: StructuredFactoryGoal, check: FactoryCheckInput): string {
  const requirements = (check.requirementIds ?? []).map((id) => goal.requirements.find((item) => item.id === id)).filter(Boolean);
  return [
    `Inputs: structured goal ${goal.goal.id}; requirements ${requirements.map((item) => item!.id).join(', ') || 'all requirements'}.`,
    `Output: deterministic check ${check.id}.`,
    `Acceptance: ${check.title}; the configured command exits 0.`,
  ].join('\n');
}

function renderReviewSpec(goal: StructuredFactoryGoal, file: string, index: CodeGraphIndex): string {
  let sourceRunContext = '';
  if (goal.mode === 'review' && goal.review?.sourceRunFile) {
    const sourceFile = resolve(dirname(file), goal.review.sourceRunFile);
    if (sourceFile === resolve(file)) throw new Error('review source run must differ from the new factory run file');
    const sourceRun = loadRun(sourceFile);
    sourceRunContext = [
      `Prior DAG run ${sourceRun.id}: ${sourceRun.objective}`,
      ...Object.values(sourceRun.tasks).sort((a, b) => a.seq - b.seq).map((task) =>
        `- ${task.id} [${task.status}] ${task.title}; spec: ${task.spec.slice(0, 400)}; result: ${(task.result ?? '').slice(0, 400)}; commit: ${task.commit ?? 'none'}`),
    ].join('\n').slice(0, 24_000);
  }
  return [
    goal.mode === 'review'
      ? `Review the existing application for goal ${goal.goal.id}: ${goal.goal.title}. Do not schedule new implementation work.`
      : `Review the completed implementation for goal ${goal.goal.id}: ${goal.goal.title}.`,
    `Requirements: ${JSON.stringify(goal.requirements)}.`,
    ...(goal.planning ? [`Criterion verification ownership: ${JSON.stringify(goal.planning.criteria)}. Verify every original criterion; downstream obligations remain required at their named verification stage.`] : []),
    `Code scope: ${(goal.mode === 'review' ? reviewCodePaths(goal, index) :
      [...new Set(goal.implementation.flatMap((task) => task.codeUnits.map(normalizeRepoPath)))].sort()).join(', ')}.`,
    ...(sourceRunContext ? [sourceRunContext] : []),
    'Inspect the code and tests. Return one JSON object with observations (an array of RawObservation objects) and reviewedFiles (the repository-relative code-scope files actually inspected). Use an empty observations array when there are no findings.',
    'Each observation may include id, title, description, category, files, symbols, dependencies, failureScenario, executionPaths, semanticEvidence, evidenceIds, and reviewer.',
    'Do not repair the code during this review. Emit JSON only; no markdown fences or prose.',
  ].join('\n');
}

function renderRootCauseSpec(defects: VerifiedDefect[]): string {
  return [
    'Inputs: independently verified defect records below.',
    'Assess shared root causes only when evidence supports the causal link. Return a JSON array of RootCauseAssessment objects; return [] when no shared cause is supported.',
    'Each object uses title, explanation, defect_ids, affected_components, remediation_scope, and evidence. Every shared cause must include at least two distinct defect_ids and cite each defect’s supporting verification evidence_id with a rationale.',
    JSON.stringify(defects, null, 2),
  ].join('\n');
}

function renderRegressionSpec(goal: StructuredFactoryGoal, state: FactoryControllerState): string {
  return [
    `Inputs: goal ${goal.goal.title}; remediation tasks ${Object.values(state.tasks.remediation).join(', ') || 'none'}.`,
    `Requirements: ${JSON.stringify(goal.requirements)}.`,
    'Run the final regression suite after every remediation task has landed.',
    `Acceptance: ${goal.phases.regression.command} exits 0.`,
  ].join('\n');
}

function normalizeRawObservations(value: unknown): RawObservation[] {
  const observations = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.observations) ? value.observations : null;
  if (!observations) throw new Error('review command must emit a JSON array or {"observations": [...]}');
  return observations as RawObservation[];
}

function normalizeReviewedFiles(value: unknown, requestedFiles: string[]): string[] {
  if (!isRecord(value) || !Array.isArray(value.reviewedFiles)) return [];
  const requested = new Set(requestedFiles);
  const paths = value.reviewedFiles.map((path) => {
    if (typeof path !== 'string') throw new Error('reviewedFiles must contain repository-relative paths');
    return normalizeRepoPath(path);
  });
  for (const path of paths) if (!requested.has(path)) throw new Error(`reviewed file is outside the declared code scope: ${path}`);
  return [...new Set(paths)].sort();
}

function implementationTasksForHypothesis(
  goal: StructuredFactoryGoal,
  state: FactoryControllerState,
  hypothesis: DefectHypothesis,
  observations: NormalizedObservation[],
): string[] {
  const linked = observations.filter((item) => hypothesis.observations.includes(item.id as DefectHypothesis['observations'][number]));
  const paths = new Set(linked.flatMap((item) => item.files.map(normalizeRepoPath)));
  return goal.implementation.filter((task) => task.codeUnits.some((path) => paths.has(normalizeRepoPath(path))))
    .map((task) => state.tasks.implementation[task.id]).filter((id): id is string => Boolean(id));
}

function severityFrom(observations: NormalizedObservation[]): VerifiedDefect['severity'] {
  const labels = observations.map((item) => `${item.category} ${item.title} ${item.description}`.toLowerCase()).join(' ');
  if (/\bcritical\b/.test(labels)) return 'critical';
  if (/\bhigh\b/.test(labels)) return 'high';
  if (/\blow\b/.test(labels)) return 'low';
  return 'medium';
}

function ensureTask(run: Run, id: string, input: Parameters<typeof addTask>[1]): Task {
  const prior = run.tasks[id];
  if (prior) {
    const matches = prior.title === input.title && prior.spec === input.spec &&
      JSON.stringify(prior.deps) === JSON.stringify([...new Set(input.deps ?? [])]) &&
      prior.cmd === (input.cmd ?? null) && prior.reviewCmd === (input.reviewCmd ?? null) &&
      prior.reviewRounds === (input.reviewRounds ?? 0) &&
      prior.maxAttempts === (input.maxAttempts ?? run.settings.maxAttempts) &&
      JSON.stringify(prior.reviewers) === JSON.stringify(input.reviewers ?? []);
    if (!matches) throw new Error(`persisted factory task does not match its compiler input: ${id}`);
    registerFactoryGeneratedTask(run, prior);
    return prior;
  }
  const task = addTask(run, { ...input, id });
  registerFactoryGeneratedTask(run, task);
  return task;
}

function registerFactoryGeneratedTask(run: Run, task: Task): void {
  if (run.planning && !run.planning.manifest.tasks.some(t => t.id === task.id)) {
    (run.planning.generated ??= {})[task.id] = planningDefinition(task);
  }
}

function stageTaskIds(state: FactoryControllerState): string[] {
  switch (state.stage) {
    case 'implementation': return Object.values(state.tasks.implementation);
    case 'quality': return [...Object.values(state.tasks.checks), ...(state.tasks.review ? [state.tasks.review] : [])];
    case 'verification': return Object.values(state.tasks.verification);
    case 'root_cause': return state.tasks.rootCause ? [state.tasks.rootCause] : [];
    case 'report': return [];
    case 'reported': return [];
    case 'remediation': return Object.values(state.tasks.remediation);
    case 'remediation_verification': return Object.values(state.tasks.remediationVerification);
    case 'recertification': return [...(state.tasks.regression ? [state.tasks.regression] : []), ...Object.values(state.tasks.recertification)];
    case 'convergence': return [];
    case 'complete': return [];
  }
}

function ensureExecutionEntity(model: FactoryGraphModel, task: Task, kind: 'implementation_task' | 'review_task' | 'verification_task' | 'remediation_task'): void {
  const id = executionEntityId(task.id);
  if (!model.graphs.execution.entities.some((entity) => entity.id === id)) {
    model.graphs.execution.entities.push({ id, kind, title: task.title });
  }
  for (const dep of task.deps) addExecutionEdge(model, 'depends_on', task.id, dep);
}

function addExecutionEdge(model: FactoryGraphModel, type: 'depends_on' | 'verifies' | 'reviews', fromTaskId: string, toTaskId: string): void {
  const from = executionEntityId(fromTaskId);
  const to = executionEntityId(toTaskId);
  if (!model.graphs.execution.entities.some((entity) => entity.id === from) || !model.graphs.execution.entities.some((entity) => entity.id === to)) return;
  const edge = { type, from, to } as FactoryGraphModel['graphs']['execution']['edges'][number];
  if (!model.graphs.execution.edges.some((item) => item.type === edge.type && item.from === edge.from && item.to === edge.to)) {
    model.graphs.execution.edges.push(edge);
  }
}

function addDefectEntity(model: FactoryGraphModel, id: string, kind: 'observation' | 'hypothesis' | 'defect' | 'root_cause', title: string, evidenceIds: string[]): void {
  if (!model.graphs.defect.entities.some((entity) => entity.id === id)) {
    model.graphs.defect.entities.push({ id: id as `defect:v1:${string}`, kind, title: title.trim() || id, evidenceIds: [...new Set(evidenceIds)] });
  }
}

function addDefectEdge(model: FactoryGraphModel, type: 'corroborates' | 'supports' | 'explains', from: string, to: string): void {
  const edge = { type, from: from as `defect:v1:${string}`, to: to as `defect:v1:${string}` } as FactoryGraphModel['graphs']['defect']['edges'][number];
  if (!model.graphs.defect.edges.some((item) => item.type === edge.type && item.from === edge.from && item.to === edge.to)) model.graphs.defect.edges.push(edge);
}

function addCrossLink(model: FactoryGraphModel, link: FactoryGraphModel['links'][number]): void {
  if (!model.links.some((item) => item.type === link.type && item.from === link.from && item.to === link.to)) model.links.push(link);
}

function executionEntityId(taskIdValue: string): `execution:v1:${string}` { return `execution:v1:${taskIdValue}`; }
function requirementId(key: string): `requirement:v1:${string}` { return `requirement:v1:factory/${safeKey(key)}`; }
function factoryRequirementId(goal: StructuredFactoryGoal, requirement: string): `requirement:v1:${string}` { return requirementId(`requirement/${goal.goal.id}/${requirement}`); }
function syntheticSymbolId(goal: StructuredFactoryGoal, taskIdValue: string, file: string): `code:v1:${string}` {
  return `code:v1:symbol/factory/${safeKey(goal.goal.id)}/${safeKey(taskIdValue)}/${file.split('/').map(safeKey).join('/')}`;
}
function taskId(goalHash: string, phase: string, key: string): string {
  return `task_${sha256(`${goalHash}\0${phase}\0${key}`).slice(0, 24)}`;
}

function orderedImplementation(tasks: FactoryImplementationInput[]): FactoryImplementationInput[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visited = new Set<string>();
  const result: FactoryImplementationInput[] = [];
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error(`unknown implementation dependency: ${id}`);
    for (const dependency of task.deps ?? []) visit(dependency);
    visited.add(id);
    result.push(task);
  };
  for (const task of tasks) visit(task.id);
  return result;
}

function factoryWorkingRoot(run: Run, file: string, rootDir: string): string {
  const root = resolve(rootDir);
  if (run.settings.worktree !== 'task') return root;
  return ensureIntegrationWorktree(root, run.id, undefined, snapshotExcludes(file, root)).path;
}

function taskOutput(file: string, task: Task): string {
  return readAttemptLog(file, task.id, task.attempts, 1024 * 1024) ?? task.result ?? '';
}

function evidenceForTask(file: string, run: Run, task: Task, kind: FactoryEvidenceRef['kind']): CertificationEvidence & { kind: FactoryEvidenceRef['kind'] } {
  const output = taskOutput(file, task);
  const sha = sha256(output || `${task.id}:${task.exitCode ?? 0}`);
  const evidence: FactoryEvidenceRef = {
    id: `evidence:v1:${sha}`,
    kind,
    uri: `run://${run.id}/task/${task.id}/attempt/${task.attempts}`,
    sha256: sha,
  };
  const manifestPath = join(runPaths(file).factory, MANIFEST_FILE);
  const raw = readJsonFileWithBackup<unknown>(manifestPath);
  if (raw !== null) {
    validateManifest(raw, run.id);
    if (!raw.evidence.some((item) => item.id === evidence.id && item.uri === evidence.uri)) {
      atomicWriteJson(manifestPath, { ...raw, evidence: [...raw.evidence, evidence].sort((a, b) => a.uri.localeCompare(b.uri)) });
    }
  }
  return { uri: evidence.uri, sha256: evidence.sha256, kind };
}

function toFactoryEvidence(item: CertificationEvidence & { kind?: FactoryEvidenceRef['kind'] }, fallback: FactoryEvidenceRef['kind']): FactoryEvidenceRef {
  const kind = item.kind ?? fallback;
  return { id: `evidence:v1:${item.sha256}`, kind, uri: item.uri, sha256: item.sha256 };
}

function uniqueEvidence(items: FactoryEvidenceRef[]): FactoryEvidenceRef[] {
  return [...new Map(items.map((item) => [`${item.uri}\0${item.sha256}`, item])).values()];
}

function certificationInput(certification: Certification): CertificationInput {
  const { schemaVersion: _version, id: _id, status: _status, invalidationReason: _reason, ...input } = certification;
  return input;
}

function requiredTask(run: Run, id: string | null | undefined, label: string): Task {
  if (!id || !run.tasks[id]) throw new Error(`missing factory ${label} task`);
  const task = run.tasks[id]!;
  if (task.status !== 'completed') throw new Error(`factory ${label} task is ${task.status}`);
  return task;
}

function normalizeRepoPath(value: string): string {
  const normalized = posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../') || normalized.includes(':')) {
    throw new Error(`code unit must be a repository-relative path without traversal: ${value}`);
  }
  return normalized;
}

function safeKey(value: string): string {
  const sanitized = value.trim().replace(/\\/g, '/').split('/').map((part) => {
    const safe = part.replace(/[^A-Za-z0-9._-]/g, '-');
    return safe === '.' || safe === '..' ? safe.replace(/\./g, '-') : safe;
  }).filter(Boolean).join('/');
  return sanitized || sha256(value).slice(0, 16);
}

function validateFactoryGoal(value: unknown): asserts value is StructuredFactoryGoal {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.goal) ||
    !nonempty(value.goal.id) || !nonempty(value.goal.title) || !nonempty(value.goal.description) ||
    !Array.isArray(value.requirements) || !Array.isArray(value.implementation) || !Array.isArray(value.checks) ||
    !isRecord(value.phases) || !isRecord(value.coverage)) throw new Error('invalid structured factory goal: expected schemaVersion 1, goal, requirements, implementation, checks, phases, and coverage');
  const requirements = value.requirements as FactoryRequirementInput[];
  if (value.mode === 'review' && requirements.length === 0) throw new Error('review-only factory needs at least one requirement');
  const requirementIds = new Set<string>();
  for (const requirement of requirements) {
    if (!isRecord(requirement) || !nonempty(requirement.id) || !nonempty(requirement.title) || !nonempty(requirement.description) ||
      !Array.isArray(requirement.acceptanceCriteria) || requirement.acceptanceCriteria.length === 0 || !requirement.acceptanceCriteria.every(nonempty)) {
      throw new Error('each requirement needs id, title, description, and at least one acceptance criterion');
    }
    if (requirementIds.has(requirement.id)) throw new Error(`duplicate requirement id: ${requirement.id}`);
    requirementIds.add(requirement.id);
  }
  const implementation = value.implementation as FactoryImplementationInput[];
  if (value.planning !== undefined) {
    const planning = validatePlan(value.planning);
    if (!planning.valid) throw Error(`Invalid factory plan: ${planning.findings.map(f => f.message).join('; ')}`);
  }
  if (value.mode !== undefined && value.mode !== 'build' && value.mode !== 'review') throw new Error('factory mode must be build or review');
  if (value.mode === 'review') {
    if (implementation.length !== 0) throw new Error('review-only factory must not schedule implementation tasks');
    if (value.review !== undefined && !isRecord(value.review)) throw new Error('review options must be an object');
    if (value.review?.codeUnits !== undefined && (!Array.isArray(value.review.codeUnits) ||
      value.review.codeUnits.length === 0 || !value.review.codeUnits.every(nonempty))) {
      throw new Error('review codeUnits must be a non-empty list of repository-relative paths');
    }
    for (const path of value.review?.codeUnits ?? []) normalizeRepoPath(path);
    if (value.review?.sourceRunFile !== undefined && !nonempty(value.review.sourceRunFile)) throw new Error('sourceRunFile must be a path');
  } else if (implementation.length === 0) throw new Error('structured goal needs at least one implementation task');
  const implementationIds = new Set<string>();
  for (const task of implementation) {
    if (!isRecord(task) || !nonempty(task.id) || !nonempty(task.title) || !nonempty(task.spec) || !nonempty(task.cmd) ||
      !Array.isArray(task.requirementIds) || !value.planning && task.requirementIds.length === 0 || !Array.isArray(task.codeUnits) || !value.planning && task.codeUnits.length === 0) {
      throw new Error('each implementation task needs id, title, spec, cmd, requirementIds, and codeUnits');
    }
    if (implementationIds.has(task.id)) throw new Error(`duplicate implementation task id: ${task.id}`);
    implementationIds.add(task.id);
    for (const requirementIdValue of task.requirementIds) if (!requirementIds.has(requirementIdValue)) throw new Error(`implementation task ${task.id} references unknown requirement ${requirementIdValue}`);
    for (const codeUnit of task.codeUnits) normalizeRepoPath(codeUnit);
    if (task.reviewCmd !== undefined && !nonempty(task.reviewCmd)) throw new Error(`implementation task ${task.id} has an empty reviewCmd`);
  }
  for (const task of implementation) for (const dep of task.deps ?? []) {
    if (!implementationIds.has(dep)) throw new Error(`implementation task ${task.id} references unknown dependency ${dep}`);
  }
  validateImplementationAcyclic(implementation);
  if (value.checks.length === 0) throw new Error('structured goal needs at least one deterministic quality check');
  const checkIds = new Set<string>();
  for (const check of value.checks as FactoryCheckInput[]) {
    if (!isRecord(check) || !nonempty(check.id) || !nonempty(check.title) || !nonempty(check.cmd)) throw new Error('each deterministic check needs id, title, and cmd');
    if (checkIds.has(check.id)) throw new Error(`duplicate deterministic check id: ${check.id}`);
    checkIds.add(check.id);
    for (const id of check.requirementIds ?? []) if (!requirementIds.has(id)) throw new Error(`check ${check.id} references unknown requirement ${id}`);
  }
  for (const [phase, key] of [['review', 'command'], ['verification', 'command'], ['rootCause', 'command'], ['remediation', 'command'], ['regression', 'command'], ['recertification', 'reviewCmd']] as const) {
    if (!isRecord(value.phases[phase]) || !nonempty(value.phases[phase][key])) throw new Error(`factory phase ${phase} requires a non-empty ${key}`);
  }
  for (const [name, coverage] of Object.entries(value.coverage)) {
    if (name !== 'criticalFlow' && name !== 'weightedRisk') continue;
    if (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage < 0 || coverage > 1) throw new Error(`coverage.${name} must be between 0 and 1`);
  }
  if (typeof value.coverage.criticalFlow !== 'number' || typeof value.coverage.weightedRisk !== 'number') throw new Error('coverage requires criticalFlow and weightedRisk values');
  if (value.certificationPolicy !== undefined) normalizePolicy(value.certificationPolicy);
}

function validateImplementationAcyclic(tasks: FactoryImplementationInput[]): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`implementation dependency cycle includes ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)?.deps ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

function normalizePolicy(policy?: BaselinePolicy): Required<BaselinePolicy> {
  return {
    requiredCheckIds: [...(policy?.requiredCheckIds ?? [])],
    minimumCriticalFlowCoverage: policy?.minimumCriticalFlowCoverage ?? 1,
    minimumWeightedRiskCoverage: policy?.minimumWeightedRiskCoverage ?? 0.95,
  };
}

function initializeManifest(file: string, runId: string): void {
  const paths = runPaths(file);
  const existing = readJsonFileWithBackup<unknown>(join(paths.factory, MANIFEST_FILE));
  if (existing !== null) {
    validateManifest(existing, runId);
    return;
  }
  atomicWriteJson(join(paths.factory, MANIFEST_FILE), { schemaVersion: 1, runId, artifacts: [], evidence: [] } satisfies FactorySidecarManifest);
}

function loadControllerState(file: string, runId: string): FactoryControllerState {
  const raw = readJsonFileWithBackup<unknown>(join(runPaths(file).factory, CONTROLLER_FILE));
  if (!raw || !isRecord(raw) || raw.schemaVersion !== 1 || raw.runId !== runId || typeof raw.goalHash !== 'string' ||
    !['implementation', 'quality', 'verification', 'root_cause', 'report', 'reported', 'remediation', 'remediation_verification', 'recertification', 'convergence', 'complete'].includes(String(raw.stage)) ||
    !['ready', 'running', 'waiting', 'completed'].includes(String(raw.status)) || !isRecord(raw.tasks)) {
    throw new Error('missing or invalid factory controller checkpoint; start the factory from a structured goal');
  }
  const state = raw as unknown as FactoryControllerState;
  state.tasks.remediationVerification ??= {};
  return state;
}

function validateManifest(value: unknown, runId: string): asserts value is FactorySidecarManifest {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.runId !== runId || !Array.isArray(value.artifacts) || !Array.isArray(value.evidence)) {
    throw new Error('factory manifest is invalid or belongs to a different run');
  }
  for (const item of value.artifacts) {
    if (!isRecord(item) || typeof item.path !== 'string' || item.path.includes('..') || !/^[a-f0-9]{64}$/.test(String(item.sha256))) {
      throw new Error('factory manifest contains an invalid artifact reference');
    }
  }
}

function saveArtifact(file: string, runId: string, name: string, value: unknown): void {
  if (name.includes('/') || name.includes('\\') || name.includes('..')) throw new Error(`invalid factory artifact name: ${name}`);
  const path = join(runPaths(file).factory, name);
  atomicWriteJson(path, value);
  const bytes = readFileSync(path);
  const manifestPath = join(runPaths(file).factory, MANIFEST_FILE);
  const manifest = readJsonFileWithBackup<unknown>(manifestPath);
  if (manifest === null) initializeManifest(file, runId);
  const loaded = readJsonFileWithBackup<unknown>(manifestPath)!;
  validateManifest(loaded, runId);
  const ref = { path: name, sha256: sha256(bytes) };
  const next: FactorySidecarManifest = {
    ...loaded,
    artifacts: [...loaded.artifacts.filter((item) => item.path !== name), ref].sort((a, b) => a.path.localeCompare(b.path)),
  };
  atomicWriteJson(manifestPath, next);
}

function loadArtifact<T>(file: string, goalHash: string, name: string, optional: true): T | null;
function loadArtifact<T>(file: string, goalHash: string, name: string, optional?: false): T;
function loadArtifact<T>(file: string, _goalHash: string, name: string, optional = false): T | null {
  const path = join(runPaths(file).factory, name);
  const manifest = readJsonFileWithBackup<unknown>(join(runPaths(file).factory, MANIFEST_FILE));
  if (!manifest || !isRecord(manifest) || !Array.isArray(manifest.artifacts)) {
    if (optional) return null as T;
    throw new Error('factory manifest is missing');
  }
  const ref = manifest.artifacts.find((item): item is { path: string; sha256: string } => isRecord(item) && item.path === name);
  if (!ref || !existsSync(path)) {
    if (optional) return null as T;
    throw new Error(`factory artifact is missing: ${name}`);
  }
  const bytes = readFileSync(path);
  if (sha256(bytes) !== ref.sha256) throw new Error(`factory artifact hash mismatch: ${name}`);
  return JSON.parse(bytes.toString('utf8')) as T;
}

function saveControllerState(file: string, state: FactoryControllerState): void {
  checkpoint(file, state);
}
function checkpoint(file: string, state: FactoryControllerState): void {
  state.updatedAt = new Date().toISOString();
  atomicWriteJson(join(runPaths(file).factory, CONTROLLER_FILE), state);
}

function emptyTaskGroups(): FactoryTaskGroups {
  return { implementation: {}, checks: {}, review: null, verification: {}, rootCause: null, remediation: {}, remediationVerification: {}, regression: null, recertification: {} };
}

function resultOf(run: Run, state: FactoryControllerState, file: string): FactoryControllerResult {
  return {
    state,
    runId: run.id,
    file,
    certification: loadArtifact<Certification>(file, state.goalHash, 'certification-v1.json', true),
    summary: summarizeController(run, state),
  };
}

function summarizeController(run: Run, state: FactoryControllerState): string {
  const tasks = [
    ...Object.values(state.tasks.implementation), ...Object.values(state.tasks.checks),
    ...(state.tasks.review ? [state.tasks.review] : []), ...Object.values(state.tasks.verification),
    ...(state.tasks.rootCause ? [state.tasks.rootCause] : []), ...Object.values(state.tasks.remediation), ...Object.values(state.tasks.remediationVerification),
    ...(state.tasks.regression ? [state.tasks.regression] : []), ...Object.values(state.tasks.recertification),
  ];
  const completed = tasks.filter((id) => run.tasks[id]?.status === 'completed').length;
  const failed = tasks.filter((id) => run.tasks[id]?.status === 'failed').length;
  return `factory ${state.status} at ${state.stage}; ${completed}/${tasks.length} tasks completed; ${failed} failed` +
    (state.lastError ? `; ${state.lastError}` : '');
}

function parseJsonOutput(output: string, label: string): unknown {
  const trimmed = output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [trimmed, ...(fence ? [fence[1]!.trim()] : []), ...balancedJsonCandidates(trimmed).sort((a, b) => b.length - a.length)];
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try the next framed payload */ }
  }
  throw new Error(`${label}: command output did not contain valid JSON`);
}

function balancedJsonCandidates(source: string): string[] {
  const result: string[] = [];
  for (let start = 0; start < source.length; start++) {
    if (source[start] !== '{' && source[start] !== '[') continue;
    const stack: string[] = [];
    let string = false;
    let escaped = false;
    for (let end = start; end < source.length; end++) {
      const char = source[end]!;
      if (string) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') string = false;
        continue;
      }
      if (char === '"') { string = true; continue; }
      if (char === '{' || char === '[') stack.push(char);
      else if (char === '}' || char === ']') {
        const open = stack.pop();
        if ((open === '{' && char !== '}') || (open === '[' && char !== ']')) break;
        if (stack.length === 0) {
          result.push(source.slice(start, end + 1));
          break;
        }
      }
    }
  }
  return result;
}

function repositoryCommit(rootDir: string, run: Run, file: string): string {
  const ref = run.settings.worktree === 'task' ? `dag/${run.id}` : 'HEAD';
  try {
    const commit = execFileSync('git', ['rev-parse', ref], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const paths = runPaths(file);
    const runtime = [paths.file, paths.dir, `${paths.file}.bak`, `${paths.file}.lock`]
      .map((path) => relative(rootDir, path).replace(/\\/g, '/'))
      .filter((path) => path && !path.startsWith('../') && !posix.isAbsolute(path));
    const status = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
      cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const dirty = status.split('\0').filter(Boolean).some((entry) => {
      const path = entry.slice(3).replace(/\\/g, '/');
      return !runtime.some((artifact) => path === artifact || path.startsWith(`${artifact}/`));
    });
    if (dirty) throw new Error('factory certification requires a committed, clean source tree; commit changes or use task worktrees');
    return commit;
  }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('factory certification requires a committed')) throw error;
    throw new Error(`factory certification requires a Git commit in ${rootDir}`);
  }
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
