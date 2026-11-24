# Feature specification for the UX journey graph

**Status** — Draft for implementation

The journey graph carries a customer's goal from product requirements and design through browser replay, repair, and final acceptance. The graph models the experience, including cycles and handoffs. Flow 3 runs the finite tasks and checks compiled from it.

## User outcomes

| User | Outcome | Proof |
| --- | --- | --- |
| Product owner | Review how a customer reaches their goal and where the product needs a decision. | See the main path, failure and recovery paths, ownership handoffs, and the source of each required outcome in one map. |
| Designer and implementation worker | Know what each crucial moment should communicate and how it fits into the rest of the journey. | The existing design handoff links moments to visual references, content and interactions. Workers receive the relevant subset along with the outcome their work supports. |
| Reviewer | Find the first step where the experience breaks or becomes hard to use. | Follow a goal in a real browser, inspect the expected and observed outcomes, and leave replayable evidence. |
| Run operator | Know whether an integrated build supports the required journeys and what to do about a gap. | The run shows passed, failed, blocked, inconclusive, and untested cases, with evidence and the next action. |

## Release scope

Release one covers a web application preview, a single browser engine, multiple isolated sessions, and explicit desktop, phone, and keyboard variants where specified. A project opts in and can start from its existing product spec and design stage. The pilot uses one journey with two roles, a persistent handoff, and a recovery loop. Build the first graph from that example, then add graph generation from a product spec after the replay contract works. Enable deterministic required checks and offer bounded, advisory UX exploration. Support a read-only journey view in the existing run viewer.

Default to `off`. In `advisory` mode, run the configured journey checks and report their results independently of product acceptance. In `required` mode, include the sealed required variants in final acceptance. Resolve graph and adapter inputs from project configuration or the existing design handoff. A project can use the same graph in both enabled modes.

General-purpose statechart authoring, automatic acceptance of inferred behavior, cross-engine certification, live production testing, and cross-build reuse of acceptance evidence are outside this release. Store the graph as versioned project JSON and use the existing run sidecar for compiled plans and evidence. An external graph service is unnecessary.

## Graph contract

**UXG-01 — Authority and versioning.** A `schemaVersion: 1` graph contains `sources`, `actors`, `surfaces`, and `journeys`. Journeys contain `states`, `transitions`, and `variants`. Give entities logical IDs that survive layout, locator, and task changes. Sealing pins each source document and the canonical graph by content hash. Normalize unordered collections by ID while preserving ordered steps, actions, and assertion sequences. Editing required paths, assertions, or source criteria creates a new graph revision. Record which source governs a required assertion. Planner inferences may seed an advisory scenario or a requirements gap. A required variant with unresolved or conflicting authority remains unverified, with the decision and affected cases exposed. Independent work may proceed.

**UXG-02 — Entities and edges.** The graph has the following typed records. A state describes what the current actor should see and be able to do. Entering a state in a replay means the transition's declared assertions were observed.

| Record | Required meaning |
| --- | --- |
| `source` | ID, authority kind, and repository-relative document locator with a precise requirement reference. The sealing step records the content digest and source revision. Runtime observations and reviewer inferences carry their own provenance. |
| `actor` | ID and role. An environment resolves the role to a disposable session. |
| `surface` | ID and the touchpoint name. Routes and semantic locators are bindings to the preview, so they may change independently of the journey's logical IDs. |
| `journey` | ID, user goal, entry state, and state, transition, and variant records. Mark states that represent a completed outcome or an intentional exit. |
| `state` | ID, actor, surface, and `intent` that names the user's question and what should stand out. Design handoffs can attach a visual reference, proposed content, failure risks, and recovery notes. |
| `transition` | ID, source and destination state, `trigger`, ordered `assertions`, optional published `captures`, and an optional `maxVisits` bound when a required route repeats an edge. Assertions name an ID, expected value or predicate, and source. |
| `variant` | ID, `required` or `advisory`, fixture and fault mode, explicit participant-to-profile bindings, entry at the journey's initial state, and ordered transition IDs. The path ends with a declared outcome or intentional exit. |
| `gap` | Optional entry in `gaps` with an ID, affected journey or variant IDs, competing sources where applicable, and the decision needed. Unresolved gaps affecting a required variant are represented as blocked cases. |

