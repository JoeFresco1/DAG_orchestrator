# Software DAG Flow 3.0

New `dag init`, `dag new-run`, and `dag plan compile` runs use `flow3`.
The [architecture and lifecycle diagram](dag-flow3.0.md) describe the current design.

### Verification that needs an unfinished consumer

A node may keep its composed `verify` while declaring authority for a separate
local behavioral test:

```json
{
  "verify": "node checks.mjs checkout-composed",
  "local_check": {
    "id": "checkout-integrity",
    "behavior": "checkout calculates total and remaining stock",
    "program": "node",
    "args": ["--test", "--test-reporter=tap", "checkout.local.test.mjs"],
    "files": ["checkout.local.test.mjs"],
    "timeoutMs": 10000,
    "kind": "test",
    "selectedTests": { "pattern": "^# tests (\\d+)\\s*$" }
  }
}
```

`behavior` names an actual passing TAP test case, not a file-discovery result.
The declared test must exercise local outputs/rejection behavior independently
of unfinished consumers. It must already exist as an approved regular file;
the runner does not invent, rewrite or infer test commands from filenames.

Only a declared unfinished downstream verification prerequisite, or an
unambiguous missing verification artifact belonging to that consumer, permits
automatic staging. A check with a declared unavailable consumer is recorded as
deferred without executing it; a premature zero exit cannot establish readiness.
The producer then passes its declared local
test before integration. The original command remains mandatory in final
acceptance, with its consumer prerequisites retained. A persisted correction pins
saved source and test hashes; resume can reverify it without another implementation
dispatch or repair allowance. Changed authority, missing tests, unnamed/skipped or
empty test execution, mixed prerequisites and actual implementation cycles hold.

`verify_requires` consumer edges can remain verification obligations when this
local authority is declared; ordinary implementation dependencies stay unchanged.
Existing plans without a suitable `local_check` retain their blocker and report
the missing authority explicitly. This is not automatic test generation or general
runtime decomposition.

## Author and compile small nodes

```json
{
  "version": 3,
  "title": "Parser and CLI",
  "cmd": "codex exec {spec}",
  "settings": {
    "waveChecks": ["npm run build", "npm run typecheck"],
    "finalChecks": ["npm test", "npm run verify:spec"],
    "repairRounds": 2
  },
  "nodes": [
    {
      "id": "parser",
      "goal": "Implement parse() and its focused test.",
      "depends_on": [],
      "touches": ["src/parser.ts", "src/parser.test.ts"],
      "creates": ["src/parser.ts", "parse"],
      "relies_on": [],
      "verify": "npm run test:parser"
    },
    {
      "id": "cli",
      "goal": "Call parse() from the CLI and cover its output.",
      "depends_on": ["parser"],
      "touches": ["src/cli.ts", "src/cli.test.ts"],
      "creates": [],
      "relies_on": ["parse"],
      "verify": "npm run test:cli"
    }
  ]
}
```

```powershell
dag plan validate --plan flow.json --json
dag plan compile --plan flow.json --file dag.run.json
dag settings --concurrency 4 --worktree-prepare "npm ci"
dag run --file dag.run.json
```

Use exact shared file/symbol/signature names in `creates` and `relies_on`.
Admission rejects malformed/duplicate IDs, unknown dependencies, ambiguous
producers, unsafe file paths and cycles. It adds an unambiguous producer edge
when a consumer touches or relies on a declared creation. Transitive dependencies
already cover a producer. Corrections are transactional: an invalid correction
does not partially modify the graph. Larger scope is a warning to split the node,
not another startup gate. Decomposition is authored by the planning agent; the
runner does not guess how to divide an objective into new requirements.

`dag add` and `dag edit` accept `--goal`, `--touches`, `--creates`, `--relies-on`
and `--verify`. `add` also accepts `--id`. Comma-separated lists are literal
paths or interface names, not globs. A work command or harness must be supplied
before execution. A missing command fails that node rather than silently omitting
it from a full run.

Version 2 plans compile into the same execution path by default. Their original
manifest stays attached; the first task check becomes its local verify and the
remaining declared checks run at final integration. `--profile lean` retains the
historical compiler and execution policy. Upgrading an existing stopped run uses
`dag settings --profile flow3`; legacy tasks without contracts also need the new
brief and `verify` fields. The runner does not rewrite active run files.

