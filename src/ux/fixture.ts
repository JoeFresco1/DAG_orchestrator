/** The case-submission pilot fixture — specs/019-ux-journey-graph "Pilot fixture
 * requirements". A disposable, intentionally faultable web application: a
 * requester submits a case, a reviewer picks it up from an isolated session.
 * Deterministic by construction — fixed seeds, server-held state, no timing
 * dependencies — so replays and their evidence are reproducible.
 *
 * Fault modes (UXG-04 "fixture and fault mode"):
 *   none                          healthy behavior
 *   lose-first-response-after-save the first submit saves the case, then drops
 *                                 the response so the requester sees an
 *                                 uncertain state and can retry (PILOT-03)
 *   wrong-record-link             the matching queue row keeps its visible text
 *                                 but links to the decoy record (AC-03)
 *
 * Local test data only; never pointed at a real project or production service. */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type CaseSubmissionFaultMode = 'none' | 'lose-first-response-after-save' | 'wrong-record-link';

export interface CaseSubmissionSeed {
  /** Identifies the single intended submission across the initial action and any retries (PILOT-03). */
  submissionRef: string;
  /** The requester's drafted case title. */
  draftTitle: string;
  /** The decoy record: differs from the intended case in both record ID and title. */
  decoy: { id: string; title: string; submissionRef: string };
}

export interface CaseSubmissionFixtureOptions {
  faultMode?: CaseSubmissionFaultMode;
  seed?: Partial<CaseSubmissionSeed>;
  /** Omit these `data-ux` targets from the rendered pages to exercise missing-locator failure handling. */
  hiddenTargets?: string[];
  /** 0 (default) binds an ephemeral port. */
  port?: number;
  /** Artificial in-flight window for every submit response, so pending feedback is observable (default 300ms). */
  submitHoldMs?: number;
}

export interface CaseSubmissionFixture {
  url: string;
  seed: CaseSubmissionSeed;
  /** Content digest binding evidence to this fixture state and fault mode. */
  revision: string;
  faultMode: CaseSubmissionFaultMode;
  close(): Promise<void>;
}

interface CaseRecord {
  id: string;
  title: string;
  status: 'Submitted';
  submissionRef: string;
}

