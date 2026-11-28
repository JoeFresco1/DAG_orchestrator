// HTTP hub: serves the viewer pages and a JSON API over one or many runs.
// This file owns routing, run resolution, locking and the guarded mutations;
// per-run payload shaping lives in server-view.ts.
import { foreignLock } from './store.js';
import { flowProgress } from './flow3/progress.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireLock,
  assertNoForeignLock,
  attemptLogFiles,
  killOrphans,
  loadRun,
  logEvent,
  mutate,
  readAttemptLog,
  readEventTail,
  readJsonFileWithBackup,
  retryFailed,
  retryTask,
  runPaths,
  saveRun,
  skipBlocked,
  skipGated,
} from './store.js';
import { DagRunner } from './runner.js';
import { deriveStatus, getReady } from './graph.js';
import { openBrowser } from './launcher.js';
import { listAgentModels } from './agent-models.js';
import {
  addProject,
  cleanPath,
  loadRegistry,
  projectId,
  removeProject,
} from './registry.js';
import {
  activeRunFile,
  archiveRun,
  findRun,
  listRuns,
  projectOf,
  startNewRun,
} from './runs.js';
import {
  describeSettingsProblems,
  validateSettingsPatch,
  type Run,
  type Task,
} from './types.js';
import { checkOrigin, json, parseBody, readBody, sleepMs } from './http.js';
import {
  currentRun,
  definitionPayload,
  jobView,
  projectName,
  projectPayload,
  summaryPayload,
} from './server-view.js';
import type { RunRuntime, StartOptions, StartResult } from './server-types.js';

const here = dirname(fileURLToPath(import.meta.url));

/** How the hub should listen and which run (if any) it should focus on. */
export interface ServeOptions {
  // Single-run focus for `dag serve --file`. Omit for hub mode.
  file?: string;
  port?: number;
  autoResume?: boolean;
  killOrphansOnResume?: boolean;
  resumeRunId?: string;
  open?: boolean;
}

// One runtime per RUN, not per project: two runs in one repository are two
// independent runners with their own locks and integration branches.
const runtimes = new Map<string, RunRuntime>();
let defaultRunId: string | null = null;
let listeningPort = 0;
let singleRunMode = false;

function projectDirs(): string[] {
  // One project, one directory: two entries can point at the same folder (a
  // run file and its archived sibling), which must not look like two projects.
  const dirs = loadRegistry().projects.map((p) => projectOf(p.file));
  return [...new Map(dirs.map((d) => [resolve(d).toLowerCase(), d])).values()];
}

function runtimeFor(runId: string): RunRuntime | null {
  const existing = runtimes.get(runId);
  if (existing) {
    // The file behind a runtime can move (archived by a CLI in another
    // process) or be replaced (a new run at the same path): re-resolve
    // instead of answering from a cache that points at a run id that is
    // no longer in the file.
    if (existsSync(existing.file)) {
      try {
        if (loadRun(existing.file).id === runId) return existing;
      } catch {
        // Unreadable or mid-rewrite: fall through and resolve again.
      }
    }
    runtimes.delete(runId);
  }
  const matches: { dir: string; found: NonNullable<ReturnType<typeof findRun>> }[] = [];
  for (const dir of projectDirs()) {
    const found = findRun(dir, runId);
    if (found) matches.push({ dir, found });
  }
  if (matches.length === 0) return null;
  // Prefer a live run over archived history; run ids are only unique per
  // project, so copied repos can share one.
  const active = matches.filter((m) => !m.found.archived);
  if (active.length > 1) return null; // ambiguous: the caller reports 409
  const pick = active[0] ?? matches[0];
  return rememberRuntime(runId, pick.found.file, pick.dir, pick.found.archived);
}

function rememberRuntime(runId: string, file: string, projectDir: string, archived: boolean): RunRuntime {
  const rt: RunRuntime = {
    runId,
    projectDir,
    file,
    archived,
    runner: null,
    releaseLock: null,
    jobStartedAt: null,
    activeScope: null,
    starting: false,
  };
  runtimes.set(runId, rt);
  return rt;
}

// True when a run id resolves to more than one active run across projects.
function ambiguousRunId(runId: string): string[] {
  const dirs: string[] = [];
  for (const dir of projectDirs()) {
    const found = findRun(dir, runId);
    if (found && !found.archived) dirs.push(dir);
  }
  return dirs;
}

// A runtime's cached file can go stale: `dag new-run` (or the HTTP route)
// archives the run and creates a new one at the same path.
function dropRuntime(runId: string): void {
  runtimes.delete(runId);
}

