// Fix 2: `dag resume` reaps recorded orphan pids by default, with the same
// --keep-orphans opt-out as `dag run` (the CLI help already promised this).
// Behavior-level asserts on real sleeper processes so the tests survive the
// later orphan-ledger rewrite (Fix 5).
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { addTask, killPid, loadRun, newRun, recordOrphan, saveRun } from './store.js';
import { resumeCmd } from './commands/run.js';
import { tempDir } from './test-helpers.js';

function orphanSleeper(): { pid: number; child: ChildProcess } {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  return { pid: child.pid!, child };
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function settlesDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return !alive(pid);
}

async function crashedRunWithOrphan(): Promise<{ file: string; pid: number; child: ChildProcess }> {
  const dir = tempDir();
  const run = newRun('resume-orphans');
  const task = addTask(run, { title: 'interrupted', spec: '', cmd: 'work' });
  const { pid, child } = orphanSleeper();
  task.status = 'running';
  task.pid = pid;
  task.startedAt = new Date().toISOString();
  const file = join(dir, 'run.json');
  saveRun(run, file);
  try {
    recordOrphan(run, pid, 'task', task.id, child);
    saveRun(run, file);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const saved = loadRun(file);
      const entry = saved.orphanLedger.find((candidate) => candidate.pid === pid);
      if (entry?.identitySource === 'spawn' && entry.startTime) return { file, pid, child };
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.fail(`timed out waiting for durable spawn identity for orphan pid ${pid}`);
  } catch (error) {
    if (alive(pid)) killPid(pid);
    throw error;
  }
}

test('dag resume reaps recorded orphans by default', async () => {
  const { file, pid } = await crashedRunWithOrphan();
  try {
    resumeCmd(['--file', file]);
    assert.equal(await settlesDead(pid), true, 'default resume kills the recorded orphan');
  } finally {
    if (alive(pid)) killPid(pid);
  }
});

test('dag resume --keep-orphans leaves the orphans alone', async () => {
  const { file, pid } = await crashedRunWithOrphan();
  try {
    resumeCmd(['--file', file, '--keep-orphans']);
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(alive(pid), true, '--keep-orphans must not kill the recorded orphan');
  } finally {
    if (alive(pid)) killPid(pid);
  }
});