const html = (title: string, body: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>
${body}
</body>
</html>`;

const cookies = (request: IncomingMessage): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const header of request.headers.cookie ? [request.headers.cookie] : []) {
    for (const pair of header.split(';')) {
      const [name, ...rest] = pair.trim().split('=');
      if (name) out[name] = decodeURIComponent(rest.join('='));
    }
  }
  return out;
};

const respond = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(body);
};

/** Start the pilot fixture on its own HTTP server with deterministic seed state. */
export function startCaseSubmissionFixture(options: CaseSubmissionFixtureOptions = {}): Promise<CaseSubmissionFixture> {
  const faultMode = options.faultMode ?? 'none';
  const seed: CaseSubmissionSeed = {
    submissionRef: options.seed?.submissionRef ?? 'SUB-2026-001',
    draftTitle: options.seed?.draftTitle ?? 'Quarterly pension reconciliation',
    decoy: options.seed?.decoy ?? { id: 'CS-DECOY-900', title: 'Archive cleanup request', submissionRef: 'SUB-2026-900' },
  };
  const hidden = new Set(options.hiddenTargets ?? []);
  const submitHoldMs = options.submitHoldMs ?? 300;
  const intendedCaseId = `CS-${seed.submissionRef}`;
  const cases = new Map<string, CaseRecord>();
  cases.set(seed.decoy.id, { id: seed.decoy.id, title: seed.decoy.title, status: 'Submitted', submissionRef: seed.decoy.submissionRef });
  const requesterCase = new Map<string, string>();
  const submitAttempts = new Map<string, number>();
  let visitorSeq = 0;

  const element = (target: string, body: string): string => (hidden.has(target) ? '' : body);
  const caseForm = (sid: string): string => html('New case', `
  <h1>New case</h1>
  <form id="case-form">
    <label>Case title <input id="draft-title" data-ux="requester.draft-title" value="${seed.draftTitle}"></label>
    <button id="submit" type="submit">Submit case</button>
  </form>
  ${element('requester.submitting', `<p id="pending" data-ux="requester.submitting" hidden>Submitting your case…</p>`)}
  ${element('requester.uncertain-status', `<div id="uncertain" data-ux="requester.uncertain-status" hidden>
    <p>The result is uncertain. Your draft is retained.</p>
    ${element('requester.retry-control', `<button id="retry" data-ux="requester.retry-control" type="button">Retry submission</button>`)}
  </div>`)}
  <script>
    const form = document.getElementById('case-form');
    const pending = document.getElementById('pending');
    const uncertain = document.getElementById('uncertain');
    const retry = document.getElementById('retry');
    const draft = document.getElementById('draft-title');
    const submit = async () => {
      pending && (pending.hidden = false);
      uncertain && (uncertain.hidden = true);
      try {
        const res = await fetch('/submit', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'title=' + encodeURIComponent(draft.value) });
        if (res.ok) { location.href = '/status'; return; }
      } catch { /* response lost */ }
      pending && (pending.hidden = true);
      uncertain && (uncertain.hidden = false);
    };
    form && form.addEventListener('submit', (event) => { event.preventDefault(); void submit(); });
    retry && retry.addEventListener('click', () => { void submit(); });
    void ${JSON.stringify(sid).length};
  </script>`);

  const statusPage = (record: CaseRecord): string => html('Submission status', `
  <h1>Submission status</h1>
  ${element('requester.confirmation-case-id', `<p data-ux="requester.confirmation-case-id">${record.id}</p>`)}
  ${element('requester.confirmation-status', `<p data-ux="requester.confirmation-status">Submitted</p>`)}
  ${element('requester.next-step', `<p data-ux="requester.next-step">A reviewer will check your case.</p>`)}
  <a href="/">Start another case</a>`);

  const queuePage = (signedIn: boolean): string => html('Reviewer queue', signedIn ? `
  <h1>Reviewer queue</h1>
  <ul id="queue">
    ${[...cases.values()].map((record) => {
      // wrong-record-link keeps the visible row untouched and swaps only the link destination.
      const linkedId = faultMode === 'wrong-record-link' && record.submissionRef === seed.submissionRef ? seed.decoy.id : record.id;
      return `<li data-ux="queue-row" data-submission-ref="${record.submissionRef}" data-case-id="${record.id}">
        <a href="/case/${linkedId}" data-ux="queue-row-link">${record.title} — ${record.id} <span data-ux="queue-row-status">Submitted</span></a>
      </li>`;
    }).join('\n    ')}
  </ul>` : `
  <h1>Reviewer sign-in required</h1>
  <p data-ux="reviewer.signin-required">Sign in to review submitted cases.</p>
  <a href="/reviewer/signin">Reviewer sign-in</a>`);

  const caseDetail = (record: CaseRecord): string => html('Case detail', `
  <h1 data-ux="reviewer.detail-title">${record.title}</h1>
  ${element('reviewer.detail-case-id', `<p data-ux="reviewer.detail-case-id">${record.id}</p>`)}
  <p data-ux="reviewer.detail-status">${record.status}</p>`);

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const jar = cookies(request);
      if (request.method === 'GET' && url.pathname === '/') {
        const sid = jar.sid ?? `req-${++visitorSeq}`;
        respond(response, 200, caseForm(sid), { 'set-cookie': `sid=${sid}; Path=/` });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/submit') {
        const sid = jar.sid;
        if (!sid) { respond(response, 403, html('No session', '<p>Start at the case form first.</p>')); return; }
        const body = await new Promise<string>((resolveBody) => {
          let data = '';
          request.on('data', (chunk: Buffer) => { data += chunk; });
          request.on('end', () => { resolveBody(data); });
        });
        const title = decodeURIComponent((body.match(/(?:^|&)title=([^&]*)/) ?? [])[1] ?? '') || seed.draftTitle;
        const attempts = (submitAttempts.get(sid) ?? 0) + 1;
        submitAttempts.set(sid, attempts);
        if (!cases.has(intendedCaseId)) {
          cases.set(intendedCaseId, { id: intendedCaseId, title, status: 'Submitted', submissionRef: seed.submissionRef });
        }
        requesterCase.set(sid, intendedCaseId);
        if (faultMode === 'lose-first-response-after-save' && attempts === 1) {
          // The case is saved; the response is dropped so the requester sees uncertainty (PILOT-03).
          setTimeout(() => respond(response, 503, html('Response lost', '<p>The case could not be confirmed.</p>')), submitHoldMs);
          return;
        }
        setTimeout(() => respond(response, 200, html('Submitted', `<p>${intendedCaseId}</p>`)), submitHoldMs);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        const record = requesterCase.get(jar.sid ?? '');
        if (!record) { response.writeHead(302, { location: '/' }); response.end(); return; }
        respond(response, 200, statusPage(cases.get(record)!));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/reviewer/signin') {
        response.writeHead(302, { 'set-cookie': 'actor=reviewer; Path=/', location: '/queue' });
        response.end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/queue') {
        respond(response, 200, queuePage(jar.actor === 'reviewer'));
        return;
      }
      if (request.method === 'GET' && url.pathname.startsWith('/case/')) {
        if (jar.actor !== 'reviewer') { respond(response, 200, queuePage(false)); return; }
        const record = cases.get(url.pathname.slice('/case/'.length));
        if (!record) { respond(response, 404, html('Not found', '<p>No such case.</p>')); return; }
        respond(response, 200, caseDetail(record));
        return;
      }
      respond(response, 404, html('Not found', '<p>No such page.</p>'));
    })().catch((error) => {
      respond(response, 500, html('Fixture error', `<p>${String(error instanceof Error ? error.message : error)}</p>`));
    });
  });

  return new Promise((resolve) => {
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        seed,
        faultMode,
        revision: createHash('sha256').update(JSON.stringify({ fixture: 'case-submission', version: 1, faultMode, seed, hidden: [...hidden].sort() })).digest('hex'),
        close: () => new Promise<void>((resolveClose) => {
          server.close(() => { resolveClose(); });
          server.closeAllConnections?.();
        }),
      });
    });
  });
}