## Dispatch and worker reuse

The runner checks the graph, acquires the run lock and creates/reuses `dag/<runId>`.
It allocates pool slots as needed up to concurrency. Each slot gets one worktree;
it is reset to the latest integration head between units. Ignored `node_modules`
and `.venv` directories can link to existing repository dependencies. Setup runs
once per slot and once for the integration environment; ignored warm caches
survive resets. Tracked/untracked task changes are committed before a slot is reused.

Maximal chains with one predecessor and one successor stay in the same slot.
Codex uses the explicit JSON thread ID, OpenCode its emitted session ID, and
Claude an explicit UUID; the next node resumes that conversation. A retry or
change of harness starts a fresh conversation. Other command-line tools still
reuse the worktree but have no automatic conversation adapter. Never use a
global "last session" switch with parallel workers.

Only pending nodes with completed dependencies, open approval gates and available
slots dispatch. Units with overlapping `touches` run serially. Failed/skipped
dependencies block their descendants. Failure does not stop an independent unit.
Collapsed chain units form topological waves. Once the current wave has dispatched
its ready units, an idle slot can start work for a dependency-ready unit in the
next wave. Early workers finish their work phase before the current wave checkpoint
starts, so checks can safely use shared caches. Early edits stay isolated until the
checkpoint and any wave repair finish. Focused verification and landing then proceed
in wave order.

Each node runs **work, then verify, then land**. A concrete implementation failure
can use one retry with its actual diagnostic, saved edits and worker session.
Setup, quota, authentication, timeout, missing-input and unknown failures are held
for diagnosis instead of invoking another coding attempt. There are at most two
implementation attempts, or one per harness-chain candidate when a chain is longer
so every candidate keeps its turn; settings this profile does not apply are
reported as notes when a run starts. `planCmd`, agent reviewers, shared task
deadlines, planning holds and per-node contract guards do not run in this profile:
the execution policy records `planCmd` and reviewer commands as null and the runner
never executes them. Move incompatible external guard behavior into `verify` or
a checkpoint.

Worker prompts assign wave and final acceptance execution to the runner. Workers
implement the behavior, tests and evidence files and report unrun checks as pending.
The final checkpoint waits until every required node has completed. A missing or
failed producer leaves final acceptance deferred, avoiding failures for artifacts
that downstream tasks have not created yet. Independent ready branches still run.
Use per-task or run `timeoutMs` to fit implementation scope; acceptance commands
retain their own phase deadlines.

One advisory plan review starts alongside dispatch when an agent is available.
It runs in a separate disposable worktree, with Codex in read-only mode;
failures and suggestions are logged.
Suggestions never mutate an executing graph or gate startup. Deterministic
producer-edge corrections are applied by admission; scope splitting remains a
planning operation. No additional review is launched after each node.

## Checkpoints and repairs

`waveChecks` contains build/typecheck commands. `finalChecks` contains full tests,
integration and spec verification. If omitted, corresponding npm scripts are
detected (`build`, `typecheck`, `test`, `verify:spec`). Non-npm projects should
configure both lists explicitly. Missing configuration is a reported incomplete
run, not a passing empty suite, and does not launch a pointless coding repair.

The final pass covers wave commands and every completed node's verify against the
merged source. Set `reusableWaveChecks` to the exact wave commands that are
deterministic across both phases. List only commands whose proof is independent of
`DAG_PHASE`, the task ID, and hidden inputs or setup effects. Declare command inputs
and evidence files through `acceptanceInputs`, `environmentIdentity` and
`requiredEvidence`. A passing wave result can satisfy the same command in final
acceptance in the current execution if the source, requirements, check configuration,
inputs, environment and evidence still match. Final results link to the source wave
via `reusedFrom`. Other commands execute afresh. Checks run on the integration
worktree. Source changes are preserved in a diagnostic patch and discarded from
that worktree.

An eligible node verifier failure gets an in-place repair in the same worktree and
session. `nodeRepairRounds` defaults to 1 and accepts 0..2. This budget is separate
from implementation attempts, so a one-attempt node can fix a formatting error
without redoing implementation. Repairs have their own `phaseTimeouts.repair`
deadline (five minutes by default), and the original verifier runs again before
the candidate can land. The repair count and failure fingerprints are persisted.

