/** The case-submission pilot adapter — specs/019-ux-journey-graph UXG-04.
 * Implements the graph's named bindings and observation targets against the
 * pilot fixture through real Chromium sessions. This is the "versioned preview
 * adapter": it resolves bindings, targets and profiles; the journey itself
 * (order, assertions, captures, handoffs) comes from the sealed plan. */
import { UxAdapterError, type UxAdapter, type UxCaseContext, type UxSession } from './replay.js';
import { UxBrowserPool, UxBrowserSession, type UxBrowserProfile } from './browser.js';

/** Participant profiles pin viewport and input mode for release one (UXG-04). */
export const PILOT_PROFILES: Record<string, UxBrowserProfile> = {
  'desktop-requester': { viewport: { width: 1280, height: 720 } },
  'phone-requester': { viewport: { width: 390, height: 844 } },
  'desktop-reviewer': { viewport: { width: 1280, height: 720 } },
};

const QUEUE_ROW = (submissionRef: string): string => `li[data-ux="queue-row"][data-submission-ref="${submissionRef}"]`;

export interface PilotAdapterOptions {
  fixtureUrl: string;
  pool: UxBrowserPool;
  profiles?: Record<string, UxBrowserProfile>;
}

/** The queue holds the seeded decoy as well; only the submission's own reference matches (PILOT-02). */
const matchingRow = (context: UxCaseContext): string => {
  const ref = context.fixture.submissionRef;
  if (!ref) throw new UxAdapterError('the case context provides no seeded submissionRef to find the queue entry', 'replay');
  return QUEUE_ROW(ref);
};

const bindings: Record<string, (session: UxBrowserSession, context: UxCaseContext) => Promise<void>> = {
  'requester.fill-and-submit': async (session, context) => {
    await session.goto('/');
    await session.fill('requester.draft-title', context.fixture.draftTitle ?? '');
    await session.click('#submit', { selector: true });
    // Pending feedback is in flight while the submission is on its way (PILOT-01).
    await session.waitForVisible('requester.submitting');
  },
  'requester.response-lost': async (session) => {
    await session.waitForVisible('requester.uncertain-status');
  },
  'requester.retry': async (session) => {
    await session.click('requester.retry-control');
    await session.waitForVisible('requester.submitting');
  },
  'requester.confirmation-ready': async (session) => {
    await session.waitForVisible('requester.confirmation-case-id');
  },
  'requester.reload-confirmation': async (session) => {
    // A real reload: persistence must come from the server, not the open page (PILOT-01).
    await session.reload();
  },
  'reviewer.open-queue-and-find-submission': async (session, context) => {
    // The handoff opens the reviewer's own isolated, signed-in session (UXG-04).
    await session.goto('/reviewer/signin');
    await session.waitForVisible('queue-row');
    const row = matchingRow(context);
    if ((await session.count(row)) === 0) {
      throw new UxAdapterError(`the reviewer queue has no entry for submission ${context.fixture.submissionRef}`, 'product');
    }
  },
  'reviewer.open-matching-case': async (session, context) => {
    const row = matchingRow(context);
    if ((await session.count(row)) === 0) {
      throw new UxAdapterError(`the reviewer queue has no entry for submission ${context.fixture.submissionRef}`, 'product');
    }
    await session.click(`${row} a`, { selector: true });
    await session.waitForVisible('reviewer.detail-case-id');
  },
};

/** Targets whose values are derived from queue rows rather than a single element. */
const computedValues: Record<string, (session: UxBrowserSession, context: UxCaseContext) => Promise<string>> = {
  'reviewer.matching-case-count': async (session, context) => String(await session.count(matchingRow(context))),
  'reviewer.queue-case-id': async (session, context) => session.attribute(matchingRow(context), 'data-case-id'),
};

export function createPilotAdapter(options: PilotAdapterOptions): UxAdapter {
  const profiles = options.profiles ?? PILOT_PROFILES;
  return {
    name: 'case-submission-pilot',
    async openSession(actor: string, profile: string): Promise<UxSession> {
      const config = profiles[profile];
      if (!config) throw new UxAdapterError(`unknown participant profile ${JSON.stringify(profile)} for actor ${JSON.stringify(actor)}`, 'replay');
      return options.pool.openSession(actor, profile, config, options.fixtureUrl);
    },
    async runBinding(session: UxSession, binding: string, context: UxCaseContext): Promise<void> {
      const run = bindings[binding];
      if (!run) throw new UxAdapterError(`the pilot adapter has no binding named ${JSON.stringify(binding)}`, 'replay');
      await run(session as UxBrowserSession, context);
    },
    async visible(session: UxSession, target: string): Promise<boolean> {
      return (session as UxBrowserSession).visible(target);
    },
    async value(session: UxSession, target: string, context: UxCaseContext): Promise<string> {
      const computed = computedValues[target];
      return computed ? computed(session as UxBrowserSession, context) : (session as UxBrowserSession).value(target);
    },
    async screenshot(session: UxSession): Promise<Buffer> {
      return (session as UxBrowserSession).screenshot();
    },
    async closeSession(session: UxSession): Promise<void> {
      await (session as UxBrowserSession).close();
    },
    async dispose(): Promise<void> {
      await options.pool.close();
    },
  };
}
