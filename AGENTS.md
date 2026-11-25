<!-- dag-orchestrator:start -->
# DAG Orchestrator (agent instructions)

# DAG Orchestrator

## Current ordinary execution: Software DAG Flow 3.0

The user's Flow 3.0 replaces the historical ordinary execution instructions below.
See `docs/flow3.md` and the current architecture in `docs/dag-flow3.0.md`.

- Prefer many small nodes. Every node has `id`, `goal`, `depends_on`, `touches`,
  `creates`, `relies_on`, and one fast deterministic `verify` command.
- Author version 3 JSON with `title`, `nodes`, an optional common `cmd`, and
  `settings` for checkpoints, repairs, conflicts, and phase timeouts.
- `dag plan validate --plan flow.json --json` checks IDs, dependencies and cycles
  and adds unambiguous missing producer edges. Size findings are advisory.
- `dag plan compile --plan flow.json` writes a fresh run; `dag run` executes it.
  `dag init` and `dag new-run` also default to the `flow3` profile.
- Configure build/typecheck in `waveChecks` and integration/tests/spec commands
  in `finalChecks`, or use detected npm scripts. Missing checkpoint configuration
  is reported at validation time after work, never as successful acceptance.
- No per-node planning or semantic review gate and no shared setup/coding
  deadline. Frozen acceptance identity revalidation still runs at each
  checkpoint. One bounded advisory review runs alongside dispatch when
  an agent command is available; it cannot gate a worker.
- Pool slots keep warm dependencies. Straight chains reuse their worktree and
  Codex/OpenCode/Claude conversation. File overlap serializes units.
- A concrete implementation failure gets one retry preserving saved edits.
  Eligible verifier failures get one in-place repair by default, with a separate
  deadline. Unclassified check failures can receive one read-only LLM investigation
  per unchanged source/failure identity before a hold, using the configured repair
  harness and remaining repair allowance. Quota/setup/human gates remain held.
- Verified candidates survive merge failure. Resolve only conflict marker blocks;
  never rerun implementation because landing conflicted.
- Wave checks and final checks produce targeted fix nodes from actual errors.
  At most two repair rounds are available across the whole run.
- Repairs enforce owned files and protect tests/contracts/check configuration.
  No-change repairs and repeated identical failures stop. `verify_requires`
  adds safe producer edges; `checkPrerequisites` defers composed checks until
  named producers complete. Deferred checks never count as passing acceptance.
- Persist completion scope and required/optional tasks. Scoped success cannot claim
  product completion. Final acceptance failure retains completed tasks and commits.
- Freeze source, requirements, checks and declared fixtures/environment for final
  acceptance. Configured final review covers that identity; optional review stays off.
  Empty, interrupted, missing-evidence or inconclusive checks never pass.
- Keep repair authority, diagnosis/history and lifetime charges durable. Resume or
  retry cannot replenish repair limits. Use the existing scheduler/store for repair
  intents and saved-edit recovery; never add another recovery budget or scheduler.
- Each phase has a separate timeout and an idle watchdog. Log both boundaries.
- Keep existing saved runs stopped when editing their definitions. Never reset
  attempts or acceptance by hand. `dag retry` preserves a merge candidate;
  editing the node definition clears it.

## Historical APIs and controller reference

The remaining sections document `lean`/legacy profiles and factory controllers.
Their planning/reviewer/deadline rules do not apply to Flow 3.0 runs.

Global CLI: `dag`. If it is missing, install it from this repository:
`pnpm install && pnpm build && npm link` (or run `node dist/cli.js …`).

Each project owns one run file — `./dag.run.json` plus a `dag.run.d/` sidecar
(state, events, logs). One hub process can serve many projects: `/` lists
them, `/r/<runId>` shows one run scoped end to end. `dag new-run` archives the
active run so history stays in the project folder.

## Ground rules

- Work in the current project directory; `--file` defaults to `./dag.run.json`.
- Pass `--json` for anything you need to parse.
- While a run is active the run file is locked. Do not edit tasks then —
  wait, or stop the run first. `dag add` will refuse with the lock holder.
- Prefer many small, independently verifiable tasks over one big task.
- Keep every task inside the decomposition budget: a spec of at most 800
  characters of authored brief, at most 2 acceptance criteria, and one
  independently verifiable output concern. `dag plan validate` enforces these as `scope.oversized`,
  `scope.acceptance` and `scope.concerns`. Fifty small tasks beat ten that
  fail — split instead of writing one long brief.