Only concrete formatting, syntax, type and behavioral assertion diagnostics are
eligible. Unknown failures, execution prerequisites, acceptance/control guard
failures and missing inputs stay held for diagnosis. Unchanged diagnostics after
repair, a repair with no source changes, an expired repair budget, or an agent
that does not stop cannot start an unbounded loop. Explicit `dag retry` preserves lifetime repair usage and authority; it does not
renew exhausted repair allowances. Implementation retries retain their existing operator policy.

Eligible checkpoint errors become a fix node using `repairCommand` or the
configured/inferred worker harness. File hints come from completed owners,
narrowed to diagnostic file references when available. If no bounded ownership
can be found (at most eight file hints), repair is held for scoped diagnosis.
The original checkpoint reruns after landing; `git diff --check` alone never
certifies acceptance. `repairRounds` allows 0..2 rounds shared across wave/final
repair, persisted across restarts. Repeated identical failures stop earlier.

All repair agents have enforced file boundaries: they can change only the owning
node's file hints. Existing and new test/spec/contract files, check scripts,
standard check configuration and configured `repairProtectedPaths` are protected.
Check entrypoints referenced through nested package scripts are protected too.
Frozen/test paths from an attached v2 manifest are also protected. An agent that
changes these files or Git history fails the repair and its source is not landed.
Use explicit reviewed work to correct a defective test or configuration.

### Deferring prerequisites

Use `verify_requires` on a node for producers needed by its local verifier.
Admission adds the corresponding missing dependency edges only when all producer
IDs exist and the graph remains acyclic. Missing IDs, ambiguous creators and
cycles remain graph problems; an agent cannot invent producers or remove edges.

Wave/composed commands may declare `checkPrerequisites`, mapping the exact command
to producer node IDs. The runner records an unmet check as **deferred**, does not
execute it or spend repair budget, and retries it at subsequent wave/final checks.
A deferred check is never counted as passing acceptance. A missing-file diagnostic
may also defer a checkpoint if it names an artifact with exactly one declared,
unfinished producer. Missing packages/tools, unknown ownership and a missing
artifact whose producer already completed require diagnosis.

```json
{
  "settings": {
    "nodeRepairRounds": 1,
    "repairRounds": 2,
    "phaseTimeouts": { "repair": 300000 },
    "repairProtectedPaths": ["acceptance", "scripts/release-check.mjs"],
    "checkPrerequisites": { "npm run integration": ["api", "client"] }
  }
}
```

Put `"verify_requires": ["api"]` on a consumer node when its local check needs
the `api` producer. A runtime local check that unexpectedly needs a future node
is held for a graph correction; it cannot be silently passed or deferred past
a downstream task that depends on its own successful verification.

## Merge conflicts preserve good work

Local verification produces an immutable candidate commit pinned on a node branch.
Landing serializes merges into integration. If a conflict occurs, `conflictCommand`
(or the repair harness) receives only the conflict-resolution instruction. The
runner checks that every non-conflict file and every byte outside marker blocks
is unchanged, and that the resolver did not alter Git history. It stages the
resolved files and completes the merge. Unsupported/binary conflicts fail landing.

A failed resolver leaves the verified candidate intact. `dag retry --id ID` retries
landing that candidate; it does not consume another implementation attempt.
Changing a node definition invalidates the candidate. A crash after merge is
reconciled through the saved source's ancestry before dispatching more coding work.

## Independent phase clocks and evidence

| Phase | Default cap |
| --- | --- |
| Setup | 5 minutes |
| Work | 15 minutes |
| Fast verify | 30 seconds; configurable up to 60 seconds |
| Agent repair | 5 minutes |
| Native merge/commit | 2 minutes per operation |
| Conflict resolution | 2 minutes |
| Wave command | 3 minutes |
| Final integration command | 15 minutes |
| Advisory review | 30 seconds; configurable up to 60 seconds |
| Configured final review | 5 minutes |

The default idle cap is 3 minutes. Output or `dag heartbeat --file "$env:DAG_FILE"
--id "$env:DAG_TASK"` refreshes it. Setup cannot spend the coding phase's time.
Every phase records start, finish, duration and result in events and node phase
history; stdout/stderr goes into bounded attempt logs. If an executor cannot be
stopped, the workspace is preserved and new dispatch stops.

