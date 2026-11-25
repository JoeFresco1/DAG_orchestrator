# UX journey replay (specs/019-ux-journey-graph)

Compile a sealed journey graph into finite cases, replay them against a real
web application, and keep trustworthy evidence of passed and failed journeys.

Status: Increment 1 (contract, sealing, compiler — UXG-01..03) and Increment 2
(browser and fixture — UXG-04/08/09 as far as replay goes) are implemented.
Flow 3 acceptance wiring (UXG-06), repair impact (UXG-11) and the viewer
section (UXG-12) are later increments; nothing outside this directory imports
these modules yet.

## Modules

| File | Responsibility |
| --- | --- |
| `graph.ts` | The versioned journey-graph contract, canonical form and content digest. |
| `compiler.ts` | Source sealing, fail-closed validation diagnostics, finite case compilation with stable case IDs. |
| `fixture.ts` | The disposable case-submission pilot application with deterministic seeds and fault modes. |
| `replay.ts` | Engine-agnostic case replay: bindings, captures, handoffs, verdicts, evidence identity. |
| `browser.ts` | Chromium primitives: per-actor sessions, condition waits, screenshots, error classification. |
| `pilot.ts` | The pilot adapter: named bindings and observation targets for the fixture. |

## Browser engine is opt-in

`playwright` is a devDependency, but the Chromium engine is a separate,
explicit download. Nothing in the ordinary DAG path imports this module, and
the browser tests skip with a remedy when the engine is absent, so plain
`pnpm test` works without a browser:

```
pnpm ux:browser:install   # playwright install chromium (~120 MB, one time)
node --test dist/ux/browser.test.js
```

## Replay a sealed case

```ts
const { plan } = sealUxGraph(graphJson, { root: process.cwd() });
const fixture = await startCaseSubmissionFixture({ faultMode: 'none' });
const pool = new UxBrowserPool();
const report = await replayCase({
  plan,
  case: plan.cases.find((c) => c.id === 'ux:v1:submit-and-review:desktop-happy-path')!,
  adapter: createPilotAdapter({ fixtureUrl: fixture.url, pool }),
  fixtureValues: { submissionRef: fixture.seed.submissionRef, draftTitle: fixture.seed.draftTitle },
  evidenceDir: 'somewhere/ux-evidence',
});
```

`report.verdict` is one of `passed` (complete path, all assertions passed,
evidence manifest verified against this exact case and plan digest), `failed`
(observed product mismatch, `firstMismatch` names the step, assertion, expected
and observed values), `inconclusive` (browser/fixture/timeout/replay/evidence
trouble — never a pass), or `blocked` (unresolved requirements gap; the case
still counts in the required denominator).

Evidence lands under the directory given to `replayCase`:

```
steps/<index>-<transition>.json   ordered step receipts (assertions, captures)
artifacts/<index>-<transition>.png per-step screenshots, content-hashed
manifest.json                     published only for a completed passing attempt
```

`verifyAttemptEvidence(dir, { caseId, planDigest })` re-reads the manifest,
recomputes every content hash and rejects evidence from another case or plan
revision, so a pass cannot be inherited or manufactured.
