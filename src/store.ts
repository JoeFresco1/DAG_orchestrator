// ---------------------------------------------------------------------------
// Store: persistence and editing for a single run.
//
// A run is deliberately split in two so that frequent state updates never
// rewrite the task definitions: dag.run.json holds the definition (objective,
// settings, task specs) and dag.run.d/state.json holds mutable state (statuses,
// counters, rev, eventSeq). This module owns atomic writes, the run lock, the
// append-only event log, and the task/graph operations the CLI and viewer call.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertNoCycle, isTerminal, topoSort, transitiveBlocked } from './graph.js';
import type { Reviewer } from './review-policy.js';
import type { HarnessCandidate } from './harness-chain.js';
import { budgetFor, renewExecutionDeadline } from './execution-budget.js';
import {
  DEFAULT_SETTINGS,
  DEFINITION_FIELDS,
  DYNAMIC_FIELDS,
  EVENT_LOG_ROTATE_BYTES,
  EVENT_RING_LIMIT,
  STORAGE_VERSION,
  type DagEvent,
  type DispatchRecord,
  type EventType,
  type Run,
  type RunSettings,
  type Task,
  type TaskStatus,
} from './types.js';

// ---------------------------------------------------------------------------
// Layout. One run file plus a sidecar directory:
//   dag.run.json           definition (objective, settings, task specs)
//   dag.run.d/state.json   dynamic state (statuses, counters, rev, eventSeq)
//   dag.run.d/events.jsonl append-only full history
//   dag.run.d/logs/        per-attempt stdout/stderr
//   dag.run.json.lock      held while a run is active
// ---------------------------------------------------------------------------

// Every path a run owns, all derived from the run definition file.
export interface RunPaths {
  file: string;
  dir: string;
  /** Factory-owned, versioned artifacts for this run. */
  factory: string;
  state: string;
  events: string;
  logs: string;
  lock: string;
}

/** Derive the full path layout for a run from its definition-file path. */
export function runPaths(file: string): RunPaths {
  const abs = resolve(file);
  // The sidecar directory mirrors the file name with the .json suffix dropped.
  const base = abs.endsWith('.json') ? abs.slice(0, -5) : abs;
  const dir = `${base}.d`;
  return {
    file: abs,
    dir,
    factory: join(dir, 'factory'),
    state: join(dir, 'state.json'),
    events: join(dir, 'events.jsonl'),
    logs: join(dir, 'logs'),
    lock: `${abs}.lock`,
  };
}

// ---------------------------------------------------------------------------
// Atomic write: tmp + fsync + rename, previous revision kept as .bak.
// ---------------------------------------------------------------------------

// Windows hands out transient handles on a file that a reader (antivirus,
// search indexer, backup tool) currently has open, so the final rename can fail
// with EPERM/EBUSY/EACCES even though the write itself is fine. Those are
// retried with bounded backoff: a single flaky rename must not surface as a
// lost write, and the runner persists from a timer, where an escaping error
// kills the process and every live worker with it.
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 10;

function isTransientRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code !== undefined && TRANSIENT_RENAME_CODES.has(code);
}

// Synchronous on purpose: atomicWrite is only ever called from sync code.
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= RENAME_ATTEMPTS || !isTransientRenameError(err)) throw err;
      syncSleep(Math.min(20 * 2 ** (attempt - 1), 500));
    }
  }
}

function atomicWrite(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // Unique per writer: two processes writing the same file (the registry is
  // not run-locked) must not share one temp name and interleave.
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (existsSync(path)) {
      try {
        renameSync(path, `${path}.bak`);
      } catch {
        // best effort; the rename below still overwrites
      }
    }
    renameWithRetry(tmp, path);
  } catch (err) {
    // A write that never landed must not leave its temp file behind.
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the stray temp file is cosmetic; the original error is what matters
    }
    throw err;
  }
}

// A torn or truncated primary file falls back to the .bak the last atomic
// write left behind, so a crash mid-rename cannot lose both copies.
function readJsonWithBackup<T>(path: string): T | null {
  for (const candidate of [path, `${path}.bak`]) {
    if (!existsSync(candidate)) continue;
    try {
      return JSON.parse(readFileSync(candidate, 'utf8')) as T;
    } catch {
      // try the backup
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Event log
// ---------------------------------------------------------------------------

const pathByRun = new WeakMap<Run, RunPaths>();
const appendedSeqByRun = new WeakMap<Run, number>();
const eventLogSizes = new Map<string, number>();

// Global state files (registry, servers, schedule) get the same crash-safe
// write as run files: concurrent `dag` processes can't leave them corrupt.
export function atomicWriteJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

// In-process re-entrancy: the pid check below treats "held by this pid" as a
// successful acquire, which is right for nested holders (the server's run
// start plus a viewer mutation) but wrong if each release deletes the file —
// the last finisher would unlock a run that is still active. Depth counting
// keeps ownership shared and only removes the lock once every holder in this
// process has released it.
const lockDepth = new Map<string, number>();
/** Record one in-process holder. */
function recordHold(path: string): void {
  lockDepth.set(path, (lockDepth.get(path) ?? 0) + 1);
}
/** Drop one holder; returns true only for the last in-process holder. */
function releaseHold(path: string): boolean {
  const depth = lockDepth.get(path) ?? 0;
  if (depth > 1) {
    lockDepth.set(path, depth - 1);
    return false;
  }
  lockDepth.delete(path);
  return true;
}

// The registry and the schedule are global files touched by every CLI
// invocation: unsynchronized read-modify-write loses updates even though each
// write is atomic. Same primitive as the run lock, on an arbitrary path.
export function acquirePathLock(lockPath: string, note: string, force = false): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const mine: LockInfo = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    note,
  };
  const read = (): LockInfo | null => {
    try {
      return JSON.parse(readFileSync(lockPath, 'utf8')) as LockInfo;
    } catch {
      return null;
    }
  };
  let held = false;
  let emptySince: number | null = null;
  for (let attempt = 0; attempt < 60 && !held; attempt += 1) {
    try {
      writeFileSync(lockPath, `${JSON.stringify(mine, null, 2)}\n`, { flag: 'wx' });
      held = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const cur = read();
    if (!cur) {
      if (emptySince === null) emptySince = Date.now();
      if (Date.now() - emptySince < 1000) {
        syncSleep(25);
        continue;
      }
      rmSync(lockPath, { force: true });
      continue;
    }
    emptySince = null;
    if (cur.pid === process.pid) {
      writeFileSync(lockPath, `${JSON.stringify(mine, null, 2)}\n`);
      held = true;
      break;
    }
    const stale = cur.host === hostname() && !isProcessAlive(cur.pid);
    if (!stale && !force) {
      throw new Error(
        `${lockPath} is locked by pid ${cur.pid} (${cur.note}); pass --force or retry`,
      );
    }
    rmSync(lockPath, { force: true });
  }
  if (!held) throw new Error(`could not acquire ${lockPath} (contended)`);
  recordHold(lockPath);
  return () => {
    // Only the last in-process holder removes the file; an outer holder is
    // still using it (see lockDepth).
    if (!releaseHold(lockPath)) return;
    const cur = read();
    if (cur?.pid === process.pid) rmSync(lockPath, { force: true });
  };
}

// Read a JSON file the same way run files are read: primary, then backup.
export function readJsonFileWithBackup<T>(path: string): T | null {
  return readJsonWithBackup<T>(path);
}

function appendEventLine(paths: RunPaths, ev: DagEvent): void {
  mkdirSync(paths.dir, { recursive: true });
  let size = eventLogSizes.get(paths.events);
  if (size === undefined) {
    size = existsSync(paths.events) ? statSync(paths.events).size : 0;
  }
  if (size > EVENT_LOG_ROTATE_BYTES) {
    try {
      renameSync(paths.events, `${paths.events}.1`);
    } catch {
      // rotation is best effort
    }
    size = 0;
  }
  const line = `${JSON.stringify(ev)}\n`;
  appendFileSync(paths.events, line, 'utf8');
  eventLogSizes.set(paths.events, size + Buffer.byteLength(line));
}

/**
 * Append an event to both the in-memory ring and the on-disk jsonl log.
 * Logging is best-effort: a write failure must never break a run.
 */
export function logEvent(
  run: Run,
  type: EventType,
  taskId: string | null,
  message: string,
): DagEvent {
  const ev: DagEvent = {
    seq: ++run.eventSeq,
    ts: new Date().toISOString(),
    type,
    taskId,
    message,
  };
  run.events.push(ev);
  if (run.events.length > EVENT_RING_LIMIT) {
    run.events.splice(0, run.events.length - EVENT_RING_LIMIT);
  }
  const paths = pathByRun.get(run);
  if (paths) {
    try {
      appendEventLine(paths, ev);
      appendedSeqByRun.set(run, ev.seq);
    } catch {
      // logging must never break a run
    }
  }
  return ev;
}

// Events logged before the run had a known path still need to reach the log.
function flushPendingEvents(run: Run, paths: RunPaths): void {
  const last = appendedSeqByRun.get(run) ?? 0;
  let newest = last;
  for (const ev of run.events) {
    if (ev.seq <= last) continue;
    appendEventLine(paths, ev);
    newest = Math.max(newest, ev.seq);
  }
  appendedSeqByRun.set(run, newest);
  if (!existsSync(paths.events)) writeFileSync(paths.events, '', { flag: 'a' });
}

// Reads the last maxBytes of events.jsonl and parses complete lines.
export function readEventTail(file: string, maxBytes = 256 * 1024): DagEvent[] {
  const paths = runPaths(file);
  if (!existsSync(paths.events)) return [];
  const size = statSync(paths.events).size;
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  const fd = openSync(paths.events, 'r');
  let text: string;
  try {
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, start);
    text = buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
  if (start > 0) {
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
  }
  const events: DagEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as DagEvent);
    } catch {
      // partial line from a crash or rotation; skip
    }
  }
  return events;
}