Example settings file for `dag settings --flow-config flow-settings.json`:

```json
{
  "phaseTimeouts": { "setup": 300000, "work": 900000, "verify": 15000 },
  "idleTimeoutMs": 180000,
  "cachePaths": ["node_modules", ".venv"],
  "waveChecks": ["npm run build", "npm run typecheck"],
  "finalChecks": ["npm test", "npm run verify:spec"],
  "advisoryCommand": "codex exec {spec}",
  "repairCommand": "codex exec {spec}",
  "conflictCommand": "codex exec {spec}",
  "repairRounds": 2
}
```

The CLI exits nonzero when required work is incomplete, acceptance or configured
review fails, checkpoint configuration is missing, or the run stops/exhausts its
budget. An explicitly optional task failure does not alone fail a completed required
scope. `summary.flow3` and the
persisted `flowState` expose acceptance and remaining issues to the viewer/API.
Factory/controller-managed runs retain their separate lifecycle.

## Consolidated final acceptance

Flow 3 keeps using the same scheduler, integration branch and persisted `flowState`.
Implementation completion, deterministic acceptance, configured review and publication
are separate facts. `summary.flow3` reports `implementationComplete`,
`acceptanceStatus`, `reviewStatus`, `mergeStatus`, and `productComplete`.
`mergeStatus: integration-only` means accepted commits remain on the run branch;
it does not claim a merge into the project's target branch.

Declare `settings.completion` in a v3 plan (or `flow3.completion` in run settings):

```json
{
  "completion": {
    "mode": "whole-product",
    "required": ["parser", "cli"],
    "optional": ["demo"]
  },
  "acceptanceInputs": ["fixtures/reference.json"],
  "environmentIdentity": "dataset-v4/runtime-image-sha256:...",
  "requiredEvidence": { "npm run verify:spec": ["output/spec-evidence.json"] }
}
```

Every unclassified task is required for whole-product completion. Required dependency
closures are required too. A selected subset persists as `scoped`, including its
required and optional tasks and excluded work. Resuming preserves that scope.
A scoped pass never sets `productComplete`. Skipped, gated, failed or unfinished
required tasks block final acceptance. A check that identifies an existing missing
producer adds it and its prerequisites back to the same dispatch scope before
acceptance resumes; an unknown producer requires a graph correction.

Each checkpoint freezes source HEAD, declared requirements/node contracts, the actual
check list and configuration, review policy, fixture/data contents and environment
identity. Tracked fixtures belong to source identity; declare relevant ignored or
external data under `acceptanceInputs` and external service/image revisions under
`environmentIdentity`. Automatically captured environment includes Node version,
platform, architecture and preparation command. Undeclared external inputs cannot
be inferred: declare them for reproducible acceptance. All check results reference
the frozen identity. Changed inputs, committed source changes and dirty source
invalidate results. Node verification also rejects source mutation.

`finalReview: off` remains optional. Configured `run` or `per-task` reviews execute
against the accepted integration identity with the existing reviewer command and
explicit verdict protocol. Fresh verification and review run on subsequent execution;
an earlier pass is never copied to a changed identity. Review failures retain their
output and hold completion until fresh review passes. An explicit rejection can
enter the bounded investigation and repair path described below.
Per-task reviewers receive each task's landed diff and inspect the final integrated
tree for interactions affecting that task.
Reviewer prose does not itself authorize a source modification. Standalone review
fix-approval gates are unchanged. An acceptance-gap, fixture problem, disputed review
or uncertain cause requires explicit diagnosis/appropriate approved work rather than
a speculative automatic implementation repair. Valid negative analytical results
remain valid evidence; only demonstrated implementation defects trigger repairs.

### Worker quota interruptions

Ordinary runs do not query usage. A confirmed worker quota error stops new node
dispatch while active units settle. The run preserves interrupted implementation
source and its remaining work allowance; an interrupted repair with saved edits
goes through its existing scoped verification. A verified candidate resumes at
landing. A failed test, authentication failure or plain HTTP 429 does not enter
quota recovery.

