# Recovery route and gate inventory

Required first step of [the simplification goal](simplification-goal.md) ("stop
for review after the inventory"). Everything below is verified against the code
as of 2026-11-23; "live" means reachable from `dag run` without test-only or
CLI-admission-only callers. Profiles: **lean** = the retained historical engine,
**flow3** = the current engine, **controller** = opt-in `dag reliable`.

## 1. Recovery routes

| # | Route | Where | Live for | Failure classes covered |
|---|---|---|---|---|
| 1 | Attempt retry (`maxAttempts`) | `runner.ts` `failAttempt`→requeue; chain-aware via `attemptsForChain` | lean, flow3 (2 by default, one per chain candidate) | concrete command failures |
| 2 | Review redo (`reviewRounds`) | `runner.ts` task reviewer panel | lean only (flow3 forces 0) | reviewer rejection of finished work |
| 3 | Merge redo (`mergeRounds`) | `runner.ts` `landWorktree` | lean only (flow3: one-shot marker-only resolver) | merge conflicts on landing |
| 4 | Integration/graph repair (`repairRounds`) | `dag review --of` scaffolds; requeue-upstream | lean only | upstream+integration mesh failures |
| 5 | Harness-chain fallback | `planAttempt` per attempt | lean, flow3 | a dead/hung tool hands to the next |
| 6 | Node repair (`nodeRepairRounds`) | `flow3/runner.ts` guarded in-place repair | flow3 | diagnosed verification defects, in scope |
| 7 | Checkpoint repair (shared `repairRounds` 0..2) | `flow3/runner.ts` `addFix` | flow3 | wave/final check findings |
| 8 | Quota wait + continuation | `flow3/quota.ts`, `quota-recovery.ts` | flow3, lean quota tests | provider quota exhaustion |
| 9 | Grounded-planning hold | `planning/runtime.ts` `recordPlanningFailure` | **admission/CLI only** — runtime logs notes (fail-open, documented) | evidence-backed contract defects |
| 10 | Failure investigation | `flow3` `failureInvestigation`, `diagnostics.ts` | flow3 (default on) | unclassified verify/checkpoint/review failures |
| 11 | Reliability controller (own ledger, two rejection budgets, infra retries, renewal windows) | `scripts/reliability/controller.mjs` | controller only (bypasses FlowRunner) | interruption, env corruption, durable receipts |
| 12 | Explicit budget renewal | `dag retry --renew-budget`, `dag reliable continue` | manual | exhausted authorized windows |

## 2. Independent budgets

- **lean:** `maxAttempts`, `implementationAttempts`/`taskDeadlineMs`/`infrastructureRetries` (`executionBudget`), `reviewRounds`, `repairRounds`, `mergeRounds`, `finalReviewRounds`.
- **flow3:** implementation attempts (clamped 2 / chain length), `nodeRepairRounds` (default 1, lifetime per node), shared checkpoint `repairRounds` (0..2), phase timeouts + run deadline (durable, not renewable by resume).
- **controller:** `rejections`, `infraRetries`, `semanticCounts`, deadline windows — all in its own ledger.

## 3. Review layers and verdict formats

| Layer | Verdict format | Live for |
|---|---|---|
| Task reviewer — marker | `VERDICT: PASS/FAIL` last line | lean |
| Task reviewer — exit-code | exit status only | lean |
| Task reviewer — structured | JSON body (grounded findings, followups, inconclusive) → converted to a VERDICT string, re-parsed | lean |
| Planning semantic review | `DAG_PLAN_REVIEW:` body, revision-bound | admission (`dag plan review`) only |
| End-of-run / chain / integration review | marker via `parseVerdict` | lean |
| Flow 3 final review | marker, one bounded recovery per run | flow3 (opt-in) |
| Flow 3 advisory review | non-gating, log only | flow3 |
| Test-count evidence | v2 `selectedTests` markers; flow3 free-text heuristic | lean / flow3 |

Distinct classes worth keeping: **marker vs exit-code** (agent CLIs exit 0 either
way; shell checks don't — documented in `types.ts`), **planning review**
(admission gate) vs **final review** (landed source), **advisory** (explicitly
non-gating). The remaining overlap is the structured double-parse (see §6).

## 4. Identity / fingerprint schemes

| Scheme | Binds | Read by |
|---|---|---|
| `planning.revision` (≡ manifest digest) | plan admission identity | amendment/review gates |
| `planningDefinition(task)` / `contractRevision` | task contract drift | amendment gates; diagnostics (divergent 4th form) |
| flow3 `definition(task)` | node brief + spec/cmd/deps/chain | candidate pinning, repair authority |
| flow3 `acceptanceIdentity().digest` | source + requirements + checks + inputs + environment | checkpoint pass reuse and invalidation |
| controller `revision` | config + source tree | ledger/receipt binding |
| receipt fields (`bodyDigest`, `contextDigest`, …) | review-artifact provenance | persisted audit artifacts (external readers) |

## 5. Attempt pipeline branches (lean `executeTask`)

plan phase → work → contract guard → postcondition guard → write-ownership
validation → source-revision validation → reviewers → checks — every branch
routes to the same `failAttempt`. The four guards run at moments where their
inputs exist (postcondition after work, ownership after commit, source-revision
after review), so a single merged validator is a refactor, not a simplification.

## 6. Decisions recorded (2026-11-23 audit pass)

**Done and verified green (604 + 68 tests):** archive/lock races, re-entrant
lock release, stale runtime cache, `recover-checkpoint` paths, flow3 config
honesty (chain attempts, `silenceAction`, skip policies, `failOnNonZeroExit`,
ignored-knob notes), `dag edit` brief preservation and goal/spec sync, CI
coverage for `scripts/**` suites, vendor-viewer path bug, source-tree
launch/scheduler loader, factory risk-weight scale, critical-flow
`requirementIds` linkage, actionable convergence failure, doc drift in six
files, final-review scope guard for flow3, exit-code verdict honored at final
review, viewer defHash/staleBuild coverage.

**Declined, with reasons:**

- **Budget merge to one.** Needs a prior decision on lean's retirement; the
  corpus (watchdog, reviewRounds, merge redo, repair rounds suites) asserts
  exact attempt counts, so this is the highest-risk item. Revisit per engine,
  one commit per change, seeded-defect tests between each.
- **Verdict merge to one format.** Marker vs exit-code are distinct documented
  classes; structured mode carries protocol semantics (grounded findings,
  inconclusive, circuits) the 68-test controller suite depends on. Only the
  structured double-parse cleanup remains available — low value, medium risk,
  not taken.
- **Fingerprint unification.** The schemes bind different invariants (admission
  vs frozen acceptance vs controller receipts). Receipt provenance fields are
  persisted audit artifacts, not dead code, and stay. `contextDigest` at
  `planning/runtime.ts` `validFailureFindings` is a placeholder inside a
  discarded dry-run receipt — now commented as such.
- **One post-attempt validator.** Pure refactor of the most test-dense function
  with zero intended behavior change: all downside, cosmetic upside.
- **Reliability controller fold-in/demote.** A direction, not a task: opt-in,
  fail-closed, with its own CI-covered suite since this pass. Needs its own
  spec and failure-class comparison against the incumbent before any cut.
- **`serve --file` API scoping.** Isolation is not promised by the docs; this
  is a policy feature awaiting a product call, not a defect.

## 7. Decision on lean (2026-11-23): keep it

Lean is not pending cleanup — it is a load-bearing engine for three shipped
subsystems, and retiring or hollowing it out would break all three:

1. **The software factory.** Factory runs are created with `newRun(...)` and
   `compilePlan(...)` without an `executionProfile`
   (`factory/controller.ts:233,1204`), so `DagRunner.start` takes the
   historical path for every build and review cycle: plan phases, reviewer
   panel, structured review protocol, `executionBudget`.
2. **The reliability controller.** `dag reliable` deliberately bypasses
   `FlowRunner` (`runner.ts` dispatch) and drives the historical engine with
   controller hooks (`scripts/reliability/engine-adapter.mjs`).
3. **Saved historical runs.** README/AGENTS promise they stay readable with an
   explicit stopped-run upgrade, and `--profile lean` is the documented
   upgrade target.

Consequences, now closed rather than open:

- The cross-engine budget merge (4 → 1) is **permanently declined**: lean's
  budgets are load-bearing for the factory and controller, and flow3's own
  model (implementation attempts + node repair + shared checkpoint rounds) is
  already consolidated.
- Verdict-format and fingerprint unification stay declined per §6; the
  distinct classes there are what the factory's structured reviews and the
  controller's receipts are built on.
- The controller's fold-vs-demote question is closed as **keep as-is**: with
  lean retained, an opt-in fail-closed supervisor over the same engine is a
  coherent design, and its suite now runs in CI.
- The dual-engine state is settled architecture. Future simplification work
  must be per-engine and evidence-first: one commit per change, full corpus
  green between each.