// Read the most recent `limit` events; reads a generous tail rather than the
// whole log so listing history stays cheap as the file grows. `limit <= 0`
// means "the whole retained tail" (`dag diagnose` feeds it as evidence) — it
// must not be written as `slice(-limit)`, where -0 would mean slice(0).
export function readEventLog(file: string, limit: number): DagEvent[] {
  const events = readEventTail(file, 8 * 1024 * 1024);
  return limit > 0 ? events.slice(-limit) : events;
}

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

// Lock holder identity. `host` + pid let another process decide liveness; the
// note names the command holding it, for the error message.
export interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
  note: string;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Parse the lock file, or null if it is absent or unreadable (another process
// may be mid-create; callers must treat null as "unknown", not "free").
export function readLock(file: string): LockInfo | null {
  const paths = runPaths(file);
  if (!existsSync(paths.lock)) return null;
  try {
    return JSON.parse(readFileSync(paths.lock, 'utf8')) as LockInfo;
  } catch {
    return null;
  }
}

// A lock held by another live process on this host; stale locks are ignored.
export function foreignLock(file: string): LockInfo | null {
  const cur = readLock(file);
  if (!cur) return null;
  if (cur.pid === process.pid) return null;
  if (cur.host === hostname() && !isProcessAlive(cur.pid)) return null;
  return cur;
}

// A lock is per run file, not global: one runner owns one file, and that
// runner runs many workers in parallel. Different projects = different files
// = independent runners.
function lockedMessage(cur: LockInfo): string {
  return (
    `run file is locked by pid ${cur.pid} (${cur.note}, since ${cur.startedAt}) — a run is in progress. ` +
    'Parallel workers live inside a run: raise --concurrency (up to 64). ' +
    'Independent graphs need their own run file (dag launch --all). --force overrides.'
  );
}

// True when this very process already holds the lock (re-entrant acquisition).
export function lockHeldBy(file: string): boolean {
  return readLock(file)?.pid === process.pid;
}

export function assertNoForeignLock(file: string, force = false): void {
  assertControllerOwnership(file);
  if (force) return;
  const cur = foreignLock(file);
  if (cur) throw new Error(lockedMessage(cur));
}

/** A live reliability controller owns dispatch even between engine attempts. */
function assertControllerOwnership(file: string): void {
  const path = join(runPaths(file).dir, 'reliability', 'controller.lock');
  if (!existsSync(path)) return;
  const lease = JSON.parse(readFileSync(path, 'utf8')) as {token:string;owner:{pid:number}};
  if (!Number.isSafeInteger(lease.owner?.pid) || !lease.token) throw new Error('Invalid controller lease');
  if (!isProcessAlive(lease.owner.pid) || lease.owner.pid === process.pid) return;
  if (lease.owner.pid === process.ppid && process.env.DAG_CONTROLLER_TOKEN === lease.token) return;
  throw new Error(`Reliability controller ${lease.owner.pid} owns dispatch; stop it before editing or starting another run`);
}

// Synchronous sleep for the lock loop and for atomic-write rename retries:
// both are called from sync code, and the wait only happens while another
// process (or a reader holding a Windows handle) is briefly in the way.
function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireLock(file: string, note: string, force = false): () => void {
  assertControllerOwnership(file);
  const paths = runPaths(file);
  mkdirSync(dirname(paths.lock), { recursive: true });
  const mine: LockInfo = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    note,
  };
  let held = false;
  // A lock file exists but reads as nothing: another process may be between
  // creating it and filling it in. Wait before treating it as garbage — but
  // not forever, because an empty lock left by a crash must still be stealable.
  let emptySince: number | null = null;
  for (let attempt = 0; attempt < 60 && !held; attempt++) {
    try {
      writeFileSync(paths.lock, `${JSON.stringify(mine, null, 2)}\n`, { flag: 'wx' });
      held = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const cur = readLock(file);
    if (!cur) {
      if (emptySince === null) emptySince = Date.now();
      if (Date.now() - emptySince < 1000) {
        syncSleep(25);
        continue;
      }
      rmSync(paths.lock, { force: true });
      continue;
    }
    emptySince = null;
    if (cur.pid === process.pid) {
      writeFileSync(paths.lock, `${JSON.stringify(mine, null, 2)}\n`);
      held = true;
      break;
    }
    const stale = cur.host === hostname() && !isProcessAlive(cur.pid);
    if (!stale && !force) {
      throw new Error(lockedMessage(cur));
    }
    rmSync(paths.lock, { force: true });
  }
  if (!held) {
    // Never return a release function for a lock we do not hold: callers treat
    // this return value as ownership.
    throw new Error(`could not acquire the run lock at ${paths.lock} (contended)`);
  }
  recordHold(paths.lock);
  return () => {
    // Only the last in-process holder deletes the file: the outer holder
    // (a runner being started, or a viewer mutation) is still using it.
    if (!releaseHold(paths.lock)) return;
    const cur = readLock(file);
    if (cur?.pid === process.pid) rmSync(paths.lock, { force: true });
  };
}

// ---------------------------------------------------------------------------
// Load / save
// ---------------------------------------------------------------------------

function definitionOf(run: Run): Record<string, unknown> {
  const tasks: Record<string, unknown> = {};
  for (const task of Object.values(run.tasks)) {
    const def: Record<string, unknown> = {};
    for (const field of DEFINITION_FIELDS) def[field] = task[field];
    tasks[task.id] = def;
  }
  return {
    storageVersion: STORAGE_VERSION,
    id: run.id,
    objective: run.objective,
    createdAt: run.createdAt,
    settings: run.settings,
    planning: run.planning,
    tasks,
  };
}

function stateContentOf(run: Run) {
  const tasks: Record<string, unknown> = {};
  for (const task of Object.values(run.tasks)) {
    const dyn: Record<string, unknown> = {};
    for (const field of DYNAMIC_FIELDS) dyn[field] = task[field];
    tasks[task.id] = dyn;
  }
  return {
    storageVersion: STORAGE_VERSION,
    eventSeq: run.eventSeq,
    planningState: run.planningState,
    executionPolicy: run.executionPolicy,
    reviewCircuits: run.reviewCircuits,
    flowState: run.flowState,
    orphanLedger: run.orphanLedger,
    tasks,
  };
}

function stateOf(run: Run, { storageVersion, ...content } = stateContentOf(run)): Record<string, unknown> {
  return { storageVersion, updatedAt: run.updatedAt, rev: run.rev, ...content };
}

const lastDefinitionJson = new Map<string, string>();
const lastStateJson = new Map<string, string>();

// State without the fields that change on every write, for "did anything
// actually change" comparisons.
export function newRun(objective: string): Run {
  const now = new Date().toISOString();
  return {
    storageVersion: STORAGE_VERSION,
    id: `run_${randomUUID().slice(0, 8)}`,
    objective,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    eventSeq: 0,
    settings: { ...DEFAULT_SETTINGS },
    tasks: {},
    events: [],
    orphanLedger: [],
  };
}

interface StoredDefinition {
  planning?: Run['planning'];
  storageVersion?: number;
  id: string;
  objective: string;
  createdAt: string;
  settings?: Partial<RunSettings>;
  tasks: Record<string, Partial<Task>>;
  // legacy fields
  updatedAt?: string;
  rev?: number;
  eventSeq?: number;
  events?: DagEvent[];
}

interface StoredState {
  flowState?: Run['flowState'];
  reviewCircuits?: Run['reviewCircuits'];
  executionPolicy?: Run['executionPolicy'];
  planningState?: Run['planningState'];
  orphanLedger?: Run['orphanLedger'];
  updatedAt?: string;
  rev?: number;
  eventSeq?: number;
  tasks?: Record<string, Partial<Task>>;
}

function normalizeTask(raw: Partial<Task>, run: Run, index: number): Task {
  const now = run.createdAt;
  return {
    node: raw.node,
    nodeState: raw.nodeState,
    id: raw.id ?? `task_${randomUUID().slice(0, 8)}`,
    title: raw.title ?? '(untitled)',
    spec: raw.spec ?? '',
    deps: [...new Set(raw.deps ?? [])],
    status: raw.status ?? 'pending',
    cmd: raw.cmd ?? null,
    gate: raw.gate ?? null,
    result: raw.result ?? null,
    createdAt: raw.createdAt ?? now,
    seq: raw.seq ?? index + 1,
    attempts: raw.attempts ?? 0,
    // Older state has only the lifetime counter. Preserve its retry behavior
    // until the operator explicitly starts a fresh retry cycle.
    attemptsInCycle: raw.attemptsInCycle ?? raw.attempts ?? 0,
    maxAttempts: raw.maxAttempts ?? run.settings.maxAttempts,
    timeoutMs: raw.timeoutMs ?? null,
    silenceMs: raw.silenceMs ?? null,
    startedAt: raw.startedAt ?? null,
    finishedAt: raw.finishedAt ?? null,
    exitCode: raw.exitCode ?? null,
    failureKind: raw.failureKind ?? null,
    lastOutputAt: raw.lastOutputAt ?? null,
    lastOutput: raw.lastOutput ?? null,
    pid: raw.pid ?? null,
    reviewCmd: raw.reviewCmd ?? null,
    reviewRounds: raw.reviewRounds ?? 0,
    reviews: raw.reviews ?? 0,
    reviewResult: raw.reviewResult ?? null,
    reviewExitCode: raw.reviewExitCode ?? null,
    repairRounds: raw.repairRounds ?? 0,
    repairs: raw.repairs ?? 0,
    branch: raw.branch ?? null,
    commit: raw.commit ?? null,
    mergeRetries: raw.mergeRetries ?? 0,
    planCmd: raw.planCmd ?? null,
    plan: raw.plan ?? null,
    prepareCmd: raw.prepareCmd ?? null,
    harnessChain: raw.harnessChain ?? null,
    covers: raw.covers && raw.covers.length > 0 ? [...new Set(raw.covers)] : null,
    harness: raw.harness ?? null,
    diffBase: raw.diffBase ?? null,
    diffHead: raw.diffHead ?? null,
    finalReview: raw.finalReview ?? null,
    coverage: raw.coverage ?? null,
    reviewers: Array.isArray(raw.reviewers) ? raw.reviewers : [],
    reviewerVerdicts: raw.reviewerVerdicts ?? {},
    reviewProtocolAttempts: raw.reviewProtocolAttempts,
    executionBudget: raw.executionBudget,
    integrationReceipt: raw.integrationReceipt,
    integrationQueuedAt: raw.integrationQueuedAt,
    reviewSourceCommit: raw.reviewSourceCommit,
    phaseHistory: raw.phaseHistory,
    dispatchHistory: raw.dispatchHistory,
    milestones: raw.milestones,
    lastRejection: raw.lastRejection ?? null,
    model: raw.model ?? null,
    variant: raw.variant ?? null,
  };
}

export function loadRun(file: string): Run {
  const paths = runPaths(file);
  const def = readJsonWithBackup<StoredDefinition>(paths.file);
  if (!def) throw new Error(`cannot read run file: ${paths.file}`);

  const run = newRun(def.objective ?? 'untitled dag');
  run.id = def.id ?? run.id;
  run.createdAt = def.createdAt ?? run.createdAt;
  run.settings = { ...DEFAULT_SETTINGS, ...(def.settings ?? {}) };

  const state = readJsonWithBackup<StoredState>(paths.state);
  const checkpointTasks = state?.tasks;
  if ((def.storageVersion ?? 1) >= STORAGE_VERSION && (!checkpointTasks ||
    typeof checkpointTasks !== 'object' || Array.isArray(checkpointTasks) ||
    Object.keys(def.tasks ?? {}).some(id => !checkpointTasks[id] ||
      !['pending', 'ready', 'running', 'completed', 'failed', 'skipped'].includes(checkpointTasks[id].status ?? '')))) {
    throw Error('Missing or invalid modern execution state; preserve the definition and sidecar and restore a matching checkpoint');
  }
  if (def.planning && (!state || Object.keys(def.tasks ?? {}).some(id => !state.tasks?.[id]))) {
    throw Error('Invalid persisted planning task checkpoint; preserve artifacts and resume stopped amendment');
  }
  const legacy = !state && (def.storageVersion ?? 1) < STORAGE_VERSION;
  const dynamic = state?.tasks ?? {};
  run.updatedAt = state?.updatedAt ?? def.updatedAt ?? run.createdAt;
  run.rev = state?.rev ?? def.rev ?? 0;
  run.eventSeq = state?.eventSeq ?? def.eventSeq ?? 0;
  run.planning = def.planning;
  run.planningState = state?.planningState;
  run.executionPolicy = state?.executionPolicy;
  run.reviewCircuits = state?.reviewCircuits;
  run.flowState = state?.flowState;
  run.orphanLedger = state?.orphanLedger ?? [];

  let index = 0;
  for (const [id, raw] of Object.entries(def.tasks ?? {})) {
    // Static fields come from the definition; dynamic state overlays them.
    const merged = { ...raw, ...(dynamic[id] ?? {}), id };
    const task = normalizeTask(merged, run, index++);
    run.tasks[task.id] = task;
  }

  // Legacy single-file runs carried events; move them to the jsonl log. Do it
  // once, by writing the state that marks the run as migrated — otherwise every
  // read-only load (list, show, viewer polls) appends another copy.
  if (legacy && Array.isArray(def.events) && def.events.length > 0) {
    pathByRun.set(run, paths);
    for (const ev of def.events) {
      run.events.push(ev);
      if (!ev.seq) ev.seq = ++run.eventSeq;
      else run.eventSeq = Math.max(run.eventSeq, ev.seq);
    }
    try {
      for (const ev of run.events) appendEventLine(paths, ev);
      appendedSeqByRun.set(run, run.eventSeq);
      mkdirSync(paths.dir, { recursive: true });
      atomicWrite(paths.state, `${JSON.stringify(stateOf(run), null, 2)}\n`);
    } catch {
      // best effort
    }
  } else if (legacy) {
    // Nothing to migrate but the version marker: record it so the next load is
    // not treated as legacy again.
    try {
      mkdirSync(paths.dir, { recursive: true });
      atomicWrite(paths.state, `${JSON.stringify(stateOf(run), null, 2)}\n`);
    } catch {
      // best effort
    }
  }

  // Recover the event cursor if state was lost after events were written.
  try {
    const tail = readEventTail(file, 64 * 1024);
    const lastSeq = tail.length > 0 ? tail[tail.length - 1].seq : 0;
    if (lastSeq > run.eventSeq) run.eventSeq = lastSeq;
  } catch {
    // tail is optional
  }
  appendedSeqByRun.set(run, run.eventSeq);

  pathByRun.set(run, paths);
  // Store the same serialization saveRun compares against, or every save
  // rewrites the definition (and rotates its .bak) even for state-only changes.
  lastDefinitionJson.set(paths.file, JSON.stringify(definitionOf(run)));
  lastStateJson.set(paths.file, JSON.stringify(stateContentOf(run)));
  return run;
}

/** Restore a damaged execution sidecar from a validated matching checkpoint.
 * The definition remains authoritative for authored fields; checkpoint and
 * evidence-derived task fields only restore execution state. */
export function restoreRunCheckpoint(
  file: string,
  checkpoint: Run,
  taskOverrides: Record<string, Partial<Task>> = {},
  eventSeq = checkpoint.eventSeq,
): Run {
  const paths = runPaths(file);
  const def = readJsonWithBackup<StoredDefinition>(paths.file);
  if (!def || !def.id || def.id !== checkpoint.id) throw new Error('Checkpoint run id does not match the run definition');
  const currentState = readJsonWithBackup<StoredState>(paths.state);
  if (currentState?.tasks && Object.keys(def.tasks ?? {}).every(id => currentState.tasks?.[id])) {
    throw new Error('Execution state is readable; refusing checkpoint restoration');
  }
  const definitionIds = Object.keys(def.tasks ?? {}).sort();
  const checkpointIds = Object.keys(checkpoint.tasks ?? {}).sort();
  if (definitionIds.length === 0 || JSON.stringify(definitionIds) !== JSON.stringify(checkpointIds)) {
    throw new Error('Checkpoint task set does not match the run definition');
  }
  for (const id of Object.keys(taskOverrides)) {
    if (!def.tasks?.[id]) throw new Error(`Recovery evidence references unknown task ${id}`);
  }

  const run = newRun(def.objective ?? checkpoint.objective ?? 'untitled dag');
  run.id = def.id;
  run.createdAt = def.createdAt ?? checkpoint.createdAt ?? run.createdAt;
  run.settings = { ...DEFAULT_SETTINGS, ...(def.settings ?? {}) };
  run.updatedAt = new Date().toISOString();
  run.rev = Math.max(checkpoint.rev ?? 0, 0);
  run.eventSeq = Math.max(eventSeq, checkpoint.eventSeq ?? 0);
  run.planning = def.planning;
  run.planningState = checkpoint.planningState;
  run.executionPolicy = checkpoint.executionPolicy;
  run.reviewCircuits = checkpoint.reviewCircuits;
  run.flowState = checkpoint.flowState;
  run.orphanLedger = checkpoint.orphanLedger ?? [];
  run.events = Array.isArray(checkpoint.events) ? checkpoint.events.slice(-EVENT_RING_LIMIT) : [];

  let index = 0;
  for (const id of definitionIds) {
    const raw = def.tasks![id] as Partial<Task>;
    const prior = checkpoint.tasks[id];
    const merged: Partial<Task> = { ...raw, id };
    for (const field of DYNAMIC_FIELDS) {
      const value = prior[field];
      if (value !== undefined) (merged as Record<string, unknown>)[field] = value;
    }
    Object.assign(merged, taskOverrides[id] ?? {});
    run.tasks[id] = normalizeTask(merged, run, index++);
  }

  mkdirSync(paths.dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const source of [paths.state, `${paths.state}.bak`]) {
    if (existsSync(source)) copyFileSync(source, `${source}.corrupt-${stamp}`);
  }
  // Keep the authored graph byte-for-byte stable during the state restoration.
  pathByRun.set(run, paths);
  lastDefinitionJson.set(paths.file, JSON.stringify(definitionOf(run)));
  lastStateJson.delete(paths.file);
  appendedSeqByRun.set(run, run.eventSeq);
  saveRun(run, file);
  return run;
}

export function saveRun(run: Run, file: string): void {
  const paths = runPaths(file);
  pathByRun.set(run, paths);
  try {
    mkdirSync(paths.dir, { recursive: true });
    flushPendingEvents(run, paths);
  } catch {
    // the state write below is the critical part
  }
  const definition = definitionOf(run);
  const content = stateContentOf(run);
  const defJson = JSON.stringify(definition);
  const stateJson = JSON.stringify(content);
  const defChanged = lastDefinitionJson.get(paths.file) !== defJson;
  const stateChanged = lastStateJson.get(paths.file) !== stateJson;
  // A command that changed nothing must not bump rev or rewrite files: the
  // viewer polls rev, and a no-op write rotates the definition's .bak.
  if (!defChanged && !stateChanged) return;
  run.updatedAt = new Date().toISOString();
  run.rev += 1;
  if (defChanged) {
    atomicWrite(paths.file, `${JSON.stringify(definition, null, 2)}\n`);
    lastDefinitionJson.set(paths.file, defJson);
  }
  const nextState = `${JSON.stringify(stateOf(run, content), null, 2)}\n`;
  atomicWrite(paths.state, nextState);
  lastStateJson.set(paths.file, stateJson);
}

// Serialized read-modify-write per file: concurrent editors cannot clobber
// each other's whole-file writes.
const writeChains = new Map<string, Promise<unknown>>();

// In-process callers (the viewer's HTTP routes) check for a foreign lock and
// then read-modify-write: without holding the lock across both, a CLI command
// that writes in between has its revision clobbered.
export function mutate<T>(file: string, fn: (run: Run) => T, lockLabel?: string): Promise<T> {
  const key = resolve(file);
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.then(() => {
    const release = lockLabel ? acquireLock(key, lockLabel, false) : null;
    try {
      const run = loadRun(key);
      const result = fn(run);
      saveRun(run, key);
      return result;
    } finally {
      release?.();
    }
  });
  writeChains.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

// Mark the run as changed without persisting; the next saveRun picks it up.
export function touch(run: Run): void {
  run.updatedAt = new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Task operations
// ---------------------------------------------------------------------------

// Caller-supplied fields for a new task. Dynamic/state fields are initialized
// by addTask, not accepted here.
export interface AddTaskInput {
  node?: Task['node'];
  /** Optional stable ID for idempotent, persisted workflow compilers. */
  id?: string;
  title: string;
  spec: string;
  deps?: string[];
  cmd?: string | null;
  maxAttempts?: number;
  timeoutMs?: number | null;
  silenceMs?: number | null;
  reviewCmd?: string | null;
  reviewRounds?: number;
  repairRounds?: number;
  planCmd?: string | null;
  model?: string | null;
  variant?: string | null;
  reviewers?: Reviewer[];
  prepareCmd?: string | null;
  harnessChain?: HarnessCandidate[] | null;
  covers?: string[] | null;
}

/** Add a pending task, wire its deps, reject cycles, and record the edit. */
export function addTask(run: Run, input: AddTaskInput): Task {
  // Dedupe: a repeated dep is always a mistake and would double-count edges.
  const deps = [...new Set(input.deps ?? [])];
  for (const d of deps) {
    if (!run.tasks[d]) throw new Error(`unknown dep ${d}`);
  }
  const id = input.id ?? `task_${randomUUID().slice(0, 8)}`;
  if (!(input.node ? /^[A-Za-z0-9][A-Za-z0-9._-]*$/ : /^task_[A-Za-z0-9._-]+$/).test(id)) throw new Error(`invalid task id: ${id}`);
  if (run.tasks[id]) throw new Error(`task already exists: ${id}`);
  const seq = Object.values(run.tasks).reduce((m, t) => Math.max(m, t.seq ?? 0), 0) + 1;
  const task: Task = {
    node: input.node,
    id,
    title: input.title,
    spec: input.spec,
    deps: [...deps],
    status: 'pending',
    cmd: input.cmd ?? null,
    gate: null,
    result: null,
    createdAt: new Date().toISOString(),
    seq,
    attempts: 0,
    attemptsInCycle: 0,
    maxAttempts: input.maxAttempts ?? run.settings.maxAttempts,
    timeoutMs: input.timeoutMs ?? null,
    silenceMs: input.silenceMs ?? null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    failureKind: null,
    lastOutputAt: null,
    lastOutput: null,
    pid: null,
    reviewCmd: input.reviewCmd ?? null,
    reviewRounds: input.reviewRounds ?? 0,
    reviews: 0,
    reviewResult: null,
    reviewExitCode: null,
    repairRounds: input.repairRounds ?? 0,
    repairs: 0,
    branch: null,
    commit: null,
    mergeRetries: 0,
    planCmd: input.planCmd ?? null,
    plan: null,
    prepareCmd: input.prepareCmd ?? null,
    harnessChain: input.harnessChain ?? null,
    covers: input.covers && input.covers.length > 0 ? [...new Set(input.covers)] : null,
    harness: null,
    diffBase: null,
    diffHead: null,
    finalReview: null,
    coverage: null,
    reviewers: input.reviewers ?? [],
    reviewerVerdicts: {},
    lastRejection: null,
    model: input.model ?? null,
    variant: input.variant ?? null,
  };
  run.tasks[id] = task;
  assertNoCycle(run);
  logEvent(run, 'edit', id, `added: ${input.title}`);
  touch(run);
  return task;
}

// Partial update for an existing task. Only defined keys are applied, so
// `undefined` means "leave unchanged" while `null` means "clear".
export interface EditTaskInput {
  node?: Task['node'];
  title?: string;
  spec?: string;
  deps?: string[];
  cmd?: string | null;
  status?: TaskStatus;
  result?: string | null;
  maxAttempts?: number;
  timeoutMs?: number | null;
  silenceMs?: number | null;
  reviewCmd?: string | null;
  reviewRounds?: number;
  repairRounds?: number;
  planCmd?: string | null;
  model?: string | null;
  variant?: string | null;
  reviewers?: Reviewer[];
  prepareCmd?: string | null;
  harnessChain?: HarnessCandidate[] | null;
}

/**
 * Apply a partial update. Dep changes that would introduce a cycle roll back to
 * the prior task, so the graph is never left invalid.
 */
export function editTask(run: Run, id: string, patch: EditTaskInput): Task {
  const task = run.tasks[id];
  if (!task) throw new Error(`unknown task ${id}`);
  assertPlanningPatch(run, patch);
  const prev = { ...task, deps: [...task.deps] };
  if (patch.node !== undefined) task.node = patch.node;
  if (patch.title !== undefined) task.title = patch.title;
  if (patch.spec !== undefined) task.spec = patch.spec;
  if (patch.cmd !== undefined) task.cmd = patch.cmd;
  if (patch.status !== undefined) task.status = patch.status;
  if (patch.result !== undefined) task.result = patch.result;
  if (patch.maxAttempts !== undefined) task.maxAttempts = Math.max(1, patch.maxAttempts);
  if (patch.timeoutMs !== undefined) task.timeoutMs = patch.timeoutMs;
  if (patch.silenceMs !== undefined) task.silenceMs = patch.silenceMs;
  if (patch.reviewCmd !== undefined) task.reviewCmd = patch.reviewCmd;
  if (patch.planCmd !== undefined) task.planCmd = patch.planCmd;
  if (patch.model !== undefined) task.model = patch.model;
  if (patch.variant !== undefined) task.variant = patch.variant;
  if (patch.reviewers !== undefined) task.reviewers = patch.reviewers;
  if (patch.prepareCmd !== undefined) task.prepareCmd = patch.prepareCmd;
  if (patch.harnessChain !== undefined) task.harnessChain = patch.harnessChain;
  if (patch.reviewRounds !== undefined) task.reviewRounds = Math.max(0, patch.reviewRounds);
  if (patch.repairRounds !== undefined) task.repairRounds = Math.max(0, patch.repairRounds);
  if (patch.deps !== undefined) {
    for (const d of patch.deps) {
      if (d === id) throw new Error('task cannot depend on itself');
      if (!run.tasks[d]) throw new Error(`unknown dep ${d}`);
    }
    task.deps = [...patch.deps];
  }
  if (patch.node !== undefined || patch.spec !== undefined || patch.cmd !== undefined || patch.deps !== undefined || patch.harnessChain !== undefined) task.nodeState = run.settings.executionProfile === 'flow3' && task.nodeState ? { ...task.nodeState, candidate: undefined, worker: undefined, session: undefined, repairBaseline: undefined } : undefined;
  try {
    assertNoCycle(run);
  } catch (err) {
    run.tasks[id] = prev;
    throw err;
  }
  logEvent(run, 'edit', id, 'edited');
  touch(run);
  return task;
}

// Delete a task and drop it from every other task's deps, so no dangling edge
// keeps a dependent blocked forever.
export function removeTask(run: Run, id: string): void {
  if (!run.tasks[id]) throw new Error(`unknown task ${id}`);
  if (run.planning) throw new Error('Contract-managed tasks must be removed through stopped dag plan amend');
  delete run.tasks[id];
  for (const t of Object.values(run.tasks)) {
    t.deps = t.deps.filter((d) => d !== id);
  }
  logEvent(run, 'edit', id, 'removed');
  touch(run);
}

export function retryTask(run: Run, id: string, cascade = false): string[] {
  const task = run.tasks[id];
  if (!task) throw new Error(`unknown task ${id}`);
  if (task.status === 'running') throw new Error(`task ${id} is running; stop the run first`);
  // A dispatch whose result was never captured may have applied external work.
  // Normal retry must not silently replay it; the operator resolves it explicitly.
  const retryTargets = [task, ...(cascade ? Object.values(run.tasks).filter(other => other.id !== id &&
    (other.status === 'failed' || other.status === 'skipped') && isDescendant(run, other.id, id, new Set())) : [])];
  const ambiguous = retryTargets.find(target => unresolvedAmbiguousDispatch(target));
  if (ambiguous) throw new Error(`task ${ambiguous.id} has ambiguous external work; resolve it with dag resume --resolve-ambiguous ${ambiguous.id} --resolution safe-to-repeat --reason <reason>`);
  const touched: string[] = [];
  const requeue = (t: Task): void => {
    // Landing failures resume verified source; other retries redo implementation.
    if (!['merge', 'integration', 'interrupted', 'killed'].includes(t.failureKind ?? '')) t.nodeState = run.settings.executionProfile === 'flow3' && t.nodeState ? { ...t.nodeState, candidate: undefined, worker: undefined, session: undefined, repairBaseline: undefined } : undefined;
    t.status = 'pending';
    t.result = null;
    t.failureKind = null;
    t.exitCode = null;
    t.startedAt = null;
    t.finishedAt = null;
    t.lastOutputAt = null;
    t.lastOutput = null;
    t.pid = null;
    // A manual retry is a new budget/fallback cycle, but `attempts` remains a
    // lifetime sequence so old attempt logs are never overwritten.
    t.attemptsInCycle = 0;
    // A manual retry is a fresh start: review and repair budgets reset, or a
    // task that exhausted its rounds could never run again.
    t.plan = null;
    t.reviewerVerdicts = {};
    // Approval was for the previous output: a retry must earn a fresh verdict.
    t.finalReview = null;
    t.diffBase = null;
    t.diffHead = null;
    t.coverage = null;
    t.lastRejection = null;
    t.reviews = 0;
    t.reviewResult = null;
    t.reviewExitCode = null;
    t.repairs = 0;
    touched.push(t.id);
  };
  requeue(task);
  if (cascade) {
    for (const other of Object.values(run.tasks)) {
      if (other.id === id) continue;
      if (other.status !== 'failed' && other.status !== 'skipped') continue;
      if (isDescendant(run, other.id, id, new Set())) requeue(other);
    }
  }
  logEvent(run, 'edit', id, cascade ? `retry (cascade): ${touched.join(', ')}` : 'retry');
  touch(run);
  return touched;
}

/** Extend one stopped task's deadline by the configured window, with an audit reason. */
export function renewTaskExecutionBudget(run: Run, id: string, reason: string, now = Date.now(), additionalAttempts = 0): void {
  const task = run.tasks[id];
  if (!task) throw new Error(`unknown task ${id}`);
  const pendingFailure = task.status === 'pending' && (task.failureKind === 'killed' || task.failureKind === 'budget' || task.failureKind === 'interrupted');
  if (task.status === 'running' || (task.status !== 'failed' && !pendingFailure)) {
    throw new Error(`task ${id} must be stopped after a failed attempt or quota interruption`);
  }
  if (!reason.trim()) throw new Error('budget renewal requires an explicit --reason');
  // Restored pre-ledger tasks may not yet have a durable budget. Initialize
  // from their lifetime attempt count before renewing so recovery never grants
  // an implicit fresh allowance.
  budgetFor(task, run.settings, now);
  const { previous, next, previousLimit, nextLimit } = renewExecutionDeadline(task, run.settings, now, additionalAttempts);
  logEvent(run, 'edit', id, `execution deadline renewed ${previous} -> ${next}; attempt limit ${previousLimit} -> ${nextLimit}: ${reason.trim()}`);
  touch(run);
}

function isDescendant(run: Run, candidate: string, ancestor: string, seen: Set<string>): boolean {
  if (seen.has(candidate)) return false;
  seen.add(candidate);
  const t = run.tasks[candidate];
  if (!t) return false;
  return t.deps.some((d) => d === ancestor || isDescendant(run, d, ancestor, seen));
}

export function retryFailed(run: Run, cascade = false): string[] {
  const failed = Object.values(run.tasks)
    .filter((t) => t.status === 'failed' || t.status === 'skipped')
    .map((t) => t.id);
  const ambiguous = failed.map(id => run.tasks[id]).find(task => unresolvedAmbiguousDispatch(task));
  if (ambiguous) throw new Error(`task ${ambiguous.id} has ambiguous external work; resolve it with dag resume --resolve-ambiguous ${ambiguous.id} --resolution safe-to-repeat --reason <reason>`);
  const touched = new Set<string>();
  for (const id of failed) {
    for (const t of retryTask(run, id, cascade)) touched.add(t);
  }
  touch(run);
  return [...touched];
}

// ---------------------------------------------------------------------------
// Recovery and failure policy
// ---------------------------------------------------------------------------

export interface RecoveryResult {
  requeued: string[];
  orphanPids: number[];
  /** Tasks held until the operator can reconcile a prior dispatch. */
  ambiguous?: string[];
  /** Tasks explicitly resolved safe-to-repeat in this recovery pass. */
  resolved?: string[];
}

function ambiguousRecoveryFailureKind(kind: Task['failureKind']): Task['failureKind'] {
  // The ambiguity hold governs whether work may run again. Preserve an already
  // recorded infrastructure cause so diagnosis does not lose its classification.
  return kind === 'timeout' || kind === 'stalled' || kind === 'spawn' ? kind : 'manual';
}

/** The latest Flow 3 dispatch needing explicit reconciliation, if that
 * attempt would otherwise be re-dispatched. Continuation paths that never
 * re-run the work command (saved candidate, staged verification, a killed
 * repair's saved baseline, a pinned quota continuation) own their interrupted
 * attempt and are not held. */
export function unresolvedAmbiguousDispatch(task: Task): DispatchRecord | undefined {
  const latest = task.dispatchHistory?.at(-1);
  if (!latest || latest.disposition === 'resolved') return undefined;
  if (latest.phase !== 'resolve' && (task.nodeState?.candidate || task.nodeState?.verificationCorrection)) return undefined;
  if ((latest.phase === 'repair' || latest.recoveredAsAmbiguous) &&
      task.nodeState?.repairBaseline && task.nodeState.worker && existsSync(task.nodeState.worker)) return undefined;
  // Quota continuations already hold their own unconfirmed dispatch behind explicit inspection.
  if (task.nodeState?.quotaCapture || task.nodeState?.quotaWork?.dispatching) return undefined;
  return latest.disposition === 'ambiguous' || latest.requiresReconciliation ? latest : undefined;
}

/** Record the operator's explicit, documented decision to repeat a possibly
 * applied command. The reason is retained on the dispatch for audit. */
export function resolveAmbiguousAttempt(run: Run, id: string, reason: string): void {
  const task = run.tasks[id];
  if (!task) throw new Error(`unknown task ${id}`);
  if (task.status === 'running' || task.status === 'completed') throw new Error(`task ${id} cannot be resolved while ${task.status}`);
  const dispatch = unresolvedAmbiguousDispatch(task);
  if (!dispatch) throw new Error(`task ${id} has no unresolved ambiguous work attempt`);
  if (!reason.trim()) throw new Error('ambiguous recovery requires an explicit --reason');
  dispatch.disposition = 'resolved';
  dispatch.resolution = 'safe-to-repeat';
  dispatch.resolvedAt = new Date().toISOString();
  dispatch.resolutionReason = reason.trim();
  task.status = 'pending';
  task.failureKind = null;
  task.finishedAt = null;
  task.result = `Attempt ${dispatch.attempt} explicitly resolved safe-to-repeat: ${reason.trim()}`;
  task.pid = null;
  logEvent(run, 'note', id, `ambiguous attempt ${dispatch.attempt} resolved safe-to-repeat: ${reason.trim()}`);
  touch(run);
}

// Anything still 'running' after a restart cannot be running: our process
// never started it. Requeue attempts with no dispatched work; hold dispatched
// work whose result was not captured for explicit reconciliation.
export function recoverInterrupted(run: Run): RecoveryResult {
  const requeued: string[] = [];
  const ambiguous: string[] = [];
  const orphanPids: number[] = Object.values(run.flowState?.investigations ?? {}).flatMap(i => i.pid ? [i.pid] : []);
  // Historical pids are not forgotten: they move into the ledger as unknown
  // identities and remain reportable, but cannot authorize termination.
  for (const [key, investigation] of Object.entries(run.flowState?.investigations ?? {})) {
    if (investigation.pid) recordOrphan(run, investigation.pid, 'investigation', key);
  }
  for (const task of Object.values(run.tasks)) {
    const latest = task.dispatchHistory?.at(-1);
    if (task.status === 'running' && latest?.attempt === task.attempts &&
        (latest.phase === 'work' || latest.phase === 'setup' || latest.phase === 'resolve') &&
        latest.disposition === 'captured' && (latest.exitCode === 0 ||
          (latest.phase === 'work' && latest.exitCode != null && run.settings.failOnNonZeroExit === false)) &&
        (latest.phase === 'resolve' || (!task.nodeState?.candidate && !task.nodeState?.verificationCorrection)) &&
        !task.nodeState?.repairBaseline && !task.nodeState?.quotaWork && !task.nodeState?.quotaCapture) {
      latest.requiresReconciliation = true;
    }
    // A Flow 3 run interrupted before dispatch markers existed recorded no
    // outcome for its interrupted attempt: it may have dispatched external
    // work, so recovery converts it to an explicitly ambiguous record.
    const legacyInterrupted = run.settings.executionProfile === 'flow3' && task.attempts > 0 &&
      !task.nodeState?.candidate && task.dispatchHistory?.at(-1)?.attempt !== task.attempts &&
      (task.status === 'running' || (task.status === 'pending' && ['interrupted', 'killed'].includes(task.failureKind ?? '')));
    if (legacyInterrupted) {
      (task.dispatchHistory ??= []).push({
        attempt: task.attempts,
        attemptId: `legacy-recovery-${randomUUID()}`,
        disposition: 'ambiguous',
        createdAt: task.startedAt ?? new Date().toISOString(),
        recoveredAsAmbiguous: 'legacy-missing-dispatch-record',
      });
    }
    const pendingDispatch = unresolvedAmbiguousDispatch(task);
    if (pendingDispatch && task.status !== 'completed') {
      if (task.status === 'running' || task.status === 'pending') {
        if (task.pid) {
          orphanPids.push(task.pid);
          recordOrphan(run, task.pid, 'task', task.id);
        }
        task.pid = null;
        task.status = 'failed';
        task.failureKind = ambiguousRecoveryFailureKind(task.failureKind);
        task.finishedAt = new Date().toISOString();
        const workerPath = task.nodeState?.worker;
        const boundary = pendingDispatch.requiresReconciliation
          ? `a successful ${pendingDispatch.phase ?? 'external'} result was captured, but its continuation was not safely recorded.`
          : 'result was not captured.';
        task.result = `Ambiguous external work from attempt ${pendingDispatch.attempt}; ${boundary}` +
          ` Check the worker log and affected external systems, then either leave ${task.id} held or record the decision with` +
          ` dag resume --resolve-ambiguous ${task.id} --resolution safe-to-repeat --reason <reason>` +
          (workerPath && existsSync(workerPath) ? ` Unverified worker files may remain at ${workerPath}.` : '');
        logEvent(run, 'task-interrupted', task.id, pendingDispatch.recoveredAsAmbiguous
          ? `attempt ${pendingDispatch.attempt} has no dispatch record; held for explicit resolution`
          : `attempt ${pendingDispatch.attempt}: ${boundary} Held for explicit resolution`);
      }
      ambiguous.push(task.id);
      continue;
    }
    if (task.status !== 'running') continue;
    if (task.pid) {
      orphanPids.push(task.pid);
      recordOrphan(run, task.pid, 'task', task.id);
    }
    task.pid = null;
    task.finishedAt = new Date().toISOString();
    task.status = 'pending';
    task.failureKind = 'interrupted';
    const preDispatch = run.settings.executionProfile === 'flow3' && task.dispatchHistory?.at(-1)?.attempt === task.attempts &&
      task.dispatchHistory?.at(-1)?.disposition === 'not-dispatched';
    if (preDispatch) task.attemptsInCycle = Math.max(0, task.attemptsInCycle - 1);
    task.result = preDispatch ? 'interrupted (process died before work dispatch); requeued' : 'interrupted (process died); requeued';
    requeued.push(task.id);
    logEvent(run, 'task-interrupted', task.id, preDispatch ? 'was running before work dispatch; requeued' : 'was running at startup; requeued');
  }
  if (requeued.length > 0 || ambiguous.length > 0) touch(run);
  return { requeued, orphanPids, ambiguous };
}

// Every recorded pid is from a process this run no longer owns: a live runner
// holds the file lock, so a caller that got past `guard` owns the file and any
// 'running' task is a leftover from a crashed process.
export function orphanedPids(run: Run): number[] {
  return [...new Set([
    ...run.orphanLedger.map((e) => e.pid),
    ...Object.values(run.tasks)
      .filter((t) => t.pid !== null)
      .map((t) => t.pid as number),
    ...Object.values(run.flowState?.investigations ?? {}).flatMap(i => i.pid ? [i.pid] : []),
  ])];
}

// Kill a worker and its descendants. Detached workers spawn their own process
// group, so signal the group, not just the direct pid.
export function killPid(pid: number): boolean {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      return out.status === 0;
    }
    // The agent runs detached in its own process group, so kill the group:
    // killing the direct pid leaves its children (npm -> node -> agents) alive.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      process.kill(pid, 'SIGKILL');
    }
    return true;
  } catch {
    return false;
  }
}