## Inspect first

```bash
dag status --json          # counts, ready, blocked, stuck reasons
dag list --json --limit 200
dag ready --json           # what would launch right now
dag log --n 20             # event history
```

## Decompose specifications

For new spec-to-task plans, author a canonical version 2 planning manifest
(see `docs/planning-contract.md`) before creating executable tasks.

1. Preserve every original requirement and criterion in the registry. Split
   implementation by one observable output behavior; give each task only its
   own one or two achievable acceptance criteria and executable checks.
2. Keep title, objective, review boundary, owned criterion text, constraints,
   input/output contracts and named concerns within 800 characters combined.
   Related output files may share a `concern` describing that same behavior;
   tests stay with their implementation. Do not hide unrelated work in a label,
   truncate acceptance, or move required work into uncounted context.
3. Wire only actual producer/consumer prerequisites. Put composed acceptance
   in small downstream verification tasks after all contributors.
4. Run `dag plan validate --plan plan.json --json`. Split every task with
   `scope.oversized`, `scope.acceptance` or `scope.concerns`, preserve coverage
   and revalidate until it passes. Do not raise `sizing` to avoid splitting
   unless the user explicitly requests a different budget.
5. Run independent `dag plan review` when required, then `dag plan compile`
   into a fresh run file. There is no task-count cap: fifty bounded tasks are
   preferable to ten oversized tasks. Existing runs use stopped amendments.

The limits apply to canonical plans. Legacy `dag add` remains a manual task
entry point; it does not perform decomposition or enforce these budgets.

## Create tasks

```bash
dag add --title "Build the parser" \
  --spec "Inputs: docs/TECH_SPEC.md sections 2-3. Outputs: src/parser.ts with parse(). Acceptance: pnpm test src/parser.test.ts passes." \
  --deps task_ab12cd34 --cmd "pnpm test src/parser.test.ts" \
  --retries 2 --timeout 1800 --silence 600 --json
```

Spec rules — self-contained so a worker never asks questions or enters plan mode:

- **Inputs**: files/interfaces to read, which deps it builds on.
- **Outputs**: exact files or commands produced.
- **Acceptance**: a runnable check (test command, expected output/exit code).
- Imperative sentences. No "investigate", "as appropriate", "consider".
- Budget: at most 800 characters of authored brief, at most 2 acceptance
  criteria, one output concern. Split into as many bounded tasks as needed.

`--cmd` is required for auto-runs. A task without `cmd` is manual: the runner
skips it and the viewer marks it done by hand.

## Wire the graph

- `--deps id1,id2` enforces order; independent tasks run in parallel up to
  `--concurrency`.
- Human approval gates: `dag gate --id X --question "Ship it?"`, then
  `dag approve --id X` / `dag reject --id X`.
- Edit anything, any time: `dag edit --id X --spec ... --deps a,b`,
  `dag rm --id X`.

## Depend minimally — keep the graph wide

- Each task depends ONLY on tasks whose outputs it directly consumes
  (files it reads, APIs it calls, evidence it grades). Never depend on the
  full chain above a task.
- A mid-tier task that needs only the root contracts depends only on the
  root — not on every sibling in between. Chaining everything behind one
  predecessor means one stalled task blocks the whole run.
- After wiring, run `dag lint` (and `dag layers` for the wave view):
  - `redundant-dep`: drop the transitive edge, keep the true prerequisite.
  - `long-chain` (6+ tasks deep) / `narrow` (never more than 1 wide):
    fan independent tasks out from their real prerequisite.
  - `blast-radius`: one task blocking half the run means its downstream
    deps are over-claimed — re-check each one.
- `dag add` / `dag edit` warn on redundant deps immediately.
  `dag lint --strict` exits 1 while warnings remain — use it pre-run or in CI.

## Run

```bash
# Foreground: waits, prints events, exits 1 if anything failed/unfinished
dag run --concurrency 4
dag run --only task_a,task_b          # scoped run
dag run --on-dep-failure skip         # failures don't strand descendants
dag run --gates skip --max-hours 8    # unattended policy + budget
```