**UXG-03 — Finite compilation.** A compiler emits a finite case for each explicit variant, with a stable case ID formed from journey and variant IDs, expected outcomes, browser capabilities, and input bindings. Validate unique identifiers, resolvable references, executable bindings, ordered continuity, supported triggers and assertions, bounded visits, actor/profile coverage, and arrival at a declared outcome. Every required outcome must be covered by a sourced required case. Every required path checks its terminal outcome and any handoff identity. Check those conditions before compiling checks. A reachable loop in the graph is legal. Replaying a loop requires explicit edges in a finite path and a per-edge `maxVisits` for each edge the path repeats. Runtime convergence and event waits use explicit time limits. Expose disjoint required and advisory case counts from the sealed plan. Budgeting and discoveries preserve the required denominator.

**UXG-04 — Browser bindings.** The versioned preview adapter resolves surface entries, action targets, observation targets, fixtures, event readiness, and participant profiles. Profiles pin browser engine, viewport, input mode, locale where relevant, and the role/session identity. Initial actions and reloads use the actual browser surface. Fault setup and fixture seeding may use a test API. Assert product outcomes through user-observable UI or a declared read-only probe for properties the UI cannot expose directly. Version one uses a fixed action and assertion vocabulary through named bindings. Permit explicit `action`, `event`, and `handoff` triggers. Actions and events use the current actor. A handoff names the only edge that changes actors, switches to the destination actor's isolated session, and consumes named values from the same case. A missing capture, actor, locator binding, or fixture is reported with its affected cases. Preserve the specific failure class when a healthy browser cannot find a product element the contract requires.

The [case submission graph](case-submission.graph.json) is the reference input. Binding names resolve against the pilot's fixture adapter. `visible` waits for a visible target. `equals` compares a normalized observed value with either `value` or `valueRef`. After the trigger's readiness condition is met, the `captures` map binds a value name to an observed value for that step. Same-step assertions may use it. Downstream steps receive it only after the capturing step's assertions pass. Context values live within one case. Fixture seeding initializes declared values such as `submissionRef` and `draftTitle`. Resolve `trigger.requires` before entering the recipient state for a handoff. The pilot must exercise the happy path and the declared lost-response variant.

In the pilot adapter, `reviewer.open-queue-and-find-submission` loads the queue through the reviewer session and finds entries by the seeded `submissionRef`. `reviewer.open-matching-case` activates that row in the UI. Observe the destination record ID in its rendered detail. The decoy fixture swaps the link destination and preserves the visible queue row. The pilot keeps local checks green while the composed replay detects the mismatch.

```mermaid
flowchart LR
    draft[Requester fills draft] --> submitting[Submission pending]
    submitting --> confirmed[Confirmation shows case ID]
    submitting -->|Response lost| uncertain[Requester sees uncertainty and retained draft]
    uncertain -->|Safe retry| submitting
    confirmed -->|Reload preserves ID| confirmed
    confirmed -->|Separate reviewer session| queued[One matching case in queue]
    queued --> opened[Detail shows the same case ID and title]
```

## Design and implementation workflow

**UXG-05 — Design handoff.** With UX enabled, produce one journey map in the existing design stage. Show primary actions, expected feedback, context to carry between surfaces, and recovery for the highest-impact failure. Link the design reference or storyboard to state IDs. Provide concrete content and representative states at the critical moments. For the pilot, show the requester enough information to decide what happens next after submitting and preserve the case identity and context when the reviewer receives it. Design review can flag that a technically working flow is confusing even if its required assertions pass.

**UXG-06 — Flow 3 integration.** Compile project-level inputs and implementation bindings into normal Flow 3 artifacts. Required UX is an integrated check on the merged preview and uses the existing final checkpoint, input pins, evidence retention, deadlines, and repair budgets. Connect declared producers through `checkPrerequisites` where appropriate. A UX check evaluates a structured report against the expected case IDs, assertion IDs, and current acceptance identity as part of issuing its verdict. Extend the existing checkpoint adapter as needed to carry the UX disposition and evidence reference. A completed task or an existing report alone cannot authorize acceptance. An unavailable fixture or unsettled requirement delays or blocks only the checks that consume it. Other ready work continues. Use the existing design and QA stages, scheduler, run lock, and repair intent store.

**UXG-07 — Exploration.** A reviewer starts with the user's goal, entry point, and fixture and chooses their own path. Reserve replay capacity for required checks before spending the run's existing time and provider allowance on exploration. Review the clarity of next actions, continuity across screens, density and hierarchy, responsive behavior, and recovery. Report the observed behavior, its impact, evidence, and any reproducible steps. Keep hypotheses, preference judgments, and verified violations visibly distinct. Evidence of a sourced violation can trigger a deterministic replay or a scoped diagnosis. Confirmed failures follow the same repair and acceptance rules as other required checks.