/** OS start time of a live process; proves a pid still belongs to our child. */
export function processStartTime(pid: number): string | null {
  try {
    const res = process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop).CreationDate.ToFileTimeUtc()`],
          { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
      : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)],
          { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    const out = (res.stdout ?? '').trim();
    return res.status === 0 && out ? out : null;
  } catch {
    return null;
  }
}

// Non-blocking capture on the live spawn path. Requiring the runner to still
// be the child's OS parent prevents a recycled PID from being adopted.
function captureStartTimeAsync(run: Run, entry: Run['orphanLedger'][number], owner: ChildProcess, onAttested?: () => void): void {
  const { pid, recordedAt } = entry;
  try {
    const [cmd, args] = process.platform === 'win32'
      ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command',
          `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; [Console]::WriteLine(('{0}|{1}' -f $p.CreationDate.ToFileTimeUtc(),$p.ParentProcessId))`]]
      : ['ps', ['-o', 'lstart=,ppid=', '-p', String(pid)]];
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.on('error', () => undefined);
    child.on('close', (code) => {
      if (code !== 0 || owner.exitCode !== null || owner.signalCode !== null) return;
      const current = run.orphanLedger.find((e) => e === entry);
      const fields = out.trim();
      const [value, parent] = process.platform === 'win32'
        ? fields.split('|')
        : fields.match(/^(.*)\s+(\d+)$/)?.slice(1) ?? ['', ''];
      // A query that completes after the child exited may observe a recycled
      // PID. Require this exact entry, a live runner parent, and the spawn window.
      const parentPid = Number(parent);
      if (current && !current.startTime && value &&
          parentPid === process.pid && Date.now() - Date.parse(recordedAt) < 30_000 && startIsNearSpawn(value, recordedAt)) {
        current.startTime = value;
        current.identitySource = 'spawn';
        try {
          if (onAttested) onAttested();
          else {
            const file = pathByRun.get(run)?.file;
            if (file) saveRun(run, file);
          }
        } catch { /* best effort proof persistence */ }
      }
    });
  } catch {
    // best effort; without a spawn-time proof the entry remains report-only.
  }
}

function startIsNearSpawn(value: string, recordedAt: string): boolean {
  const recorded = Date.parse(recordedAt);
  if (!Number.isFinite(recorded)) return false;
  const windows = process.platform === 'win32';
  const started = windows ? (Number(value) - 116444736000000000) / 10_000 : Date.parse(value);
  // Allow for time spent in spawn and second-resolution POSIX output. Never
  // accept a start after the callback that recorded the original child.
  return Number.isFinite(started) && Math.floor(started) <= recorded && started >= recorded - 5_000;
}

/** Record a child pid; the start time is captured without blocking the caller. */
export function recordOrphan(run: Run, pid: number, source: 'task' | 'investigation', ref: string, owner?: ChildProcess, onAttested?: () => void): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const existing = run.orphanLedger.find((e) => e.pid === pid);
  const liveChild = owner?.pid === pid && owner.exitCode === null && owner.signalCode === null ? owner : undefined;
  if (existing && !liveChild) return;
  const recordedAt = new Date().toISOString();
  if (existing && liveChild) clearOrphan(run, pid);
  const entry: Run['orphanLedger'][number] = { pid, startTime: null, source, ref, recordedAt };
  run.orphanLedger.push(entry);
  if (liveChild) captureStartTimeAsync(run, entry, liveChild, onAttested);
}

export function clearOrphan(run: Run, pid: number | null): void {
  if (!pid) return;
  run.orphanLedger = run.orphanLedger.filter((e) => e.pid !== pid);
}

// Reap only identities attested by the live spawn path. Legacy/recovered pids
// remain report-only because a current PID lookup cannot prove historical ownership.
export function killOrphans(run: Run, recovered: number[] = []): { pid: number; killed: boolean }[] {
  const out: { pid: number; killed: boolean }[] = [];
  // Legacy/state pids join as unknown, report-only entries. Never backfill
  // ownership from whichever process happens to have the PID now.
  for (const [key, investigation] of Object.entries(run.flowState?.investigations ?? {})) {
    if (investigation.pid) recordOrphan(run, investigation.pid, 'investigation', key);
  }
  for (const task of Object.values(run.tasks)) {
    if (task.pid) recordOrphan(run, task.pid, 'task', task.id);
  }
  for (const pid of recovered) recordOrphan(run, pid, 'task', 'recovered');
  const forgetPid = (pid: number): void => {
    for (const task of Object.values(run.tasks)) if (task.pid === pid) task.pid = null;
    for (const investigation of Object.values(run.flowState?.investigations ?? {})) if (investigation.pid === pid) investigation.pid = null;
    clearOrphan(run, pid);
  };
  for (const entry of [...run.orphanLedger]) {
    const { pid } = entry;
    const where = entry.source === 'task' && entry.ref !== 'recovered' ? entry.ref : null;
    if (!isProcessAlive(pid)) {
      forgetPid(pid);
      out.push({ pid, killed: false });
      logEvent(run, 'note', where, `orphan pid ${pid}: not found`);
      continue;
    }
    if (entry.identitySource !== 'spawn' || !entry.startTime) {
      out.push({ pid, killed: false });
      logEvent(run, 'note', where, `orphan pid ${pid}: left alone (historical identity unknown)`);
      continue;
    }
    const observed = processStartTime(pid);
    if (!observed || observed !== entry.startTime) {
      if (observed) {
        // Our process is confirmed dead and the pid now belongs to someone
        // else: drop the stale record and never touch the new owner.
        forgetPid(pid);
        out.push({ pid, killed: false });
        logEvent(run, 'note', where, `orphan pid ${pid}: left alone (pid recycled to another process)`);
      } else {
        out.push({ pid, killed: false });
        logEvent(run, 'note', where, `orphan pid ${pid}: left alone (identity unverifiable)`);
      }
      continue;
    }
    // PID validation and termination are separate OS operations; a narrow
    // reuse race remains because portable Node APIs cannot signal a process
    // handle obtained atomically with this identity check.
    const killed = killPid(pid);
    if (killed) forgetPid(pid);
    out.push({ pid, killed });
    logEvent(run, 'note', where, `orphan pid ${pid}: ${killed ? 'killed' : 'termination failed; retained for inspection'}`);
  }
  touch(run);
  return out;
}

// Mark every transitively blocked pending task as skipped so the run can
// converge without a human. One pass in topo order cascades correctly.
// `only` restricts the policy to a run's scope; without it, unrelated tasks
// in the file would be mutated by a scoped run.
export function skipBlocked(run: Run, reason = 'dependency failed', only?: Set<string>): string[] {
  const skipped: string[] = [];
  const memo = new Map<string, boolean>();
  for (const task of topoSort(run)) {
    if (task.status !== 'pending' && task.status !== 'ready') continue;
    if (only && !only.has(task.id)) continue;
    if (!transitiveBlocked(run, task.id, memo)) continue;
    task.status = 'skipped';
    task.result = `skipped: ${reason}`;
    task.failureKind = null;
    task.finishedAt = new Date().toISOString();
    skipped.push(task.id);
    logEvent(run, 'task-skip', task.id, task.result);
  }
  if (skipped.length > 0) touch(run);
  return skipped;
}

// Resolve unapproved gates when policy is 'skip': a gated task whose deps are
// done and that the human never answered becomes skipped. Tasks whose deps are
// unfinished are left alone, since the gate may still be decided later.
export function skipGated(run: Run, only?: Set<string>): string[] {
  const skipped: string[] = [];
  for (const task of topoSort(run)) {
    if (task.status !== 'pending' && task.status !== 'ready') continue;
    if (only && !only.has(task.id)) continue;
    if (!task.gate || task.gate.approved === true) continue;
    const depsDone = task.deps.every((d) => run.tasks[d]?.status === 'completed');
    if (!depsDone) continue;
    task.status = 'skipped';
    task.result = 'skipped: gate not approved';
    task.finishedAt = new Date().toISOString();
    skipped.push(task.id);
    logEvent(run, 'task-skip', task.id, task.result);
  }
  if (skipped.length > 0) touch(run);
  return skipped;
}

// Scaffolds the spec for an integration node: the reviewer agent needs to
// know which upstream tasks to inspect and what "meshes" means.
export function buildIntegrationSpec(run: Run, depIds: string[], cmd: string): string {
  const oneLine = (s: string, n: number): string =>
    s.replace(/\s+/g, ' ').length > n ? `${s.replace(/\s+/g, ' ').slice(0, n)}…` : s.replace(/\s+/g, ' ');
  const lines = [
    'Verify that the outputs of the upstream tasks mesh and are internally consistent.',
    '',
    'Upstream tasks:',
  ];
  for (const id of depIds) {
    const t = run.tasks[id];
    if (!t) continue;
    lines.push(`- ${id} "${t.title}" — status ${t.status}`);
    if (t.result) lines.push(`  result: ${oneLine(t.result, 300)}`);
  }
  lines.push(
    '',
    'Inputs: the artifacts those tasks produced. Inspect any of them with `dag show --id <task>`.',
    `Acceptance: \`${cmd}\` exits 0 and the upstream deliverables are consistent with each other.`,
    'If anything does not mesh, exit non-zero with a concise explanation of what is wrong.',
  );
  return lines.join('\n');
}