Set `--retries N` (extra attempts with exponential backoff) and
`--timeout`/`--silence` (hard cap; no-output stall) per task or per run.
Timeout and stall failures are retried automatically while attempts remain.

## Watch (one browser window per project)

```bash
dag launch --dir C:\path\to\project --open   # stable port, opens browser
dag launch --all --open                      # every registered project
dag servers                                  # list URLs + pids
dag servers --stop --all
```

Or single project: `dag serve --open`.

## Unattended / after a crash

```bash
dag serve --auto-resume --kill-orphans   # recover + start, no clicking
dag resume                               # just requeue interrupted tasks
dag kill-orphans                         # reap processes from a dead run
                                         # resume reaps pids recorded by the dead run by default;
                                         # --keep-orphans opts out
```

## Schedule runs (A first, then B)

```bash
dag schedule add --file C:\a\dag.run.json --name a --concurrency 8
dag schedule add --file C:\b\dag.run.json --name b --after a
dag schedule add --file C:\c\dag.run.json --name c --at "2026-09-16 01:00" --after b
dag scheduler            # runs them one at a time, in order
dag schedule list        # job ids, statuses, chains
dag schedule rm <job>
```

If a predecessor fails, its dependents are marked `blocked`, not run.

## Recovery — never hand-reset tasks

```bash
dag retry --id X --cascade     # requeue a failed task and its failed subtree
dag retry-failed --cascade     # requeue everything that failed
dag skip-blocked               # mark blocked/gated as skipped so the run converges
dag logs --id X                # per-attempt stdout/stderr
dag logs --id X --attempt 2
```

Statuses: `pending | ready | running | completed | failed | skipped`
(derived: `blocked`, `gated`). Failure kinds: `exit | spawn | timeout |
stalled | killed | manual | interrupted`. Exit codes and results are recorded
on every failure; `dag run` exits 1 when anything failed or is unfinished.

## Agents as workers

`--cmd` accepts any non-interactive shell command. To put an agent on a task,
write the spec to a file in the task or inline it:

```bash
dag add --title "Implement auth" --spec "..." --cmd "opencode run \"Implement auth per docs/TECH_SPEC.md\"" --json
```

Keep commands non-interactive; the runner detects output silence and kills at
the timeout. `--model` / agent flags belong inside the command.

### Fallback across tools (chains)

Instead of hand-writing a command, point a task at a harness preset and give it
an ordered chain — attempt 1 uses the first tool, attempt 2 the next:

```bash
dag harness list                                       # what is installed
dag set --all --harness-chain "opencode:provider/model:xhigh,codex,claude:sonnet"
dag settings --harness-chain "opencode,codex"          # run-wide default
```

- The chain owns the command: presets supply `cmd`/`planCmd`, each candidate
  supplies its own model (`harness:model:variant`; model ids are
  provider-specific, so never reuse one across tools).
- The chain length sets the attempt budget: 3 candidates = at least 3 attempts,
  even if `--retries` says 1.
- An attempt hands over on a thrown failure (spawn/timeout/stall), a review
  rejection, or a non-zero exit. Exit codes count as failures unless a
  reviewer/`--review-cmd` is judging the work (agents often exit non-zero after
  doing the work); `failOnNonZeroExit` overrides, and the policy is applied
  once, before reviewers and before anything merges.
- `dag settings --fail-on-exit | --no-fail-on-exit | --auto-fail-on-exit`
  overrides that policy. Prefer a reviewer with `verdict: exit-code` when exit
  codes must be decisive.
- `dag show` and the viewer mark which candidate the last attempt used
  (`harness`), so a fallback is visible in the run's history.

## Worktree isolation (parallel agents)

Parallel tasks editing one working tree will collide. `--worktree task` gives
every task its own git worktree on a per-run integration branch, so agents
never touch the caller's checkout:

```bash
dag settings --worktree task --concurrency 3
dag run --worktree task --concurrency 3
```

- A snapshot commit of the *current* working tree (dirty edits + untracked
  files) is the base, so uncommitted work is visible to the agents.
- Each task runs in its own worktree, commits its changes, and merges into
  `dag/<runId>`. A downstream task branches after its deps merged, so it sees
  their work.
- A merge conflict is redone on the new base (bounded by `mergeRounds`,
  default 2), not charged against command retries. It only fails the task
  after those redos.
