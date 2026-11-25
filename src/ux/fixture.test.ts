/** Fixture-level tests for the case-submission pilot app: submit flow, fault
 * modes, decoy seeding, reviewer sign-in and per-session state isolation,
 * all over plain HTTP with deterministic seeds. No browser required. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCaseSubmissionFixture, type CaseSubmissionFixture } from './fixture.js';

/** Minimal cookie jar so each simulated visitor is its own session. */
class Jar {
  private store = new Map<string, string>();
  capture(response: Response): void {
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(';');
      const [name, ...rest] = pair.split('=');
      if (name) this.store.set(name.trim(), decodeURIComponent(rest.join('=')));
    }
  }
  header(): string {
    return [...this.store].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; ');
  }
}

async function get(url: string, jar: Jar): Promise<Response> {
  let target = url;
  // Follow redirects manually so the jar's cookies ride every hop: a signed-in
  // session must present its identity on the redirected request itself.
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(target, { headers: { cookie: jar.header() }, redirect: 'manual' });
    jar.capture(response);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location) {
        target = new URL(location, target).toString();
        continue;
      }
    }
    return response;
  }
  throw new Error('too many redirects');
}

async function post(url: string, jar: Jar, body: string): Promise<Response> {
  const response = await fetch(url, { method: 'POST', headers: { cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' }, body, redirect: 'follow' });
  jar.capture(response);
  return response;
}

async function withFixture(faultMode: 'none' | 'lose-first-response-after-save' | 'wrong-record-link', run: (fixture: CaseSubmissionFixture) => Promise<void>): Promise<void> {
  const fixture = await startCaseSubmissionFixture({ faultMode, submitHoldMs: 10 });
  try {
    await run(fixture);
  } finally {
    await fixture.close();
  }
}

test('a submit reaches a durable confirmation that survives reload', async () => {
  await withFixture('none', async (fixture) => {
    const requester = new Jar();
    const form = await get(`${fixture.url}/`, requester);
    assert.match(await form.text(), /data-ux="requester\.draft-title"/);
    const first = await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    assert.equal(first.status, 200);
    const status = await get(`${fixture.url}/status`, requester);
    const body = await status.text();
    const caseId = `CS-${fixture.seed.submissionRef}`;
    assert.match(body, new RegExp(`data-ux="requester\.confirmation-case-id">${caseId}<`));
    assert.match(body, /data-ux="requester\.confirmation-status">Submitted</);
    assert.match(body, /data-ux="requester\.next-step">A reviewer will check your case\.</);
    const reloaded = await get(`${fixture.url}/status`, requester);
    assert.match(await reloaded.text(), new RegExp(caseId));
  });
});

test('the lost-response fault saves the case and a retry reuses the same record', async () => {
  await withFixture('lose-first-response-after-save', async (fixture) => {
    const requester = new Jar();
    await get(`${fixture.url}/`, requester);
    const first = await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    assert.equal(first.status, 503, 'the first response is dropped after the save');
    const statusEarly = await get(`${fixture.url}/status`, requester);
    assert.match(await statusEarly.text(), new RegExp(`CS-${fixture.seed.submissionRef}`), 'the case is saved even though the response was lost');
    const retry = await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    assert.equal(retry.status, 200, 'the retry reaches a durable confirmation');
    const status = await get(`${fixture.url}/status`, requester);
    assert.match(await status.text(), new RegExp(`CS-${fixture.seed.submissionRef}`), 'the retry confirms the same record');
  });
});

test('the queue requires the reviewer session and shows the seeded decoy alongside the case', async () => {
  await withFixture('none', async (fixture) => {
    const requester = new Jar();
    await get(`${fixture.url}/`, requester);
    await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    const unsigned = await get(`${fixture.url}/queue`, new Jar());
    const unsignedBody = await unsigned.text();
    assert.match(unsignedBody, /Reviewer sign-in required/);
    assert.doesNotMatch(unsignedBody, /queue-row/);
    const reviewer = new Jar();
    await get(`${fixture.url}/reviewer/signin`, reviewer);
    const queue = await get(`${fixture.url}/queue`, reviewer);
    const body = await queue.text();
    assert.match(body, new RegExp(`data-submission-ref="${fixture.seed.submissionRef}"`));
    assert.match(body, new RegExp(`data-submission-ref="${fixture.seed.decoy.submissionRef}"`));
    assert.match(body, new RegExp(fixture.seed.decoy.title));
    assert.notEqual(fixture.seed.decoy.id, `CS-${fixture.seed.submissionRef}`);
    assert.notEqual(fixture.seed.decoy.title, fixture.seed.draftTitle);
    const detail = await get(`${fixture.url}/case/${fixture.seed.decoy.id}`, reviewer);
    assert.match(await detail.text(), new RegExp(`data-ux="reviewer\.detail-case-id">${fixture.seed.decoy.id}<`));
  });
});

test('the wrong-record-link fault keeps the visible row but swaps the link destination', async () => {
  await withFixture('wrong-record-link', async (fixture) => {
    const requester = new Jar();
    await get(`${fixture.url}/`, requester);
    await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    const reviewer = new Jar();
    await get(`${fixture.url}/reviewer/signin`, reviewer);
    const queue = await get(`${fixture.url}/queue`, reviewer);
    const body = await queue.text();
    const row = body.match(new RegExp(`<li data-ux="queue-row" data-submission-ref="${fixture.seed.submissionRef}" data-case-id="([^"]+)">[\\s\\S]*?href="(/case/[^"]+)"`));
    assert.ok(row, 'the matching queue row is present');
    const [, rowCaseId, href] = row!;
    assert.equal(rowCaseId, `CS-${fixture.seed.submissionRef}`, 'the visible row still names the right record');
    assert.equal(href, `/case/${fixture.seed.decoy.id}`, 'the link destination is the decoy record');
  });
});

test('requester state is per session: another requester sees no saved case', async () => {
  await withFixture('none', async (fixture) => {
    const first = new Jar();
    await get(`${fixture.url}/`, first);
    await post(`${fixture.url}/submit`, first, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    const second = new Jar();
    const status = await get(`${fixture.url}/status`, second);
    assert.ok(status.url.endsWith('/'), 'a different requester session is redirected away from any saved case');
  });
});

test('hidden targets are omitted from the rendered page', async () => {
  const fixture = await startCaseSubmissionFixture({ faultMode: 'none', hiddenTargets: ['requester.confirmation-case-id'], submitHoldMs: 10 });
  try {
    const requester = new Jar();
    await get(`${fixture.url}/`, requester);
    await post(`${fixture.url}/submit`, requester, `title=${encodeURIComponent(fixture.seed.draftTitle)}`);
    const status = await get(`${fixture.url}/status`, requester);
    const body = await status.text();
    assert.doesNotMatch(body, /confirmation-case-id/);
    assert.match(body, /confirmation-status/);
  } finally {
    await fixture.close();
  }
});

test('the fixture revision digest binds the fault mode and seed state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'uxf-'));
  writeFileSync(join(root, 'unused'), '');
  const a = await startCaseSubmissionFixture({ faultMode: 'none', submitHoldMs: 1 });
  const b = await startCaseSubmissionFixture({ faultMode: 'none', submitHoldMs: 1 });
  const c = await startCaseSubmissionFixture({ faultMode: 'wrong-record-link', submitHoldMs: 1 });
  try {
    assert.equal(a.revision, b.revision, 'same fault mode and seed seal to the same revision');
    assert.notEqual(a.revision, c.revision, 'a different fault mode is a different revision');
  } finally {
    await Promise.all([a.close(), b.close(), c.close()]);
  }
});
