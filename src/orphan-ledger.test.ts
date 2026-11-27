// Fix 5: orphan ledger — pid + process start time persisted in a run-level
// list; BOTH validated before any kill; cleared on confirmed death; orphans
// kept by --keep-orphans stay reapable via `dag kill-orphans`. Never kill on
// pid alone (Windows recycles pids quickly).
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  addTask,
  killOrphans,
  killPid,
  loadRun,
  newRun,
  orphanedPids,
  processStartTime,
  recoverInterrupted,
  recordOrphan,
  saveRun,
} from './store.js';
import { tempDir } from './test-helpers.js';

function sleeper(): { pid: number; child: ChildProcess } {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  return { pid: child.pid!, child };
}
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function crashedRun(): { run: ReturnType<typeof newRun>; file: string; pid: number; taskId: string } {
  const dir = tempDir();
  const run = newRun('orphan-ledger');
  const task = addTask(run, { title: 'interrupted', spec: '', cmd: 'work' });
  const { pid } = sleeper();
  task.status = 'running';
  task.pid = pid;
  task.startedAt = new Date().toISOString();
  const file = join(dir, 'run.json');
  saveRun(run, file);
  return { run, file, pid, taskId: task.id };
}

test('orphan ledger persists pid + start time and killOrphans kills only validated entries', async () => {
  const dir = tempDir();
  const file = join(dir, 'run.json');
  const run = newRun('ledger');
  const { pid } = sleeper();
  try {
    recordOrphan(run, pid, 'task', 'task_x');
    const entry = run.orphanLedger.find((e) => e.pid === pid);
    assert.ok(entry, 'recorded in the run-level ledger');
    const settle = Date.now() + 5_000;
    while (Date.now() < settle && !entry!.startTime) await new Promise((done) => setTimeout(done, 100));
    assert.ok(entry!.startTime, 'process start time is captured shortly after record');
    assert.ok(processStartTime(pid), 'start time is queryable while alive');
    saveRun(run, file);
    const reloaded = loadRun(file);
    assert.ok(reloaded.orphanLedger.some((e) => e.pid === pid), 'ledger persists across save/load');
    const killed = killOrphans(reloaded);
    assert.equal(killed.find((k) => k.pid === pid)?.killed, true, 'validated orphan is reaped');
    assert.equal(alive(pid), false);
    assert.equal(reloaded.orphanLedger.some((e) => e.pid === pid), false, 'cleared on confirmed death');
  } finally {
    if (alive(pid)) killPid(pid);
  }
});

test('a recycled pid with a different start time is never killed', async () => {
  const run = newRun('recycle');
  const { pid } = sleeper();
  try {
    recordOrphan(run, pid, 'task', 'task_x');
    run.orphanLedger.find((e) => e.pid === pid)!.startTime = '1'; // simulate recycling
    const killed = killOrphans(run);
    assert.equal(alive(pid), true, 'innocent process that reused the pid survives');
    assert.equal(killed.find((k) => k.pid === pid)?.killed, false);
    assert.equal(run.orphanLedger.some((e) => e.pid === pid), false, 'stale entry cleared as confirmed dead');
  } finally {
    killPid(pid);
  }
});

test('legacy task pids are backfilled into the ledger at recovery and reaped', async () => {
  const { file, pid, taskId } = crashedRun();
  try {
    const reloaded = loadRun(file);
    const recovery = recoverInterrupted(reloaded);
    assert.deepEqual(recovery.orphanPids, [pid], 'recovery still reports the pid');
    assert.equal(reloaded.tasks[taskId].pid, null, 'task pid is still cleared');
    assert.ok(reloaded.orphanLedger.some((e) => e.pid === pid), 'pid is not forgotten: it lives in the ledger');
    const killed = killOrphans(reloaded);
    assert.equal(killed.find((k) => k.pid === pid)?.killed, true);
    assert.equal(alive(pid), false);
  } finally {
    if (alive(pid)) killPid(pid);
  }
});

test('kept orphans stay in the ledger and are reapable by a later kill-orphans', async () => {
  const { file, pid } = crashedRun();
  try {
    const reloaded = loadRun(file);
    recoverInterrupted(reloaded); // the keep-orphans resume collects but does not kill
    saveRun(reloaded, file);
    assert.equal(alive(pid), true, 'orphan survives the keep-orphans resume');
    const later = loadRun(file);
    assert.ok(later.orphanLedger.some((e) => e.pid === pid), 'pid + start time still recorded');
    const killed = killOrphans(later);
    assert.equal(killed.find((k) => k.pid === pid)?.killed, true, 'later dag kill-orphans reaps it');
  } finally {
    if (alive(pid)) killPid(pid);
  }
});

test('a dead entry is reported not found and cleared on confirmed death', async () => {
  const run = newRun('dead');
  const { pid } = sleeper();
  recordOrphan(run, pid, 'task', 'task_x');
  killPid(pid);
  const killed = killOrphans(run);
  assert.equal(killed.find((k) => k.pid === pid)?.killed, false, 'reported not found');
  assert.equal(run.orphanLedger.length, 0, 'cleared on confirmed death');
  assert.deepEqual(orphanedPids(run), [], 'listing is clear too');
});