- The user's branch is untouched: review with `git log dag/<runId>` and merge
  it when satisfied. Failed tasks keep their branch for inspection.
- If isolation cannot be set up, the run refuses to start rather than letting
  agents loose in the real tree.

## Planning phase (plan → work → review)

`--plan-cmd` runs *before* the task's command. Its output is captured on the
task and written to a plan file, both available to the work command as
`{plan}` (inline text) and `{planFile}` (absolute path):

```bash
dag set --match "^D-[2-7]" \
  --plan-cmd "opencode run --auto -m opencode-go/muse-spark-1.3-contributor --variant xhigh --agent plan Produce a step-by-step implementation plan (files to touch, order, checks) for: {spec}" \
  --cmd "opencode run --auto -m opencode-go/muse-spark-1.3-contributor --variant xhigh Implement this. A plan is at {planFile}; follow it, deviate only if it is wrong. Task: {spec}" \
  --review-cmd "opencode run --auto -m opencode-go/muse-spark-1.3-contributor --variant xhigh Inspect the working tree and verify this acceptance criterion is genuinely met (run the checks). Reply FAIL and say what is missing if not: {spec}" \
  --review-rounds 1
```

A planning phase that fails fails the task (`failureKind: plan`) and the work
command never runs — a plan you asked for is not optional. Tokens usable
anywhere in a command: `{id}`, `{title}`, `{spec}`, `{plan}`, `{planFile}`,
`{deps}`, `{depsAll}`, `{depsFile}`.

## Grounding reviewers in upstream evidence

`{deps}` inlines what each **direct** dependency actually produced (status,
result, review verdict, branch/commit). `{depsAll}` is a compact roll-up of
every transitive upstream task. `{depsFile}` is a markdown file with both.
This is what makes an integration check grade claims against the graph rather
than vibes:

```bash
# A verifier that knows what the wave delivered (note {depsAll}).
dag set --match "^D-8" --cmd "opencode run --auto -m <model> --variant xhigh \
  You are the convergence verifier. Evidence from every upstream task: {depsAll} \
  Inspect the working tree, run the phase checks, reply FAIL naming incomplete tasks: {spec}"

# A reviewer that checks the artifact against what upstream promised.
dag set --match "^D-[2-7]" --review-cmd "opencode run --auto -m <model> --variant xhigh \
  Verify this acceptance criterion against the real files. Upstream produced: {deps} \
  Reply FAIL with specifics if it is not genuinely met: {spec}"
```

## Reviewer agents (postconditions)
A `--review-cmd` runs after the task's command succeeds. Exit 0 accepts the
work; non-zero rejects it and the task is redone (bounded by
`--review-rounds`, default 0 = one review pass, no redo). A reviewer that
times out or stalls fails the task outright — that is infrastructure, not a
verdict.

```bash
# An agent verifies the artifact before the task can complete.
dag add --title "Implement parser" --spec "..." \
  --cmd "opencode run \"Implement parser per docs/TECH_SPEC.md\"" \
  --review-cmd "opencode run \"Read src/parser.ts and run pnpm test src/parser.test.ts. Exit 1 if it does not meet the spec.\"" \
  --review-rounds 2 --json
```

## Tasks about tasks (chain reviews)

Some work is not "implement X" but "review what those tasks did". A chain
review task covers other tasks; its instruction is generated from their real
state when it runs.

```bash
dag layers                                   # dependency waves in this run
dag chain-review --wave 3 --batch 10         # one wave, 10 tasks per reviewer
dag chain-review --from <id> --depth 2       # a task and its dependency cone
dag chain-review --all --batch 25            # 500 tasks -> 20 reviewers
```

- It depends on what it covers (so it runs after them) and is a normal graph
  node: visible, retryable, skippable.
- The spec is a template rendered at run time: `{coverage}`,
  `{coverageManifest}`, `{coverageDir}`, `{coverageStat}`,
  `{coverageFiles}`. A bundle with a manifest and one diff per covered task is
  written to `dag.run.d/reviews/chain-<id>/` so a reviewer can work
  incrementally.
- Its VERDICT decides: FAIL fails it with kind `review` and feeds the reason
  into `{lastRejection}` for a retry. Chain tasks are never themselves
  reviewed by the end-of-run review.

Use it for cross-task problems: each task locally right, the combination wrong.