## Evidence, recovery, and acceptance

**UXG-08 — Evidence identity.** Record each attempt with run, plan, graph revision, case, build fingerprint, fixture revision, participant profiles, assertion digests, and ordered step receipts. Bind the preview by a build attestation so a server at the same URL cannot silently stand in for a different build. Retain observed values or redacted summaries and content hashes for screenshots, traces, and other declared evidence. Require usable evidence for each asserted outcome and a screenshot, trace, or equivalent observation for consequential product failures. A missing or corrupt required artifact makes the result inconclusive. Resolve artifact references only inside the current run's evidence store and treat application content as observed data. Keep credentials and raw session state outside the graph, reports, and traces. Run artifact retention and redaction against disposable fixtures.

**UXG-09 — Verdicts.** A case passes when the complete finite path meets its required outcome checks with current evidence. `failed` means an observed product mismatch. `blocked` means a prerequisite, capability, or requirements decision prevents execution. `inconclusive` means observation, evidence, or retry history cannot establish the outcome. `not_run` means the case did not start, with reason such as cancellation, budget, or explicit scope. Preserve an earlier failed attempt and explain any later pass. An unresolved same-build disagreement is inconclusive. The integrated UX gate passes only when every required case is passed for the current acceptance identity. Every required case runs on the final integrated build in release one. An enabled gate with no required inventory is a configuration issue. Advisory coverage or findings appear in the report and carry no implied release verdict.

**UXG-10 — Recovery and budgets.** Persist the preview/fixture lease, case and attempt identity, budget reservation, and exit disposition through the existing run lifecycle. Before dispatch, bound case count, retry count, per-case and total time, and any provider spend. Preserve attempt history and consumed allowances across stop and resume. Publish a completed attempt and its evidence manifest atomically. On restart, reconcile a completed same-identity receipt, or reset an interrupted case to a clean disposable fixture and restart within the remaining allowance. Hold uncertain mutations when safe reset cannot be confirmed. A case carries a run-unique data namespace or an exclusive fixture lease so parallel attempts cannot satisfy each other's assertions. Budget exhaustion leaves remaining cases visible with reasons and never manufactures a pass.

**UXG-11 — Repair and impact.** Bind transitions and surfaces to declared implementation owners, plus exact component and contract paths where available. For each failure or change, report the witness path from changed file or contract to affected states and cases. Use that mapping for bounded diagnostic reruns. A shared session, routing, storage, or design-system change may affect several journeys. Broaden to the affected feature or required suite when ownership or impact is uncertain. Only an observed, attributable product failure can propose a scoped Flow 3 repair, through its existing file ownership and protected-path controls. Blocked and inconclusive cases use prerequisite resolution or the existing bounded diagnosis path. Freeze required checks, graph intent, and fixtures across automatic repairs. Close a finding only after its original case and affected required regressions pass on the updated build.

**UXG-12 — Operator view.** Offer a read-only CLI report and a run viewer section organized by journey and variant. Lead with customer goal, current outcome, and the first unresolved step. Show role handoffs in lanes and highlight recovery paths. Each step links the source requirement and design reference to actual browser evidence, repair history, and the rerun explanation. Display worker execution and journey acceptance separately. Use text and accessible navigation in addition to color, and keep the page usable on a phone. Preserve archived run evidence and its graph revision.

## Pilot fixture requirements

The fixture has requester and reviewer sessions, a case form, a submission status view, a review queue, and case detail. Seed a decoy case that differs in both record ID and title. In the pilot, a `submissionRef` identifies a single intended submission across its initial action and any retries, and the product exposes the captured `caseId` on confirmation and in the reviewer flow.

| ID | Required behavior |
| --- | --- |
| `PILOT-01` | The requester sees pending feedback while a submission is in flight. Confirmation shows the case ID, `Submitted` status, and the next step, `A reviewer will check your case.` Reload preserves the ID and status. |
| `PILOT-02` | A reviewer in an isolated session finds exactly one queue entry for the submission reference. Selecting that entry opens the exact case identified on the requester's confirmation, with the expected title. |
| `PILOT-03` | If the first response is lost after the case is saved, the requester sees that the result is uncertain, retains their draft information, and gets a safe retry with pending feedback. The retry reaches a durable confirmation. The reviewer can pick up the case under `PILOT-02`. |