// Fields a bulk `set` can change across many tasks at once.
export interface TaskPatch {
  cmd?: string | null;
  reviewCmd?: string | null;
  planCmd?: string | null;
  model?: string | null;
  variant?: string | null;
  reviewers?: Reviewer[];
  prepareCmd?: string | null;
  harnessChain?: HarnessCandidate[] | null;
  covers?: string[] | null;
  reviewRounds?: number;
  repairRounds?: number;
  maxAttempts?: number;
  timeoutMs?: number | null;
  silenceMs?: number | null;
}

// Which tasks a bulk edit targets: all, an explicit id list, or a title/id
// regex (matched case-insensitively).
export interface TaskSelector {
  all?: boolean;
  only?: string[];
  match?: string;
}

// Bulk edit: point many tasks at the same harness, policy, or budgets at
// once. Skips running tasks; `reviewCmd: null` clears the reviewer.
export function setTasks(run: Run, patch: TaskPatch, selector: TaskSelector): string[] {
  assertPlanningPatch(run, patch);
  const only = selector.only && selector.only.length > 0 ? new Set(selector.only) : null;
  const re = selector.match ? new RegExp(selector.match, 'i') : null;
  if (!selector.all && !only && !re) {
    throw new Error('select tasks with --all, --only, or --match');
  }
  const changed: string[] = [];
  for (const task of Object.values(run.tasks)) {
    if (task.status === 'running') continue;
    const selected =
      selector.all === true ||
      (only ? only.has(task.id) : false) ||
      (re ? re.test(task.title) || re.test(task.id) : false);
    if (!selected) continue;

    const before = JSON.stringify([
      task.cmd,
      task.reviewCmd,
      task.planCmd,
      task.model,
      task.variant,
      task.reviewRounds,
      task.repairRounds,
      task.maxAttempts,
      task.timeoutMs,
      task.silenceMs,
      task.reviewers,
      task.prepareCmd,
      task.harnessChain,
      task.covers,
    ]);
    if (patch.cmd !== undefined) task.cmd = patch.cmd;
    if (patch.reviewCmd !== undefined) task.reviewCmd = patch.reviewCmd;
    if (patch.planCmd !== undefined) task.planCmd = patch.planCmd;
    if (patch.model !== undefined) task.model = patch.model;
    if (patch.variant !== undefined) task.variant = patch.variant;
    if (patch.reviewers !== undefined) task.reviewers = patch.reviewers;
    if (patch.prepareCmd !== undefined) task.prepareCmd = patch.prepareCmd;
    if (patch.harnessChain !== undefined) task.harnessChain = patch.harnessChain;
    if (patch.covers !== undefined) task.covers = patch.covers;
    if (patch.reviewRounds !== undefined) task.reviewRounds = Math.max(0, patch.reviewRounds);
    if (patch.repairRounds !== undefined) task.repairRounds = Math.max(0, patch.repairRounds);
    if (patch.maxAttempts !== undefined) task.maxAttempts = Math.max(1, patch.maxAttempts);
    if (patch.timeoutMs !== undefined) task.timeoutMs = patch.timeoutMs;
    if (patch.silenceMs !== undefined) task.silenceMs = patch.silenceMs;

    const after = JSON.stringify([
      task.cmd,
      task.reviewCmd,
      task.planCmd,
      task.model,
      task.variant,
      task.reviewRounds,
      task.repairRounds,
      task.maxAttempts,
      task.timeoutMs,
      task.silenceMs,
      task.reviewers,
      task.prepareCmd,
      task.harnessChain,
      task.covers,
    ]);
    if (before === after) continue;
    changed.push(task.id);
    logEvent(run, 'edit', task.id, `set: ${Object.keys(patch).join(', ')}`);
  }
  if (changed.length > 0) touch(run);
  return changed;
}