The running owner can read fresh Codex usage through the installed app-server
without a model request. The process is shared within the run and each probe sends
a fresh usage request. During a confirmed wait the runner keeps its lock and sleeps
between reads. Only the quiescent quota wait is excluded from the run deadline;
task attempts and repair charges remain spent. To enforce a reserve before new
implementation dispatches, optionally set `settings.flow3.quotaReservePercent` (for
example, 5). No reserve or probe configuration is required for existing plans.
Embedding harnesses can supply a read-only `RunnerOptions.quotaProbe`. A
harness without a supported probe preserves its work for explicit continuation.

`dag status`, its JSON `progress` field, and the run viewer report the same
reason and next action. Explicit stop persists across server auto-resume; an
explicit new start releases that stop. A server shutdown preserves an existing
quota wait for its configured unattended owner to resume.

### Durable repair accounting

| Action | Allowance | Durable charge / exhaustion |
| --- | --- | --- |
| Investigation, check execution, review, infrastructure diagnosis | Existing run wall-clock and phase caps | The deadline persists across resumes; only confirmed quiescent quota waiting is excluded. Exhausted runs hold. |
| Implementation attempt | Existing per-task implementation limit | Attempt count is saved before dispatch; explicit implementation retry retains its existing operator policy. |
| In-place node repair | `nodeRepairRounds` per original node | Lifetime ledger and diagnosis saved before agent dispatch; edits/retry do not clear repair usage or fingerprints. |
| Checkpoint repair (wave or final) | Shared `repairRounds` | Finding, authority, charge and stable task ID saved as one intent before task materialization; one dispatch per intent. |
| Review repair, acceptance-gap correction, environment/fixture recovery | Applicable existing repair pool and authority | No automatic additional pool exists. Undiagnosed/non-implementation causes hold; restarting/reclassification cannot grant allowances. |
| Verified candidate landing / marker-only conflict recovery | Existing landing/resolve phase caps and overall deadline | Candidate is retained; no implementation or fresh repair allowance is granted. |

These count limits are nested inside the overall run deadline; phase timeouts do not
extend it. Restarting, creating another repair task, explicit retry, or changing a
classification never resets repair allowances. There is no automatic fresh
infrastructure recovery budget. A charged repair interrupted before its result is
saved holds for recovery/inspection rather than silently dispatching again. If interrupted edits are saved with their pre-repair scope snapshot, recovery can
verify them and create a candidate without another coding dispatch. A
verified candidate can still resume landing without another repair dispatch.

Checkpoint intents retain exact failed check records, source acceptance identity,
owner scope, prerequisites, protected inputs, focused/sibling verification obligations,
diagnosis, budget usage and escalation conditions. Recovery materializes the same
stable task exactly once. Prompts include current diagnosis and prior evidence.
Failures are separate observations; repair one finding at a time rather than infer
a shared cause from a list of unrelated diagnostics.

After repair, the runner executes its focused checks and checks of accepted owners
whose declared file ownership overlaps the repair, plus their already accepted consumers. Unfinished downstream owners are
excluded from focused verification. Full checks run after required work is present.
Prior unrelated checkpoint records remain available as history, bound to their
original identities; they are not rewritten as passes on changed code.

Exit zero cannot override explicit empty test counts, cancelled/interrupted or
inconclusive output, or missing required evidence files. Recognized test-runner
commands must report positive executed-test evidence. Custom verification commands
can declare required evidence files. Missing/empty configuration remains incomplete.


Recheck clarifications: an explicit subset selection establishes a new scoped
target; an ordinary resume retains the saved target. Required producer closures
are never listed as excluded. A discovered failed/skipped producer becomes
required but does not gain retry authority.

Required evidence hashes stay bound to each result through subsequent checks and
review. Passing test descriptions are not execution status lines; custom checks
can explicitly emit `DAG_CHECK_OUTCOME: inconclusive` when they did not establish
acceptance. Per-task review retains individual coverage and errors and cannot
pass an empty required review. Interrupted review output remains in history.

Recovery preserves the original worker HEAD while constructing and checking a
candidate commit object. A further crash can resume verification of the same
saved edits without another coding dispatch or repair charge. Focused sibling
checks are limited to owners that are still accepted at verification time.

