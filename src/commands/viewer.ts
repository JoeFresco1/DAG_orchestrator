// Viewer/server lifecycle commands: `serve`, `launch`, `servers`.
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { cliEntryArgs, launchProject, projectEntriesFromArgs, pruneServers, stopServer } from '../launcher.js';
import { addProject, resolveRunFile } from '../registry.js';
import { startServer } from '../server.js';
import { countFlag, emit, flag, flagRequired, has } from '../cli-args.js';
import { loadRun } from '../store.js';

async function superviseServer(argv: string[]): Promise<void> {
  const file = resolveRunFile(flagRequired(argv, 'file'));
  const runId = loadRun(file).id;
  const args = argv.filter(arg => arg !== '--supervise');
  let child: ChildProcess | undefined;
  let stopping = false;
  const stop = (): void => {
    stopping = true;
    if (child?.connected) child.disconnect();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    for (let attempt = 0; !stopping; attempt++) {
      const options = attempt === 0 ? args : args.filter(arg => arg !== '--open');
      const server = spawn(process.execPath, [...cliEntryArgs(), 'serve', '--resume-run-id', runId, '--auto-resume', ...options],
        { windowsHide: true, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
      child = server;
      const exit = await new Promise<number | null>(resolve => {
        server.once('exit', resolve);
        server.once('error', error => { console.error(error.message); resolve(1); });
      });
      child = undefined;
      if (stopping || exit === 0) return;
      let reason: string | undefined;
      if (attempt >= 2) reason = 'restart limit reached';
      else if (loadRun(file).id !== runId) reason = 'saved run replaced';
      if (reason) {
        console.error(`Recovery supervisor stopped for ${runId}: ${reason}.`);
        process.exitCode = exit ?? 1;
        return;
      }
      console.error(`Recovery supervisor: restarting ${runId} after the runner exited (${attempt + 1}/2).`);
      await delay(500 * (attempt + 1));
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// `serve` runs the web viewer in the foreground. With --file it serves one run;
// without it, hub mode serves every registered project from the registry
// (never an implicit ./dag.run.json).
export function serveCmd(argv: string[]): Promise<void> {
  if (has(argv, 'supervise')) return superviseServer(argv);
  const resumeRunId = flag(argv, 'resume-run-id');
  startServer({
    file: flag(argv, 'file'),
    port: countFlag(argv, 'port', 1) ?? 8787,
    autoResume: has(argv, 'auto-resume'),
    killOrphansOnResume: has(argv, 'kill-orphans') || !has(argv, 'keep-orphans'),
    resumeRunId,
    open: has(argv, 'open'),
  });
  if (resumeRunId && process.send) {
    const shutdown = () => process.emit('SIGTERM', 'SIGTERM');
    if (process.connected) process.once('disconnect', shutdown);
    else shutdown();
    process.channel?.unref();
  }
  // Never resolves: the HTTP server keeps the process alive.
  return new Promise(() => {});
}

// One server per project, each on its own stable port, so every project gets
// its own browser window and nothing is shared.
export async function launchCmd(argv: string[]): Promise<void> {
  const dirs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) dirs.push(argv[i + 1]);
  }
  const entries = projectEntriesFromArgs(dirs, has(argv, 'all'));
  if (entries.length === 0) {
    console.log('no projects selected; use --all or --dir <folder> (repeatable)');
    console.log('tip: register one first with: dag projects add --dir C:\\path\\to\\project');
    process.exitCode = 1;
    return;
  }
  const results: Awaited<ReturnType<typeof launchProject>>[] = [];
  for (const entry of entries) {
    const result = await launchProject(entry, {
      open: has(argv, 'open'),
      autoResume: has(argv, 'auto-resume'),
      killOrphans: has(argv, 'kill-orphans'),
      extraArgs: argv.filter(arg => arg === '--supervise' || arg === '--keep-orphans'),
    });
    if (result.alreadyRunning && has(argv, 'supervise')) {
      console.error(`${entry.name}: supervision is configured when a viewer first starts.`);
    }
    results.push(result);
  }
  emit(argv, results, () =>
    results
      .map(
        (r) =>
          `${r.alreadyRunning ? 'running' : 'started'}  ${r.entry.name}\t${r.url}\t${r.entry.file}`,
      )
      .join('\n'),
  );
}

// `servers` lists the background viewers, or stops them with --stop.
export function serversCmd(argv: string[]): void {
  if (has(argv, 'stop')) {
    const dirs: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--dir' && argv[i + 1]) dirs.push(argv[i + 1]);
    }
    // --all stops everything recorded; --dir resolves each folder to its
    // project entry so we stop the right run file.
    const targets = has(argv, 'all')
      ? pruneServers().map((s) => ({ name: s.name, file: s.file }))
      : dirs.map((d) => {
          const entry = addProject(d);
          return { name: entry.name, file: entry.file };
        });
    if (targets.length === 0) {
      console.log('no servers recorded; use --all or --dir <folder>');
      return;
    }
    const rows = targets.map((t) => ({ name: t.name, ...stopServer(t.file) }));
    emit(argv, rows, () =>
      rows
        .map((r) =>
          r.pid === null
            ? `not running\t${r.name}`
            : r.stopped
              ? `stopped\t${r.name}\tpid ${r.pid}`
              : `still alive\t${r.name}\tpid ${r.pid}`,
        )
        .join('\n'),
    );
    return;
  }
  const alive = pruneServers();
  const rows = alive.map((s) => ({
    ...s,
    url: `http://localhost:${s.port}`,
    alive: true,
  }));
  emit(argv, rows, () =>
    rows.length === 0
      ? 'no servers running; start them with: dag launch --all --open'
      : rows.map((r) => `${r.name}\t${r.url}\tpid ${r.pid}\t${r.file}`).join('\n'),
  );
}