function assertPlanningPatch(run: Run, patch: object): void {
  if (run.planning && ['title', 'spec', 'deps', 'cmd', 'reviewCmd', 'reviewers', 'planCmd', 'prepareCmd', 'harnessChain', 'covers']
    .some(key => Object.prototype.hasOwnProperty.call(patch, key))) {
    throw new Error('Compiled planning definitions are authoritative; use stopped dag plan amend');
  }
}

/** Shallow-merge a settings patch over the run's current settings. */
export function setSettings(run: Run, patch: Partial<RunSettings>): RunSettings {
  run.settings = { ...run.settings, ...patch };
  logEvent(run, 'edit', null, `settings: ${JSON.stringify(patch)}`);
  touch(run);
  return run.settings;
}

// Attach a human approval gate. `approved: null` means undecided; moving a
// pending task to ready lets the runner consider it, which then waits at the gate.
export function setGate(
  run: Run,
  id: string,
  question: string,
  options: string[] = ['approved', 'rejected'],
): Task {
  const task = run.tasks[id];
  if (!task) throw new Error(`unknown task ${id}`);
  task.gate = { question, options, approved: null };
  if (task.status === 'pending') task.status = 'ready';
  logEvent(run, 'edit', id, `gate: ${question}`);
  touch(run);
  return task;
}

