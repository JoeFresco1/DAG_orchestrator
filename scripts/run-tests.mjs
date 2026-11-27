// Enumerate explicitly so Windows and Node 20 run the same complete suite.
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

function tests(directory, suffix) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? tests(path, suffix) : entry.name.endsWith(suffix) ? [path] : [];
  });
}
// TypeScript leaves old emitted files behind when a source test is removed.
// Derive the suite from current source so those stale artifacts cannot execute.
const compiled = tests('src', '.test.ts').sort().map(source =>
  join('dist', relative('src', source).replace(/\.ts$/, '.js')));
const missing = compiled.filter(path => !existsSync(path));
if (missing.length > 0) {
  throw new Error(`Missing compiled tests; rebuild before testing: ${missing.join(', ')}`);
}
if (compiled.length === 0) throw new Error('No source tests found');
const result = spawnSync(process.execPath, ['--test', ...compiled], { stdio: 'inherit', windowsHide: true });
if (result.error) console.error(result.error.message);

// The reliability controller and the diagnostics subsystem are shipped as
// plain-ESM sources under scripts/ (they have no TypeScript counterpart), so
// src/*.test.ts can never cover them. Enumerate their own suites too; they are
// dynamically imported by shipped CLI commands (`dag reliable`, `dag diagnose`).
function scriptTests(directory, suffix) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? scriptTests(path, suffix) : entry.name.endsWith(suffix) ? [path] : [];
  });
}
const suites = scriptTests('scripts', '.test.mjs').sort();
if (suites.length === 0) throw new Error('No script-level tests found');
// Second process so these heavy, process-spawning suites never interleave with
// the compiled suite (they manage locks, ports and process trees of their own).
const second = spawnSync(process.execPath, ['--test', ...suites], { stdio: 'inherit', windowsHide: true });
if (second.error) console.error(second.error.message);

// Test teardown: sweep the dwt worktree roots this run created (Fix 6). The
// sweep is ownership-checked and never touches roots belonging to other runs.
try {
  const { sweepDwtRoots } = await import(new URL('../dist/test-helpers.js', import.meta.url));
  const removed = sweepDwtRoots();
  if (removed.length > 0) console.log(`teardown: removed ${removed.length} dwt worktree root(s)`);
} catch (err) {
  console.error(`teardown sweep failed: ${err instanceof Error ? err.message : err}`);
}

const code = (run) => (run.status === null ? (run.error ? 1 : 0) : run.status);
const firstCode = code(result), secondCode = code(second);
process.exitCode = firstCode === 0 ? secondCode : firstCode;