## End-of-run code review

Reviewers above judge one task while it runs. An **end-of-run review** happens
after the whole run converges: one reviewer agent per completed task (or one
for the entire run), looking at the merged diff with fresh eyes.

```bash
dag settings --final-review per-task --final-review-rounds 1
dag settings --final-review-cmd "opencode run --auto \"Review the diff in {diffFile}. End with VERDICT: PASS or VERDICT: FAIL: reason\""   # optional
dag final-review --mode per-task        # run (or re-run) it after the fact
```

- The diff, file list and change summary land in
  `dag.run.d/reviews/<taskId>.diff`; the reviewer must end with the verdict line.
- A FAIL with rounds left requeues the task with the review notes as
  `{lastRejection}` - a real fix attempt; with no rounds left the task fails
  with kind `review`. Passing tasks are not re-reviewed.
- Per-task review needs `--worktree task` (that is what makes a diff
  attributable). Without isolation the whole run is reviewed instead.
- A run-level verdict is advisory: reported, and the run exits non-zero.
- Extra tokens for a custom reviewer: `{diffFile}` `{diffBase}` `{diffHead}`
  `{diffStat}` `{files}`.

## Integration agents (repair upstream)

An integration node depends on several tasks and checks that their outputs
mesh. Scaffold one with `dag review` — it generates the spec (listing the
upstream tasks and their results), sets the deps, and defaults
`--repair-rounds 1`, so a permanent failure requeues the upstream plus itself
instead of dying:

```bash
dag review --of task_api,task_client \
  --cmd "pnpm test integration" \
  --title "integration: API + client agree" \
  --repair-rounds 1 --json
```

Review an existing task alone (postcondition, no upstream repair):

```bash
dag review --id task_parser --review-cmd "pnpm test src/parser.test.ts" --review-rounds 2
```

Inspect any task's state, verdict, and logs from inside a worker:
`dag show --id task_x --json`.

Events to watch: `task-review` (verdicts), `task-repair` (upstream requeued),
`task-stall-warning` (quiet worker), all visible in `dag log` and the viewer.

## Liveness

- Silence watchdog: a running task killed after `--silence` seconds with no
  stdout/stderr, retried while attempts remain.
- Heartbeats: a worker that writes files instead of streaming output can call
  `dag heartbeat --id <task>` (any language, any tool) to prove liveness and
  avoid the stall kill.
- Setup: `dag settings --silence 600 --timeout 3600 --notify "<cmd>"`.

## Notifications while you are away

`notifyCmd` runs on `task-fail`, `task-timeout`, `task-stalled`, `run-stop`,
and `run-end`, with `DAG_EVENT`, `DAG_TASK`, `DAG_MESSAGE`, `DAG_FILE`,
`DAG_RUN` in its environment:

```bash
dag settings --notify "curl -s -X POST -d \"$DAG_EVENT $DAG_TASK\" https://example.com/hook"
```

## Reviewers and prepare (recent)

- A task can carry **several reviewers**, each with its own verdict:
  `dag reviewer add --id X --name regression --cmd "uv run pytest -q" --when always --verdict exit-code`,
  `--name contract --cmd "opencode run … End with VERDICT: PASS or VERDICT: FAIL: reason" --when diff-lines>250`.
  `when` is `always | on-reject | diff-lines>N | diff-touches:glob,glob` (clauses ANDed with `;`).
  Agent reviewers must end with `VERDICT: PASS` or `VERDICT: FAIL: reason`; no verdict fails closed.
- Worktrees have no `.venv`/`node_modules` (they are not in git), so set a prepare step:
  `dag settings --worktree-prepare "uv sync --directory backend --frozen"`.
- Review rejection reasons are fed back to the redo prompt via `{lastRejection}`.

## One host, many projects

`dag serve` (no `--file`) is a hub over every registered project:
`/` lists projects and their runs; `/r/<runId>` shows exactly one run.
`dag serve --file dag.run.json` still focuses a single run.

Runs live in the project folder and history is kept beside it:

```bash
dag new-run --objective "next plan"   # archive the active run, start fresh
dag runs                             # active + archived runs with counts
```

Archived runs are read-only history; starting one is refused. Each run has its
own runner and lock, so runs in different projects proceed concurrently.
<!-- dag-orchestrator:end -->