## Release acceptance

Run the integrated cases through the production Flow 3 entry point against a disposable web fixture with a real browser. Record the run ID, accepted build identity, graph revision, reports, evidence, and exact test commands.

| ID | Acceptance scenario | Expected result |
| --- | --- | --- |
| `AC-01` | Compile the same graph with reordered object keys and unordered records. Try a broken reference, a disconnected route, a repeated edge beyond its bound, and an uncovered required outcome. | Stable case IDs and plan digest for the equivalent input. Each invalid case produces an actionable validation diagnostic. |
| `AC-02` | Run the desktop happy path and mobile requester recovery path with an isolated desktop reviewer. | The supplied outcome requirements are satisfied and recorded, including identical IDs at both ends, persistence, and one record after retry. |
| `AC-03` | Seed a wrong-record link in the reviewer queue while keeping each page's isolated checks green. | The handoff replay fails at the detail identity assertion. The report names the first mismatch and shows the expected and displayed IDs. Final UX acceptance refuses a pass. |
| `AC-04` | Fix the wrong-record link through the permitted repair path. Try a second repair that weakens the assertion. | Scoped repair repeats the original failure and impacted cases on a fresh build before closeout. The attempted assertion change is refused and recorded. |
| `AC-05` | Remove the reviewer session, exhaust the browser budget, omit a case from the report, or present stale evidence from a different build at the same URL. | Report the affected cases and cause. Continue unrelated ready work where present. Reject an incomplete or stale pass and avoid a product repair for unavailable setup. |
| `AC-06` | Stop and restart after one case completes and a second mutates its disposable fixture but has yet to publish evidence. | Resume reconciles the completed receipt, safely resets or holds the interrupted fixture, avoids duplicate mutations, and preserves spend and attempt history. |
| `AC-07` | Change a shared component with links to two journeys, then make an equivalent change with incomplete links. | The diagnostic rerun lists both linked journeys with a witness path. The uncertain change expands the rerun scope. Final acceptance still runs the full required set. |
| `AC-08` | Run the pilot viewer with one failure, one blocked variant, and an advisory friction report. | From the journey list, a keyboard user can reach the first unresolved step, its underlying requirement and evidence, and the replay history. Blocking and advisory status are intelligible without color. |
| `AC-09` | Give the design and review workers a pilot where the next step is technically possible but hard to discover. | The handoff explains the intended next action and its hierarchy. An independent reviewer records where they hesitated, shows evidence, and provides a concrete change. The evidence distinguishes the advisory observation from required acceptance. |

## Implementation order

| Increment | Production deliverable | Independent verification |
| --- | --- | --- |
| 1. Contract and compiler | Graph input, source sealing, finite case compiler, and plan diagnostics. | Validate and compile the example and run the negative inputs in `AC-01`. |
| 2. Browser and fixture | Isolated participant sessions, handoff captures, pilot app, and replay with evidence. | Run `AC-02` and `AC-03` on a real browser before wiring repairs. |
| 3. Flow 3 integration | Final check adapter, identity verification, report adjudication, durable attempt recovery, and budget enforcement. | Run `AC-03`, `AC-05`, and `AC-06` through Flow 3. Keep existing runs without UX enabled green. |
| 4. Repair and impact | Owner binding, traceable rerun selection, and protected scoped repairs. | Verify `AC-04` and `AC-07`, including the fresh full final pass. |
| 5. Design and viewer | Existing design handoff emits the graph, bounded exploration records friction, and the viewer projects journey evidence. | Verify `AC-08` and `AC-09` with a real integrated build. |

## Repository anchors

- [Spec 017 review instructions](../017-ux-review/spec.md) govern the reviewer prompt. This spec defines the graph, compilation, and runtime behavior that prompt can rely on.
- [Flow 3 checkpoints and repair](../../docs/flow3.md#checkpoints-and-repairs) define the ordinary execution boundary.
- Inspect the historical implementation on `dag/run_252604e2` at `be2508b`, especially `src/ux/browser.ts`, `journeys.ts`, `store.ts`, and `adjudication.ts`. Use the retained `docs/ux-review-acceptance.md` and fixture tests as comparison points. The older case format binds a page, role, and profile per case. Adapt its browser, replay, and evidence primitives to explicit actor handoffs through a versioned adapter. Qualify the primitives on the implementation base before reuse.