// A run file can be reached through more than one runId alias; this finds a
// runtime that is actively driving it so start/new-run can refuse to clobber.
function activeRuntimeForFile(file: string): RunRuntime | null {
  const target = resolve(file);
  for (const rt of runtimes.values()) {
    if (resolve(rt.file) !== target) continue;
    if (rt.runner?.isRunning || rt.runner?.isStopping || rt.starting) return rt;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

/** Validate, lock, snapshot settings and start a runner for one runtime. */
async function startRun(rt: RunRuntime, opts: StartOptions, automatic?: { killOrphansOnResume?: boolean }): Promise<StartResult> {
  if (rt.archived) {
    return { started: false, error: 'this run is archived (history) and cannot be started', code: 409 };
  }
  if (rt.runner?.isRunning || rt.runner?.isStopping || rt.starting) {
    return { started: false, error: 'this run is already in progress', code: 409 };
  }
  // Another runtime (a stale runId alias) may already be driving this same
  // file: acquiring the lock below would overwrite the live runner's lock and
  // leave the file unprotected.
  const busy = activeRuntimeForFile(rt.file);
  if (busy && busy !== rt) {
    return { started: false, error: `run ${busy.runId} is already in progress on this file`, code: 409 };
  }
  rt.starting = true;
  let lock: (() => void) | null = null;
  try {
    try {
      lock = acquireLock(rt.file, `serve run (${rt.runId})`, opts.force ?? false);
    } catch (err) {
      return { started: false, error: err instanceof Error ? err.message : String(err), code: 409 };
    }
    let run: Run;
    try {
      run = loadRun(rt.file);
    } catch (err) {
      lock();
      return { started: false, error: err instanceof Error ? err.message : String(err), code: 400 };
    }
    if (run.id !== rt.runId) {
      lock(); return { started: false, error: 'Run file now belongs to a different run', code: 409 };
    }
    const flow = run.flowState;
    if (automatic && (flow?.userStopped || flow?.quotaWait?.manual)) {
      lock(); return { started: false, error: 'Run is waiting for an explicit start', code: 409 };
    }
    const pendingAcceptance = flow?.acceptanceStatus === 'pending' && flow.completion?.required.length &&
      flow.completion.required.every(id => run.tasks[id]?.status === 'completed');
    if (automatic && !flow?.quotaWait && !Object.values(run.tasks).some(task => task.status === 'running') &&
        !pendingAcceptance && !flow?.checkpoints.some(check => check.outcome === 'running') &&
        !(flow?.implementationComplete && flow.review?.status === 'pending' &&
          flow.checkpoints.some(check => check.kind === 'final' && check.passed)) &&
        getReady(run).length === 0) {
      lock(); return { started: false, code: 204 };
    }
    if (opts.ids != null) {
      const unknown = opts.ids.filter((id) => !run.tasks[id]);
      if (unknown.length > 0) {
        lock();
        return { started: false, error: `unknown tasks: ${unknown.join(', ')}`, code: 400 };
      }
    }
    if (opts.concurrency !== undefined) {
      run.settings.concurrency = Math.min(64, Math.max(1, opts.concurrency));
    }
    if (opts.timeoutMs !== undefined) run.settings.timeoutMs = Math.max(0, opts.timeoutMs);
    if (opts.silenceMs !== undefined) run.settings.silenceMs = Math.max(0, opts.silenceMs);
    if (opts.maxAttempts !== undefined) run.settings.maxAttempts = Math.max(1, opts.maxAttempts);
    if (opts.onDepFailure !== undefined) run.settings.onDepFailure = opts.onDepFailure;
    if (opts.onGateBlocked !== undefined) run.settings.onGateBlocked = opts.onGateBlocked;
    if (opts.maxWallClockMs !== undefined) run.settings.maxWallClockMs = Math.max(0, opts.maxWallClockMs);
    if (opts.notifyCmd !== undefined) run.settings.notifyCmd = opts.notifyCmd;
    if (opts.model !== undefined) run.settings.model = opts.model;
    if (opts.variant !== undefined) run.settings.variant = opts.variant;
    if (opts.worktree !== undefined) run.settings.worktree = opts.worktree;
    if (opts.worktreePrepareCmd !== undefined) {
      run.settings.worktreePrepareCmd = opts.worktreePrepareCmd;
    }
    saveRun(run, rt.file);

    // Split the selection into runnable tasks and manual ones (no cmd and no
    // chain). Manuals are reported as skipped; only runnables form the scope.
    const candidates = opts.ids ?? Object.keys(run.tasks);
    const runnable = (id: string): boolean => Boolean(
      run.tasks[id].cmd || (run.tasks[id].harnessChain ?? run.settings.harnessChain ?? []).length,
    );
    const manual = candidates.filter(
      (id) => !runnable(id) && (run.tasks[id].status === 'pending' || run.tasks[id].status === 'ready'),
    );
    const scope = run.settings.executionProfile === 'flow3' ? candidates : candidates.filter(runnable);
    if (scope.length === 0) {
      lock();
      return {
        started: false,
        error:
          manual.length > 0
            ? `nothing to run: all selected tasks are manual (no cmd): ${manual.join(', ')}`
            : 'nothing to run: nothing selected',
        code: 400,
      };
    }

    rt.runner = new DagRunner(run, { file: rt.file, killOrphansOnResume: automatic?.killOrphansOnResume,
      persist: (state) => saveRun(state, rt.file) });
    rt.releaseLock = lock;
    rt.jobStartedAt = new Date().toISOString();
    rt.activeScope = scope;
    if (manual.length > 0 && run.settings.executionProfile !== 'flow3') {
      logEvent(run, 'note', null, `skipped ${manual.length} manual task(s) without cmd: ${manual.join(', ')}`);
    }
    // A runner that cannot even set up (no git repo for isolation, bad graph)
    // refuses synchronously and finishes instantly. Report that instead of
    // claiming the run started and leaving the UI looking idle.
    // The runner releases its lock and persists when it finishes; capture the
    // event count now to detect a synchronous setup refusal below.
    const eventsBefore = run.events.length;
    void rt.runner.start(run.settings.executionProfile === 'flow3' && opts.ids == null ? null : new Set(scope)).finally(() => {
      try { saveRun(run, rt.file); } finally {
        rt.releaseLock?.();
        rt.releaseLock = null;
      }
    });
    await sleepMs(60);
    if (!rt.runner.isRunning && rt.runner.result) {
      const refusal = run.events
        .slice(eventsBefore)
        .reverse()
        .find((e) => e.type === 'note' && e.message.startsWith('not starting:'));
      if (refusal) {
        rt.runner = null;
        rt.activeScope = null;
        return { started: false, error: refusal.message.replace(/^not starting:\s*/, ''), code: 409 };
      }
    }
    return { started: true, scope, skippedManual: manual };
  } catch (err) {
    if (lock && !rt.releaseLock) lock();
    return { started: false, error: err instanceof Error ? err.message : String(err), code: 500 };
  } finally {
    rt.starting = false;
  }
}

// A single API route: fixed method (or '*' for any) plus a path matcher.
type ApiHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  m: RegExpMatchArray,
) => Promise<void> | void;

interface ApiRoute {
  method: string;
  match: RegExp;
  handle: ApiHandler;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/** Start the hub or single-run server; returns once listening has begun. */
export function startServer(opts: ServeOptions): void {
  const basePort = opts.port ?? 8787;
  singleRunMode = Boolean(opts.file);

  const focusedFile = opts.file ? addProject(opts.file).file : undefined;
  if (focusedFile) {
    if (existsSync(focusedFile)) {
      try {
        defaultRunId = loadRun(focusedFile).id;
        rememberRuntime(defaultRunId, focusedFile, projectOf(focusedFile), false);
      } catch {
        defaultRunId = null;
      }
    }
  }

  const processStartedAt = Date.now();
  // A rebuild that only touches the server or a runner module must also warn:
  // statting just runner.js missed route/page changes shipped by those files.
  const watchedBuild = ['runner.js', 'server.js', 'store.js', 'flow3/runner.js']
    .map((name) => fileURLToPath(new URL(`./${name}`, import.meta.url)));
  const staleBuild = (): boolean =>
    watchedBuild.some((path) => {
      try {
        return statSync(path).mtimeMs > processStartedAt;
      } catch {
        return false;
      }
    });

  // -------------------------------------------------------------------------
  // API routes: /api/*
  // -------------------------------------------------------------------------

  // GET /api/projects (also /api/runs): every project with its runs.
  const listProjects: ApiHandler = (_req, res) => {
    const registry = loadRegistry();
    const projects = registry.projects.map((entry) => projectPayload(entry, runtimeFor));
    json(res, 200, { projects, singleRunMode, defaultRunId, port: listeningPort });
  };

  // GET/PATCH/DELETE /api/projects/:id: one project's payload or its metadata.
  const projectRoute: ApiHandler = async (req, res, _url, m) => {
    const id = m[1];
    const registry = loadRegistry();
    const entry = registry.projects.find((p) => projectId(p.file) === id);
    if (!entry) {
      json(res, 404, { error: `unknown project ${id}` });
      return;
    }
    if (req.method === 'GET') {
      const payload = projectPayload(entry, runtimeFor);
      let settings: unknown = null;
      const activeFile = activeRunFile(projectOf(entry.file));
      if (existsSync(activeFile)) {
        try {
          settings = loadRun(activeFile).settings;
        } catch {
          settings = null;
        }
      }
      json(res, 200, { project: payload, settings });
      return;
    }
    if (req.method === 'PATCH') {
      const body = parseBody(req, await readBody(req)) as { name?: string };
      const name = body.name?.trim();
      if (!name) {
        json(res, 400, { error: 'name is required' });
        return;
      }
      addProject(entry.file, name);
      json(res, 200, { project: projectPayload({ ...entry, name }, runtimeFor) });
      return;
    }
    if (req.method === 'DELETE') {
      const removed = removeProject(id);
      json(res, removed ? 200 : 404, removed ? { removed: id } : { error: `unknown project ${id}` });
      return;
    }
    json(res, 405, { error: `${req.method} not allowed` });
  };

  // GET /api/fs: the folder browser backing the add-project flow.
  const fsRoute: ApiHandler = (_req, res, url) => {
    const wanted = cleanPath(url.searchParams.get('dir') ?? '');
    const dir = wanted ? resolve(wanted) : homedir();
    let entries: { name: string; path: string; hasRun: boolean }[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({
          name: e.name,
          path: join(dir, e.name),
          hasRun: existsSync(join(dir, e.name, 'dag.run.json')),
        }))
        .sort((a, b) => Number(b.hasRun) - Number(a.hasRun) || a.name.localeCompare(b.name));
    } catch (err) {
      json(res, 400, {
        error: `cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const parent = dirname(dir);
    json(res, 200, {
      dir,
      parent: parent === dir ? null : parent,
      isProject: existsSync(join(dir, 'dag.run.json')),
      dirs: entries,
    });
  };

  // GET /api/context: what this hub process knows, for the page shell.
  const contextRoute: ApiHandler = (_req, res) => {
    json(res, 200, {
      singleRunMode,
      defaultRunId,
      runIds: [...runtimes.keys()],
      port: listeningPort,
      staleBuild: staleBuild(),
    });
  };

  // GET /api/models: the models the agent CLI offers.
  const modelsRoute: ApiHandler = async (_req, res, url) => {
    const { models, error } = await listAgentModels(url.searchParams.get('refresh') === '1');
    json(res, 200, { models, error, source: 'opencode models' });
  };

  // POST /api/projects: register a project (and give it a first run if none).
  const createProjectRoute: ApiHandler = async (req, res) => {
    const body = parseBody(req, await readBody(req)) as { dir?: string; name?: string };
    if (!body.dir) {
      json(res, 400, { error: 'dir is required' });
      return;
    }
    const entry = addProject(body.dir, body.name);
    const dir = projectOf(entry.file);
    if (!existsSync(activeRunFile(dir))) {
      startNewRun(dir, entry.name);
    }
    json(res, 200, {
      project: { projectId: projectId(entry.file), name: entry.name, dir },
      runs: listRuns(dir),
    });
  };

  // POST /api/runs/new: archive the active run and start a fresh one.
  const newRunRoute: ApiHandler = async (req, res) => {
    const body = parseBody(req, await readBody(req)) as { dir?: string; objective?: string };
    if (!body.dir) {
      json(res, 400, { error: 'dir is required' });
      return;
    }
    const entry = addProject(body.dir);
    const dir = projectOf(entry.file);
    const active = activeRunFile(dir);
    if (existsSync(active)) {
      // Archiving replaces the run file: doing that under a live runner
      // (this process's or another's) destroys both runs.
      const busy = activeRuntimeForFile(active);
      if (busy) {
        json(res, 409, { error: `run ${busy.runId} is in progress; stop it before starting a new one` });
        return;
      }
      try {
        assertNoForeignLock(active);
      } catch (err) {
        json(res, 409, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    const { run, archivedTo } = startNewRun(dir, body.objective ?? entry.name);
    // The archived run's cached runtime now points at the new file.
    for (const [id, rt] of runtimes) {
      if (resolve(rt.file) === resolve(active)) dropRuntime(id);
    }
    runtimeFor(run.id);
    json(res, 200, { runId: run.id, archivedTo, project: { name: entry.name, dir } });
  };

  // /api/runs/:runId/…: resolve the runtime, then delegate to handleRunRoute.
  const runApiRoute: ApiHandler = async (req, res, url, m) => {
    const runId = m[1];
    const rest = m[2] ?? '';
    const rt = runtimeFor(runId);
    if (!rt) {
      const dirs = ambiguousRunId(runId);
      if (dirs.length > 1) {
        json(res, 409, {
          error: `run id ${runId} exists in ${dirs.length} projects (${dirs.join(', ')}); ids are only unique per project`,
        });
        return;
      }
      json(res, 404, { error: `unknown run ${runId}` });
      return;
    }
    await handleRunRoute(req, res, url, rt, rest);
  };

  // Order matters: exact/static paths first, the param routes last.
  const apiRoutes: ApiRoute[] = [
    { method: 'GET', match: /^\/api\/(?:projects|runs)$/, handle: listProjects },
    { method: '*', match: /^\/api\/projects\/([^/]+)$/, handle: projectRoute },
    { method: 'GET', match: /^\/api\/fs$/, handle: fsRoute },
    { method: 'GET', match: /^\/api\/context$/, handle: contextRoute },
    { method: 'GET', match: /^\/api\/models$/, handle: modelsRoute },
    { method: 'POST', match: /^\/api\/projects$/, handle: createProjectRoute },
    { method: 'POST', match: /^\/api\/runs\/new$/, handle: newRunRoute },
    { method: '*', match: /^\/api\/runs\/([^/]+)(\/.*)?$/, handle: runApiRoute },
  ];

  // -------------------------------------------------------------------------
  // Pages
  // -------------------------------------------------------------------------

  // Pages are read from disk per request, but the routes were frozen when this
  // process started. If the code on disk is newer, this process would serve a
  // page whose API it does not implement (the page then hangs on "loading…"),
  // so say so instead.
  const page = async (res: ServerResponse, name: string): Promise<void> => {
    if (staleBuild()) {
      res.writeHead(503, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>DAG Orchestrator — restart needed</title>` +
          `<body style="background:#04070d;color:#d7f5ff;font:14px ui-monospace,Consolas,monospace;padding:40px">` +
          `<h1 style="color:#ffc400;font-size:16px;letter-spacing:.1em">THE HUB IS RUNNING OLDER CODE</h1>` +
          `<p>This process started before the code on disk changed, so it cannot serve the viewer.</p>` +
          `<p>Stop it and start it again:</p>` +
          `<pre style="background:#0b1220;border:1px solid #1e2a3f;padding:12px">dag serve</pre>` +
          `<p style="color:#6f9db4">(Single-run mode: <code>dag serve --file &lt;run file&gt;</code>)</p>` +
          `</body>`,
      );
      return;
    }
    const html = await readFile(join(here, '..', 'viewer', name), 'utf8');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(html);
  };

  // Serves an HTML page or the bundled vendor script; returns false when the
  // request is not a page route so the caller can fall through to 404.
  const pageRoute = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> => {
    if (req.method !== 'GET') return false;
    if (path === '/') {
      if (singleRunMode && defaultRunId) {
        res.writeHead(302, { location: `/r/${defaultRunId}` });
        res.end();
        return true;
      }
      await page(res, 'index.html');
      return true;
    }
    if (path.match(/^\/p\/[^/]+\/?$/)) {
      await page(res, 'project.html');
      return true;
    }
    if (path.match(/^\/r\/[^/]+\/?$/)) {
      await page(res, 'run.html');
      return true;
    }
    if (path === '/vendor/vis-network.min.js') {
      const js = await readFile(join(here, '..', 'viewer', 'vendor', 'vis-network.min.js'), 'utf8');
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(js);
      return true;
    }
    return false;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      // A localhost hub is still reachable from any page in the browser, so
      // reject cross-origin requests before they can mutate a run.
      const originError = checkOrigin(req, listeningPort);
      if (originError) {
        json(res, 403, { error: originError });
        return;
      }

      for (const route of apiRoutes) {
        if (route.method !== '*' && req.method !== route.method) continue;
        const m = path.match(route.match);
        if (!m) continue;
        await route.handle(req, res, url, m);
        return;
      }

      if (await pageRoute(req, res, path)) return;

      res.writeHead(404).end('not found');
    } catch (err) {
      const code = (err as { code?: number }).code ?? 500;
      if (code >= 500) {
        res.writeHead(500).end(err instanceof Error ? err.message : String(err));
        return;
      }
      json(res, code, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // -------------------------------------------------------------------------
  // Per-run routes: /api/runs/:runId/<rest>
  // -------------------------------------------------------------------------

  /** Dispatch a /api/runs/:runId sub-route against a resolved runtime. */
  async function handleRunRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    rt: RunRuntime,
    rest: string,
  ): Promise<void> {
    const file = rt.file;
    // Archived runs are read-only history.
    const guardArchived = (): boolean => {
      if (!rt.archived) return false;
      json(res, 409, { error: 'archived runs are read-only history' });
      return true;
    };
    // Reject mutations while another process holds the run file.
    const guardForeignLock = (): boolean => {
      try {
        assertNoForeignLock(file);
        return false;
      } catch (err) {
        json(res, 409, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    };
    // Mutations that would race the runner are refused; the caller supplies the
    // action-specific message.
    const guardIdle = (message: string): boolean => {
      if (!rt.runner?.isRunning) return false;
      json(res, 409, { error: message });
      return true;
    };

    type RunRoute = {
      method: string;
      match: RegExp;
      handle: (m: RegExpMatchArray) => Promise<void> | void;
    };

    // Full run state, plus the job and environment metadata the page needs.
    const getRun = (): void => {
      if (!existsSync(file)) {
        json(res, 404, { error: `no run file at ${file}` });
        return;
      }
      json(res, 200, {
        run: currentRun(rt),
        job: jobView(rt),
        meta: {
          file,
          port: listeningPort,
          runId: rt.runId,
          name: projectName(rt.projectDir),
          projectId: projectId(join(rt.projectDir, 'dag.run.json')),
          projectDir: rt.projectDir,
          archived: rt.archived,
        },
      });
    };

    // Polled summary; `since=<rev>` short-circuits with `unchanged: true`.
    const getSummary = (): void => {
      if (!existsSync(file)) {
        json(res, 409, { error: `no run file at ${file}`, missing: true });
        return;
      }
      const run = currentRun(rt);
      const since = Number(url.searchParams.get('since') ?? -1);
      const meta = {
        file,
        name: projectName(rt.projectDir),
        projectId: projectId(join(rt.projectDir, 'dag.run.json')),
        archived: rt.archived,
      };
      if (since === run.rev) {
        json(res, 200, { rev: run.rev, unchanged: true, ...meta, job: jobView(rt), staleBuild: staleBuild() });
        return;
      }
      json(res, 200, { ...summaryPayload(run), progress: flowProgress(run, !!rt.runner?.isRunning || !!foreignLock(rt.file)), ...meta, job: jobView(rt), staleBuild: staleBuild() });
    };

    const getDefinition = (): void => {
      if (!existsSync(file)) {
        json(res, 409, { error: 'no run file', missing: true });
        return;
      }
      json(res, 200, definitionPayload(currentRun(rt)));
    };

    const getFactory = (): void => {
      const dir = runPaths(file).factory;
      const controllerFile = join(dir, 'controller-v1.json');
      if (!existsSync(controllerFile)) {
        json(res, 404, { error: 'this run has no factory controller' });
        return;
      }
      const read = (name: string): unknown => {
        const path = join(dir, name);
        return existsSync(path) ? readJsonFileWithBackup<unknown>(path) : null;
      };
      json(res, 200, {
        controller: read('controller-v1.json'),
        report: read('review-report-v1.json'),
        coverage: read('risk-coverage-v1.json'),
        convergence: read('convergence-decision-v1.json'),
      });
    };

    // Incremental event tail: `since` is the last seq the client saw, and the
    // response is capped so a long-idle page cannot pull the whole history.
    const getEvents = (): void => {
      const since = Number(url.searchParams.get('since') ?? 0);
      const events = readEventTail(file).filter((e) => e.seq > since);
      json(res, 200, {
        events: events.slice(-500),
        latestSeq: events.length > 0 ? events[events.length - 1].seq : since,
      });
    };

    const startRunRoute = async (): Promise<void> => {
      const body = parseBody(req, await readBody(req)) as unknown as StartOptions;
      const result = await startRun(rt, body);
      json(res, result.started ? 200 : (result.code ?? 400), result);
    };

    const stopRunRoute = (): void => {
      if (!rt.runner?.isRunning) {
        json(res, 409, { error: 'no run in progress' });
        return;
      }
      if (!rt.runner.isStopping) void rt.runner.stop();
      json(res, 200, { stopping: true });
    };

    const archiveRoute = (): void => {
      // A run may be driven by a separate `dag run` process: only the lock
      // proves nothing else is writing the file we are about to rename.
      if (guardForeignLock()) return;
      if (guardIdle('stop the run before archiving it')) return;
      const target = archiveRun(rt.projectDir, rt.file);
      if (!target) {
        json(res, 400, { error: 'nothing to archive' });
        return;
      }
      runtimes.delete(rt.runId);
      json(res, 200, { archivedTo: target });
    };

    const retryRoute = async (): Promise<void> => {
      if (guardArchived()) return;
      if (guardIdle('stop the run before retrying tasks')) return;
      const body = parseBody(req, await readBody(req)) as { ids?: string[] | null; cascade?: boolean };
      if (guardForeignLock()) return;
      const touched = await mutate(
        file,
        (run) => {
          if (body.ids && body.ids.length > 0) {
            const out: string[] = [];
            for (const taskId of body.ids) out.push(...retryTask(run, taskId, body.cascade ?? false));
            return out;
          }
          return retryFailed(run, body.cascade ?? false);
        },
        'viewer retry',
      );
      json(res, 200, { retried: touched });
    };

    const skipBlockedRoute = async (): Promise<void> => {
      if (guardArchived()) return;
      if (guardIdle('stop the run before skipping tasks')) return;
      if (guardForeignLock()) return;
      const skipped = await mutate(file, (run) => [...skipBlocked(run), ...skipGated(run)], 'viewer skip');
      json(res, 200, { skipped });
    };

    const killOrphansRoute = async (): Promise<void> => {
      if (guardArchived()) return;
      if (guardIdle('stop the run before killing orphans')) return;
      if (guardForeignLock()) return;
      const killed = await mutate(file, (run) => killOrphans(run), 'viewer kill-orphans');
      json(res, 200, { killed });
    };

    const logsRoute = (taskId: string): void => {
      const attempts = attemptLogFiles(file, taskId);
      if (attempts.length === 0) {
        json(res, 404, { error: `no attempt logs for ${taskId}` });
        return;
      }
      const requested = url.searchParams.get('attempt');
      const attempt = requested ? Number(requested) : attempts[attempts.length - 1];
      json(res, 200, { attempts, attempt, content: readAttemptLog(file, taskId, attempt) });
    };

    // Project-scoped settings live on the run file, so the project page edits
    // them here rather than shipping a second settings store.
    const patchSettings = async (): Promise<void> => {
      if (guardArchived()) return;
      const body = parseBody(req, await readBody(req)) as Record<string, unknown>;
      const allowed = new Set([
        'concurrency',
        'model',
        'variant',
        'worktree',
        'worktreePrepareCmd',
        'finalReview',
        'finalReviewRounds',
        'finalReviewCmd',
        'flow3',
        'executionProfile',
        'failOnNonZeroExit',
        'notifyCmd',
        'maxAttempts',
        'timeoutMs',
        'silenceMs',
        'silenceAction',
        'onDepFailure',
        'onGateBlocked',
        'maxWallClockMs',
      ]);
      const unknown = Object.keys(body).filter((k) => !allowed.has(k));
      if (unknown.length > 0) {
        json(res, 400, { error: `cannot set: ${unknown.join(', ')}` });
        return;
      }
      // Keys are not values: "banana" for a concurrency and "typo" for an
      // isolation mode used to be accepted and persisted.
      const problems = validateSettingsPatch(body);
      if (problems.length > 0) {
        json(res, 400, { error: describeSettingsProblems(problems), problems });
        return;
      }
      if (guardIdle('stop the run before changing its settings')) return;
      if (guardForeignLock()) return;
      const settings = await mutate(
        file,
        (run) => {
          Object.assign(run.settings, body);
          return run.settings;
        },
        'viewer settings',
      );
      json(res, 200, { settings });
    };

    const getTask = (taskId: string): void => {
      const run = currentRun(rt);
      const task = run.tasks[taskId];
      if (!task) {
        json(res, 404, { error: `unknown task ${taskId}` });
        return;
      }
      json(res, 200, { task, display: deriveStatus(run, task) });
    };

    const postTask = async (taskId: string): Promise<void> => {
      if (guardArchived()) return;
      const active = rt.runner?.isRunning === true;
      if (active && rt.runner?.state.tasks[taskId]?.status === 'running') {
        json(res, 409, { error: `task ${taskId} is running; stop the run first` });
        return;
      }
      const body = parseBody(req, await readBody(req)) as {
        status?: Task['status'];
        result?: string | null;
        approved?: boolean | null;
        model?: string | null;
        variant?: string | null;
      };
      const apply = (run: Run): unknown => {
        const task = run.tasks[taskId];
        if (!task) throw new Error(`unknown task ${taskId}`);
        if (body.status) task.status = body.status;
        if (body.result !== undefined) task.result = body.result;
        if (body.approved !== undefined && task.gate) task.gate.approved = body.approved;
        if (body.model !== undefined) task.model = body.model;
        if (body.variant !== undefined) task.variant = body.variant;
        logEvent(run, 'edit', taskId, 'updated from viewer');
        return { id: taskId, status: task.status, display: deriveStatus(run, task) };
      };
      // While a run is active the authoritative state is the in-memory run;
      // editing on disk would be overwritten by the next runner persist.
      if (active && rt.runner) {
        json(res, 200, apply(rt.runner.state));
        saveRun(rt.runner.state, file);
      } else {
        if (guardForeignLock()) return;
        json(res, 200, await mutate(file, apply, 'viewer edit'));
      }
    };

    const runRoutes: RunRoute[] = [
      { method: 'GET', match: /^\/run$/, handle: getRun },
      { method: 'GET', match: /^\/summary$/, handle: getSummary },
      { method: 'GET', match: /^\/factory$/, handle: getFactory },
      { method: 'GET', match: /^\/definition$/, handle: getDefinition },
      { method: 'GET', match: /^\/events$/, handle: getEvents },
      { method: 'POST', match: /^\/run\/start$/, handle: startRunRoute },
      { method: 'POST', match: /^\/run\/stop$/, handle: stopRunRoute },
      { method: 'POST', match: /^\/archive$/, handle: archiveRoute },
      { method: 'POST', match: /^\/retry$/, handle: retryRoute },
      { method: 'POST', match: /^\/skip-blocked$/, handle: skipBlockedRoute },
      { method: 'POST', match: /^\/kill-orphans$/, handle: killOrphansRoute },
      { method: 'GET', match: /^\/logs\/([^/]+)$/, handle: (m) => logsRoute(m[1]) },
      { method: 'PATCH', match: /^\/settings$/, handle: patchSettings },
      { method: 'GET', match: /^\/tasks\/([^/]+)$/, handle: (m) => getTask(m[1]) },
      { method: 'POST', match: /^\/tasks\/([^/]+)$/, handle: (m) => postTask(m[1]) },
    ];

    for (const route of runRoutes) {
      if (route.method !== '*' && req.method !== route.method) continue;
      const m = rest.match(route.match);
      if (!m) continue;
      await route.handle(m);
      return;
    }

    json(res, 404, { error: `unknown route ${rest}` });
  }

  // -------------------------------------------------------------------------
  // Listen, shutdown, auto-resume
  // -------------------------------------------------------------------------

  let port = basePort;
  let attempts = 0;
  server.on('listening', () => {
    listeningPort = (server.address() as { port: number } | null)?.port ?? port;
    console.log(`DAG Orchestrator: http://localhost:${listeningPort}`);
    if (singleRunMode) {
      console.log(`run: ${defaultRunId ?? '(none)'} → ${opts.file}`);
    } else {
      const projects = loadRegistry().projects;
      console.log(
        projects.length === 0
          ? 'no projects registered yet; add one from the index page'
          : `projects: ${projects.map((p) => p.name).join(', ')}`,
      );
    }
    if (opts.open) openBrowser(`http://localhost:${listeningPort}`);
    if (opts.autoResume) void autoResumeAll();
  });
  // Walk the port up a few times so two hubs started together do not collide.
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && attempts < 10) {
      console.log(`port ${port} busy, trying ${port + 1}...`);
      port += 1;
      attempts += 1;
      server.listen(port, '127.0.0.1');
      return;
    }
    console.error(`failed to start server on port ${port}: ${err.message}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1');

  // Stop runners and release their locks before exiting so the run files are
  // left in a resumable state.
  const shutdown = (): void => {
    void (async () => {
      for (const rt of runtimes.values()) {
        try {
          if (rt.runner?.isRunning) await rt.runner.stop('shutdown');
        } finally {
          rt.releaseLock?.();
        }
      }
      process.exit(0);
    })();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  async function autoResumeAll(): Promise<void> {
    const files = focusedFile ? [focusedFile] : projectDirs().map(activeRunFile);
    for (const file of files) {
      if (!existsSync(file)) continue;
      const dir = projectOf(file);
      try {
        const saved = loadRun(file);
        if (opts.resumeRunId && saved.id !== opts.resumeRunId) {
          console.log(`auto-resume: ${projectName(dir)}: saved run was replaced; restart held`);
          continue;
        }
        const rt = runtimeFor(saved.id);
        if (!rt || resolve(rt.file) !== resolve(file)) continue;
        const result = await startRun(rt, { ids: null }, { killOrphansOnResume: opts.killOrphansOnResume });
        if (result.code === 204) continue;
        console.log(result.started
          ? `auto-resume: ${projectName(dir)}: running ${result.scope?.length ?? 0} task(s)`
          : `auto-resume: ${projectName(dir)}: not started (${result.error})`);
      } catch (err) {
        console.log(`auto-resume: ${projectName(dir)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** Ask every active runner to stop; used by in-process callers, not the CLI. */
export function stopServer(): void {
  void (async () => {
    for (const rt of runtimes.values()) await rt.runner?.stop('shutdown');
  })();
}
