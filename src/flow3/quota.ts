import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class QuotaUnavailable extends Error { }
export interface QuotaReading { remainingPercent: number; resetAt?: number; observedAt: number }
export type QuotaProbe = () => Promise<QuotaReading>;

// Only worker/harness failures can enter quota recovery. General HTTP 429,
// authentication, test output and transport errors are not confirmation.
export function quotaSignal(output: string): boolean {
  return /^(?:error:\s*)?(?:you(?:'ve| have) hit your usage limit\b|usage limit (?:exceeded|reached)\b|quota exhausted\b)/im.test(output)
    || /"code"\s*:\s*"(?:usage_limit_reached|insufficient_quota)"/.test(output);
}

function launchCodexQuota() {
  return spawn(process.platform === 'win32' ? 'codex.exe' : 'codex', ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
}

/** Reuse the transport for this run. Each probe still issues a fresh read. */
export function createCodexQuotaProbe(launch = launchCodexQuota): { read: QuotaProbe; close: () => void } {
  type Transport = ReturnType<typeof launchCodexQuota>;
  let connection: { child: Transport; lines: ReturnType<typeof createInterface>; ready: boolean } | undefined;
  let nextId = 2;
  const pending = new Map<number, { resolve: (reading: QuotaReading) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  const disconnect = (error: Error) => {
    const current = connection;
    connection = undefined;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
    if (current) {
      current.lines.close();
      current.child.stdin.end();
      current.child.kill();
    }
  };
  const send = (body: object) => connection!.child.stdin.write(JSON.stringify(body) + '\n');
  const request = (id: number) => send({ id, method: 'account/rateLimits/read', params: {} });

  function connect() {
    const child = launch();
    const lines = createInterface({ input: child.stdout });
    const current = { child, lines, ready: false };
    connection = current;
    const fail = (error: Error) => {
      if (connection === current) disconnect(error);
    };
    child.on('error', e => fail((e as NodeJS.ErrnoException).code === 'ENOENT' ? new QuotaUnavailable('Codex quota probe executable unavailable') : e));
    child.stdin.on('error', fail);
    child.on('close', () => fail(Error('Quota probe closed')));
    lines.on('line', line => {
      if (connection !== current) return;
      let m; try { m = JSON.parse(line); } catch { return; }
      if (!m || (m.id === 1 ? current.ready : !pending.has(m.id))) return;
      if (m.error) return fail(m.error.code === -32601 ? new QuotaUnavailable('Installed harness does not expose quota readings') : Error('Quota provider rejected usage request'));
      if (m.id === 1) {
        current.ready = true;
        send({ method: 'initialized', params: {} });
        for (const id of pending.keys()) request(id);
        return;
      }
      const b = m.result?.rateLimitsByLimitId?.codex ?? m.result?.rateLimits;
      const windows = [b?.primary, b?.secondary].filter(Boolean);
      if (!windows.length || windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100)) return fail(Error('Unavailable quota reading'));
      const limiting = windows.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
      const reply = pending.get(m.id)!;
      pending.delete(m.id);
      clearTimeout(reply.timer);
      reply.resolve({ remainingPercent: 100 - limiting.usedPercent, observedAt: Date.now(), resetAt: Number.isFinite(limiting.resetsAt) ? limiting.resetsAt * 1000 : undefined });
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'lightweight_dag', version: '1' } } });
  }

  return {
    read: () => new Promise((resolve, reject) => {
      if (!connection) connect();
      const id = nextId++;
      const timer = setTimeout(() => disconnect(Error('Quota probe timed out')), 10000);
      pending.set(id, { resolve, reject, timer });
      if (connection!.ready) request(id);
    }),
    close: () => disconnect(Error('Quota probe closed')),
  };
}
