// Fault-injection harness for observed-behavior tests.
//
// Runs one real DagRunner (classic or Flow 3) in a child process so a test can
// SIGKILL it at a precise point. All work is done by a deterministic stub
// executor except optional detached "agent" processes used for leak checks.
//
// Usage: node scripts/fault-harness.mjs <config.json>
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = new URL('../dist/', import.meta.url);
const load = async (file) => import(new URL(file, dist).href);
const { DagRunner } = await load('runner.js');
const { loadRun, saveRun } = await load('store.js');

const configPath = process.argv[2];
if (!configPath) throw new Error('config path required');
const config = JSON.parse(readFileSync(resolve(configPath), 'utf8'));
if (config.pauseStage) process.env.DAG_TEST_PAUSE = `${config.pauseStage}=${config.pauseRelease}`;
const repo = resolve(config.repo);
const file = resolve(config.file);
const logFile = join(config.logDir, 'executor.jsonl');

function record(entry) {
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
}

function marker(line) {
  // stdout is piped to the test, which uses these lines as pause points.
  process.stdout.write(line + '\n');
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

const executor = async (task, ctx, command) => {
  const cmd = command ?? task.cmd ?? '';
  const phase = ctx?.env?.DAG_PHASE ?? null;
  record({ event: 'start', task: task.id, cmd, phase, cwd: ctx?.cwd ?? null });
  if (cmd === 'resolve') {
    marker(`RESOLVER_ENTERED ${task.id}`);
    if (!existsSync(config.resolveFlag)) {
      // Deliberate hang: the test kills the orchestrator in this window.
      await new Promise(() => {});
    }
    const resolved = git(['checkout', '--ours', '--', config.conflictFile], ctx.cwd);
    if (resolved.status !== 0) throw new Error(`resolve checkout failed: ${resolved.stderr}`);
    const added = git(['add', '--', config.conflictFile], ctx.cwd);
    if (added.status !== 0) throw new Error(`resolve add failed: ${added.stderr}`);
    record({ event: 'resolved', task: task.id });
    return { exitCode: 0, output: 'resolved' };
  }

  if (cmd.startsWith('work-') || cmd === 'work') {
    if (ctx?.cwd) {
      writeFileSync(join(ctx.cwd, `${task.id}.txt`), `${task.id}\n`);
      if (config.sharedFile && config.conflictAware) {
        const target = join(ctx.cwd, config.sharedFile);
        const prior = existsSync(target) ? readFileSync(target, 'utf8') : '';
        const prompt = String(task.spec ?? '');
        const retry = /Previous failure:/.test(prompt) ? prompt.slice(prompt.indexOf('Previous failure:')) : null;
        const feedback = ctx?.lastRejection ?? retry;
        const redo = Boolean(feedback);
        if (redo && prior.trim()) appendFileSync(target, `${task.id}\n`);
        else writeFileSync(target, `${task.id}\n`);
        record({ event: 'conflict-aware', task: task.id, redo, feedback, prior });
      } else if (config.sharedFile) {
        writeFileSync(join(ctx.cwd, config.sharedFile), `${task.id}\n`);
      }
    }
    if (config.slow && !existsSync(config.fastFlag)) {
      const child = spawn(process.execPath, ['-e', `setTimeout(()=>{}, ${config.sleepMs ?? 60000})`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      if (child.pid) {
        writeFileSync(join(config.logDir, `pid-${task.id}.txt`), String(child.pid));
        ctx.setPid?.(child.pid, child);
        marker(`WORKER_STARTED ${task.id} ${child.pid}`);
      }
      await new Promise((done) => child.on('close', done));
    } else {
      marker(`WORKER_STARTED ${task.id} fast`);
      await sleep(config.workDelays?.[task.id] ?? config.workMs ?? 40);
    }
    record({ event: 'end', task: task.id, cmd, phase });
    return { exitCode: 0, output: 'ok' };
  }

  await sleep(config.checkMs ?? 20);
  record({ event: 'end', task: task.id, cmd, phase });
  return { exitCode: 0, output: 'ok' };
};

const run = loadRun(file);
if (config.mode === 'classic') run.settings.worktree = 'task';
if (config.profile) run.settings.executionProfile = config.profile;
if (config.probeIntegration) {
  const probe = git(['rev-parse', '--verify', 'MERGE_HEAD'], config.probeIntegration);
  marker(`STARTUP_MERGE_HEAD ${probe.status === 0}`);
}
const runner = new DagRunner(run, {
  cwd: repo,
  file,
  concurrency: config.concurrency ?? 1,
  persist: (state) => saveRun(state, file),
  executor,
  onEvent: (ev) => record({ event: 'dag', type: ev.type, task: ev.taskId ?? null, message: ev.message }),
});
record({ event: 'harness', mode: config.mode, runId: run.id });
await runner.start();
const result = runner.result;
record({ event: 'result', result });
marker(`HARNESS_RESULT ${JSON.stringify(result)}`);
