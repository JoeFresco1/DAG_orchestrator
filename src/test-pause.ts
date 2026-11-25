// Test-only pause points for fault injection. Completely inert unless
// DAG_TEST_PAUSE is set. Format: "<stage>=<release-file>". The stage prints a
// marker and waits for the release file to appear. Production runs never set
// this variable.
import { existsSync } from 'node:fs';

export async function testPause(stage: string): Promise<void> {
  const spec = process.env.DAG_TEST_PAUSE;
  if (!spec) return;
  const separator = spec.indexOf('=');
  if (separator < 0) return;
  const wanted = spec.slice(0, separator);
  if (wanted !== stage) return;
  const release = spec.slice(separator + 1);
  if (!release) return;
  process.stdout.write(`DAG_TEST_PAUSE ${stage}\n`);
  while (!existsSync(release)) await new Promise((done) => setTimeout(done, 20));
}
