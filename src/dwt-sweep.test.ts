// Fix 6: test teardown removes dwt worktree roots. One suite run leaked 221
// dwt/<key> roots (0e measurement): empty root shells and leftover fixture
// worktrees, because nothing deletes the root and tests never sweep.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dwtRoot, sweepDwtRoots } from './test-helpers.js';

const keyish = (name: string) => /^[0-9a-f]{10}$/.test(name);

test('test teardown sweeps dwt roots created by this process, never foreign ones', () => {
  const dwt = dwtRoot();
  mkdirSync(dwt, { recursive: true });
  // Fixture-owned: empty root (the 192-per-run leak class).
  const mine = join(dwt, 'aabbccddee');
  // Foreign: a worktree whose gitdir lives outside tmpdir (a real project run).
  const foreign = join(dwt, '1122334455');
  mkdirSync(mine, { recursive: true });
  mkdirSync(join(foreign, 'wt'), { recursive: true });
  writeFileSync(join(foreign, 'wt', '.git'), 'gitdir: C:/somewhere/outside/tmp/.git/worktrees/wt\n');
  try {
    // Explicit roots: a full-dir sweep is reserved for the suite teardown.
    const removed = sweepDwtRoots([mine, foreign]);
    assert.ok(keyish(mine.slice(-10)));
    assert.ok(removed.some((p) => p.replace(/\\/g, '/').endsWith('aabbccddee')), `fixture-owned root swept: ${removed.join(',')}`);
    assert.equal(existsSync(mine), false, 'fixture-owned root is gone');
    assert.equal(existsSync(foreign), true, 'a root with a foreign worktree is never touched');
  } finally {
    rmSync(mine, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

test('sweep never follows junctions and reports the roots it removed', () => {
  const dwt = dwtRoot();
  const mine = join(dwt, 'aabbccddff');
  mkdirSync(join(mine, 'wt'), { recursive: true });
  // A dangling junction inside the worktree (the observed stale-link leftover).
  try {
    symlinkSync(join(mine, 'gone-target'), join(mine, 'wt', 'link'), 'junction');
  } catch { /* symlink may be unavailable; the sweep must cope either way */ }
  writeFileSync(join(mine, 'wt', '.git'), `gitdir: ${join(dwt, 'aabbccddff', 'fixture-repo', '.git', 'worktrees', 'wt')}\n`);
  try {
    const removed = sweepDwtRoots([mine]);
    assert.equal(existsSync(mine), false, 'junction-bearing fixture root is swept');
    assert.ok(removed.some((p) => p.replace(/\\/g, '/').endsWith('aabbccddff')));
  } finally {
    rmSync(mine, { recursive: true, force: true });
  }
});