If a crash leaves a worker's result unknown, or a successful result was saved
before a verified candidate, Flow 3 holds the task for reconciliation.
The same hold applies to uncertain setup or conflict-resolver dispatches.
The interrupted worker's worktree remains available for inspection. A task
cannot restart while a recorded prior worker for that task may still be alive.
Independent tasks can continue. Check the worker's logs and any affected
external systems before deciding whether the
operation can safely repeat. Record that decision with
`dag resume --file <run-file> --resolve-ambiguous <task-id> --resolution safe-to-repeat --reason "<why it is safe>"`,
then continue with `dag run --file <run-file>`. The existing attempt limit still
applies. If it is exhausted, use `dag retry --file <run-file> --id <task-id>`
after recording the resolution to start a new retry cycle. Leave the task held
if repeating could duplicate an effect or the evidence is inconclusive.

Flow 3 handles failures with known recovery actions first. An unfamiliar worker
failure can go straight to the recovery LLM with its saved workspace. A concrete
worker failure still uses its normal implementation retry first and can ask for
diagnosis if those attempts are spent. Recovery requires a repair harness and
remaining node repair allowance. The investigator works from the original task
scope and the runner rejects partial edits outside that scope or changes to
frozen acceptance inputs before requesting diagnosis. Compare existing verifier
scripts, tests, configuration, and registered inputs against the original task
base. Resume checks that base again before verifying saved repair edits or
landing a recovered candidate. A confirmed defect uses the existing in-place
repair and the task's original verification before landing.

To supervise an unattended run, start its viewer with
`dag serve --file <run-file> --supervise` or use `dag launch --dir <project> --supervise`.
The supervisor restarts a crashed viewer up to twice and resumes the same saved
run under its existing lock and budgets. A deliberate viewer shutdown stops the
supervisor. A run explicitly stopped by the user or held for manual quota
approval still waits for an explicit start.

Unclassified local-verification and checkpoint failures use the same investigator.
This defaults on; `flow3.failureInvestigation: false` disables it. The command is
the existing configured/inferred repair harness. `phaseTimeouts.investigate`
defaults to 60 seconds and cannot exceed 60 seconds or the remaining run deadline.
No additional coding allowance is granted. A configured quota reserve must also
be confirmed available before a new investigation; an unavailable probe or low
reserve holds the investigation without a provider call.

FlowRunner first persists an investigation claim bound to the failure, source,
requirements, checks, inputs and environment. The investigator reads a separate
snapshot including saved edits, with read-only harness settings, and supplies a
final JSON artifact through `DAG_REVIEW_OUTPUT` (Codex uses its final-response
artifact). Other harnesses must write that artifact explicitly. Transcript text
alone cannot authorize recovery. FlowRunner validates the response identity,
quoted diagnostic and owned source evidence, rejects source mutation and any
proposed new command/authority, then routes an eligible diagnosis through the
existing guarded node or checkpoint repair. All original checks still run.

Claims and responses survive resume. A completed diagnosis can be reused only
for the identical failure/source authority; an interrupted or rejected claim is
never dispatched again for that identity. Investigator PIDs participate in the
existing orphan inspection/cleanup. Independent work keeps its existing slots.
Environment/authentication/quota failures, human approvals, known dependency
problems, acceptance gaps, oversized work and exhausted repair budgets retain
their established routing.

An explicit final-review rejection can use the same investigator. The reviewer
cites an exact repository file, and the investigator confirms a concrete defect
with a quote from the rejection and a matching excerpt from that file. Flow 3
requires one completed owner and an editable file. It can dispatch one such
repair per run using a round from the existing checkpoint repair pool. The repair
may edit only that file. The runner reruns the final checks and independent review
on the resulting source, and the original rejection remains in review history.
Per-task re-review shows the repaired file at that revision alongside the owner's
original file scope.
Disputed findings, protected inputs, missing verdicts, and reviewer execution
failures hold for inspection. The recovery and follow-up review respect any
configured quota reserve. `failureInvestigation: false` disables this route.

Validation: `npm test` passed all 587 tests in 40 suites. The nine investigation
regressions simulate LLM responses while running real behavioral checks, Git
integration, process-death/resume and orphan cleanup. They cover unsafe/malformed
proposals, provider failure, unchanged retry, quota reserve, bounded unsuccessful
repair and checkpoint repair. Live-provider response behavior is not validated.