/** Record a human decision on a gate, unblocking the task or letting it skip. */
export function resolveGate(run: Run, id: string, approved: boolean): Task {
  const task = run.tasks[id];
  if (!task?.gate) throw new Error(`task ${id} has no gate`);
  task.gate.approved = approved;
  logEvent(run, 'edit', id, `gate ${approved ? 'approved' : 'rejected'}`);
  touch(run);
  return task;
}

// ---------------------------------------------------------------------------
// Per-attempt logs
// ---------------------------------------------------------------------------

// Task ids reach these helpers from HTTP routes and hand-edited run files, so
// they are not trusted as path segments.
function safeId(id: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw Object.assign(new Error(`unsafe task id: ${JSON.stringify(id)}`), { code: 400 });
  }
  return id;
}

/** Absolute path of one attempt's stdout/stderr log. */
export function attemptLogPath(file: string, taskId: string, attempt: number): string {
  return join(runPaths(file).logs, `${safeId(taskId)}.${attempt}.log`);
}

// Heartbeat marker for workers that write files instead of streaming output
// (an agent that goes quiet on stdout but is still making progress).
export function heartbeatPath(file: string, taskId: string): string {
  return join(runPaths(file).dir, 'heartbeats', safeId(taskId));
}

/** Refresh a worker's heartbeat file so the stall watchdog leaves it alone. */
export function recordHeartbeat(file: string, taskId: string): void {
  const path = heartbeatPath(file, taskId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${new Date().toISOString()}\n`, 'utf8');
}
// Sorted attempt numbers that have a log on disk; used to offer `--attempt N`.
export function attemptLogFiles(file: string, taskId: string): number[] {
  const paths = runPaths(file);
  if (!existsSync(paths.logs)) return [];
  const attempts: number[] = [];
  // The id reaches here from HTTP routes and run files: treat it as a literal,
  // not as a pattern.
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}\\.(\\d+)\\.log$`);
  for (const name of readdirSync(paths.logs)) {
    const m = name.match(re);
    if (m) attempts.push(Number(m[1]));
  }
  return attempts.sort((a, b) => a - b);
}

// Read the tail of one attempt's log. Logs can be large, so only the last
// maxBytes are returned, with a marker noting the truncation.
export function readAttemptLog(
  file: string,
  taskId: string,
  attempt: number,
  maxBytes = 200 * 1024,
): string | null {
  const path = attemptLogPath(file, taskId, attempt);
  if (!existsSync(path)) return null;
  const size = statSync(path).size;
  const start = Math.max(0, size - maxBytes);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const body = buf.toString('utf8');
    return start > 0 ? `… [showing last ${maxBytes} bytes]\n${body}` : body;
  } finally {
    closeSync(fd);
  }
}

export { isTerminal };
