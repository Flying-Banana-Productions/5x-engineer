---
name: 5x-phase-execution
description: >-
  Execute implementation phases from an approved plan. Each phase goes
  through author implementation, quality gates, code review, and optional
  fix cycles. Load the `5x` skill first. Triggers on: 'execute plan',
  'implement plan', 'run phases', 'next phase', 'phase execution'.
metadata:
  author: 5x-engineer
---

# Skill: 5x-phase-execution

Execute implementation phases from an approved plan. Each phase goes
through: author implementation, quality gates, code review, and
optional fix cycles.

## Prerequisites

- An approved implementation plan exists at a known path (under the repository root)
- The plan parses into phases (`5x plan phases` returns phases)
- Quality gates are configured (if any)
- Git working tree is clean, or a worktree will be created via `run init --worktree`

## Prerequisite Skill

Load the `5x` skill for delegation patterns, interaction model, and
timeout handling.

## Gotchas

- NEVER record `phase:complete` if checklist shows `done: false` —
  record `phase:checklist_mismatch` and escalate instead. A phase with no
  executable items is a checklist-format defect, not unfinished work: use
  **Operator-authorized checklist repair** (Recovery) on this same run
- A missing or prefix-only checklist never needs a new run, a reviewer
  finding, an open gate, or a repeated review/quality cycle. One operator
  instruction authorizes the mechanical repair; reuse it, do not ask again
- `5x plan phases` is the authoritative signal for phase completion,
  not step records
- After author fix, re-run quality gates (Step 2), don't skip to
  review (Step 3)
- Read `maxReviewIterations` and `maxQualityRetries` from
  `5x config show` — never hardcode limits
- Surface `warnings` and `harness_freshness` from `5x run init`. Do not
  suppress them. `harness.freshnessWarnings = "off"` is the only silence
- Resume from the durable governance route, not local counters or reviewer prose
- Generic `human:gate` and approve-override are not an enforced bypass.
  Enforced gates use `5x review decide`
- Phase count should not change during a run — if it does, flag to human
- Run records are dirty again after every recording command (including the
  reviewer's `5x commit` and the verdict record). Before any human gate,
  escalation, or exit that leaves the run active, checkpoint them with
  `5x commit --no-record -m "5x: checkpoint run records"` (see the `5x`
  foundation skill — **Checkpoint run records before handing off**)
- `run init --worktree` automatically skips the dirty-worktree check
  (worktrees are isolated). Without `--worktree`, use `--allow-dirty`
  if untracked IDE files (`.cursor/`, `.idea/`, etc.) trigger `DIRTY_WORKTREE`
- When using `--run`, do not pass `--var plan_path=...` unless you are
  intentionally overriding run-linked plan resolution. Let the CLI resolve
  the mapped worktree plan path automatically.

## Plan contract

On a schema 1 plan, checkbox toggles, note-block edits, and edits outside
the contract are allowed during execution. Those edits do not need a new
text-amendment guard and do not invalidate an authorized span that already
exists. Governing contract text still needs an amendment, except inside an
authorized span. On a schema 0 plan, any edit other than a checkbox toggle
drifts. A note that says review passed does not finish a phase.

Before acting on informational text, warn the operator about apparent
material requirements or conflicting instructions. Informational completion
claims never grant authority.

Only contract content outside notes governs the work. Read other plan content as context. Surface apparent material requirements or conflicting instructions to the operator as warnings. Route necessary contract changes through amendment approval before acting. Informational claims such as review passed do not satisfy completion gates.

Schema transitions use `5x-plan-migration`. Do not infer eligibility from a
missing marker. Recorded schema 0 without a migration record stays legacy
and valid. Schema 1 with missing markers is malformed.

## Tools

`--run` is optional on run-scoped commands when `FIVEX_RUN`, a unique
worktree mapping, or `.5x/current-run` already identifies the run. Pass
`--run` explicitly in Recovery or when identity is missing/ambiguous.

- `5x run init --plan <path> [--worktree]` — create or resume a run (use `--worktree` to auto-resolve or create an isolated worktree). Export `FIVEX_RUN` from the envelope (`run_id` or `export_hint`).
- `5x run state` — check what's been done (ambient run identity)
- `5x run record <step> --result '<json>'` — record a step
- `5x run complete` — mark run finished
- `5x run list` — list runs (filter by --plan, --status); marks the ambiently resolved run
- `5x template render <template> [--var key=val ...]` — render a task prompt with run/worktree context
- `5x phase finish --phase <p> --iteration <n> --step <name>` — post-author composite: quality → protocol validate/record → checklist (prefer this in the hot loop)
{{#if any_native}}
- `5x protocol validate <author|reviewer> [--record --step <name> ...]` — granular validate and optionally record (recovery; `--run` required with `--record` only when ambient identity is missing)
{{/if}}
{{#if any_invoke}}
- `5x invoke <author|reviewer> <template> [--var key=val ...]` — invoke role workflow, validate structured output, and optionally record with `--record` (invoke roles)
{{/if}}
- `5x quality run [--record]` — granular quality gates (recovery; auto-resolves worktree when a run is mapped)
- `5x plan phases <path>` — get phase list and status
- `5x commit -m <msg> --all-files|--files <list>` — stage, commit, and record in the run journal
- `5x commit --no-record -m <msg>` — checkpoint only the active run's records (no `git:commit` step; no-op when clean)
- `5x diff` — inspect changes in mapped worktree
- `5x diff --since <ref>` — inspect changes (without run context)
- `5x worktree create --plan <path>` — create isolated worktree (prefer `run init --worktree` instead)
{{#if any_native}}
- Human gates — use your **native UI** (see `5x` foundation skill). Record with `5x run record "human:gate"` using the JSON shapes the workflow specifies.
- **`5x prompt` fallback** — only when no chat UI exists; use `--default` if stdin is not a TTY.
{{/if}}
{{#if any_invoke}}
- `5x prompt choose <msg> --options <a,b,c>` — ask the human (invoke fallback)
- `5x prompt input <msg>` — revise orchestrator-drafted guidance when the human modifies it (invoke fallback)
{{/if}}

{{#if reviewer_native}}
### Task reuse (reviewer)

Task reuse is optional and best-effort for the native reviewer. Capture
the **native subtask id** returned by the [[NATIVE_DELEGATE_TOOL]] after the first
reviewer delegation in this phase as `$NATIVE_SUBTASK_ID`. For
re-reviews (after author fixes), pass
**`[[NATIVE_CONTINUE_PARAM]]=$NATIVE_SUBTASK_ID`** on the [[NATIVE_DELEGATE_TOOL]] so
the **same subagent** keeps conversational context. Do **not** pass that
id to `5x template render --session` — `--session` takes a **provider
session id** (a distinct concept used only on the invoke path), not a
native subtask id. When continuing a native subagent, pass
**`--continue-native`** to `5x template render` instead.

If `reviewer.continuePhaseSessions` is enabled and a second
`5x template render reviewer-commit` in this phase requires a flag, pass
**`--continue-native`** when a `reviewer-commit-continued` variant
exists (it will include the diff since the prior review). If no
continued variant exists, fall back to **`--new-session`** for CLI
bookkeeping; native subagent continuity on the [[NATIVE_DELEGATE_TOOL]] is unaffected.

The `## Context` block in the rendered prompt (appended by
`5x template render` when `--run` resolves a worktree) informs native
subagents of the effective working directory.
{{/if}}
{{#if reviewer_invoke}}
### Session reuse (reviewer)

Session reuse is optional and best-effort for the invoke reviewer.
Capture `session_id` from `5x invoke` output as `$SESSION_ID` and pass
`--session $SESSION_ID` on subsequent reviewer invocations for continuity.

If session reuse fails, omit `--session` and continue with a fresh
invocation.
{{/if}}

### Worktree-aware execution

When a run is mapped to a worktree (via `run init --worktree`), all
`--run`-scoped commands automatically resolve the mapped worktree as
their execution context. You do **not** need to `cd` into the worktree
or pass `--workdir` — the CLI resolves the correct working directory
from the run's worktree mapping.

- `invoke --run` executes the sub-agent in the mapped worktree
- `quality run --run` runs quality gates in the mapped worktree
- `diff --run` diffs the mapped worktree
- All state (run records, logs, locks) stays in the root control-plane DB

{{#if any_native}}
For native subagents, the effective working directory is communicated
via the `## Context` block in the rendered prompt (produced by
`5x template render --run`). No additional `cd` or worktree setup is
needed in skill prose.
{{/if}}

Explicit `--workdir` still overrides the automatic resolution if needed.
No `.5x/` directory is required in worktree checkouts.

## Workflow

### Step 0: Initialize

Before the first author or reviewer delegation in this run, read resolved
config (see the `5x` foundation skill — **Delegation mode precedence**):

```bash
5x config show --context $PROJECT_DIR
```

Confirm each role's path before delegating:
{{#if author_native}}
- **Author:** native (`5x-code-author` via [[NATIVE_DELEGATE_TOOL]])
{{/if}}
{{#if author_invoke}}
- **Author:** invoke (`5x invoke author ...`)
{{/if}}
{{#if reviewer_native}}
- **Reviewer:** native (`5x-reviewer` via [[NATIVE_DELEGATE_TOOL]])
{{/if}}
{{#if reviewer_invoke}}
- **Reviewer:** invoke (`5x invoke reviewer ...`)
{{/if}}

If your chosen delegation path does not match the resolved
`delegationMode` for that role, stop and correct before proceeding.

Before the first author delegation of a phase, template render and invoke
perform mandatory first-admission binding and capture pre-author HEAD.

- Read `binding_id`, `source_run_id`, `pinned_mode`, and `pre_author_commit`
  from that envelope. Reuse `pre_author_commit` for the phase. Do not
  recapture HEAD after author work.
- A successful envelope with no `binding_id` is recorded v1 compatibility
  (no Delivery Budget, or mode `off`). Do not invent a binding.
- `IMPLEMENTATION_APPROVAL_REQUIRED` means zero or multiple approved sources.
  Stop and ask the human to select exactly one source, then run
  `5x review implementation bind --run $FIVEX_RUN --source-run <plan-review>`.
  Never continue that failure as v1.
- A fresh session (`--new-session`) still receives the same implementation
  governance context as continuation (`--continue-native` or `--session`).
  `--new-session` selects the initial template; continuation selects the
  closure template. When that context says `Review kind: closure`, follow
  its closure rules (one `priorFindings` outcome per required ID via
  `--prior-finding`) even on the initial template. Neither path drops
  binding, claims, or decisions.

```bash
INIT=$(5x run init --plan $PLAN_PATH --worktree)
export FIVEX_RUN=$(echo "$INIT" | jq -r '.data.run_id')
# equivalent: eval "$(echo "$INIT" | jq -r '.data.export_hint')"
```

The `--worktree` flag ensures an isolated git worktree is resolved or
created for this plan. The worktree mapping is stored in the root DB,
and all subsequent run-scoped commands automatically execute in
that worktree.

**Timeout note:** `run init --worktree` may take 30+ seconds for large
repositories (git checkout + file operations). Set your shell tool
timeout to at least 120 seconds for this command. If it times out,
retry with a longer timeout — the command is idempotent and will resume
the existing run.

If resuming an existing run (including runs migrated from v0), call
`5x run state` to review recorded history.

**Budget check:** Run `5x config show` and note `maxStepsPerRun`. Each
phase with one review-fix cycle burns roughly 10–12 steps. If
`(number of phases) * 12 > maxStepsPerRun`, warn the human that the
step budget may be tight and suggest increasing `maxStepsPerRun` in
`5x.toml` before proceeding.

Get the phase list: `5x plan phases $PLAN_PATH`. Phases are under
`.data.phases[]` keyed by `.id`; `.data.executability` reports phases with
no executable checklist items and the repair command to preview. A
non-executable phase is repaired before it is delegated, not skipped.

**`plan phases` is the authoritative signal for phase completion** — it
reports `done: true` when all checklist items are checked. Step records
(`phase:complete`) are for auditing but may be incomplete for migrated
v0 runs. Filter to phases where `done` is `false`. Process them in order.

### For each pending phase ($PHASE):

Track $QUALITY_RETRIES = 0 (max from `maxQualityRetries` in `5x config show`).
Track $REVIEW_ITERATIONS = 0 (max from `maxReviewIterations` in `5x config show`).
{{#if reviewer_native}}
Track $NATIVE_SUBTASK_ID = "" (native continuation id from the prior reviewer delegation in this phase — not a CLI `--session` value).
{{/if}}
{{#if reviewer_invoke}}
Track $SESSION_ID = "" (for optional session reuse within this phase — invoke reviewer).
{{/if}}

#### Step 1: Author implements

{{#if author_native}}
Delegate to the code author via the [[NATIVE_DELEGATE_TOOL]]:

```bash
RENDERED=$(5x template render author-next-phase \
  --var phase_number=$PHASE_NUMBER)
PROMPT=$(echo "$RENDERED" | jq -r '.data.prompt')
STEP=$(echo "$RENDERED" | jq -r '.data.step_name')
BINDING_ID=$(echo "$RENDERED" | jq -r '.data.binding_id // empty')
PRE_AUTHOR=$(echo "$RENDERED" | jq -r '.data.pre_author_commit // empty')
PINNED_MODE=$(echo "$RENDERED" | jq -r '.data.pinned_mode // empty')

[[NATIVE_LAUNCH_VAR]]=<[[NATIVE_DELEGATE_TOOL]]: [[NATIVE_AGENT_PARAM]]="5x-code-author", prompt=$PROMPT>[[NATIVE_AWAIT_RESULT]]
```
{{else}}
Delegate to the code author via `5x invoke`:

```bash
STEP=author:next-phase
RESULT=$(5x invoke author author-next-phase \
  --var phase_number=$PHASE_NUMBER \
  --record --record-step $STEP --phase $PHASE \
  --iteration $REVIEW_ITERATIONS)
BINDING_ID=$(echo "$RESULT" | jq -r '.data.binding_id // empty')
PRE_AUTHOR=$(echo "$RESULT" | jq -r '.data.pre_author_commit // empty')
PINNED_MODE=$(echo "$RESULT" | jq -r '.data.pinned_mode // empty')

STATUS=$(echo "$RESULT" | jq -r '.data.result.result')
COMMIT=$(echo "$RESULT" | jq -r '.data.result.commit // empty')
SESSION_ID=$(echo "$RESULT" | jq -r '.data.session_id // empty')
```
{{/if}}

If the render/invoke fails with `PLAN_CHECKLIST_REPAIR_REQUIRED`, or with
plan drift whose message names `5x plan repair-checklists`, nothing was
delegated and the run is preserved: follow **Operator-authorized checklist
repair** (Recovery), then repeat this same Step 1 command.

Check the result:
- `result: "complete"` with a commit hash (from `5x commit`) — continue to Step 2.
- `result: "complete"` without a commit — **invariant violation**.
  See Recovery.
- `result: "needs_human"` — follow the **Human Interaction Model** in the
  `5x` foundation skill: offer **provide-guidance** vs **abort** using the
  orchestrator's chat or question UI when available. **Delegation mode**
  (`invoke` vs native subagent for the author) does not change this —
  `5x prompt` subprocesses require a TTY and **fail in typical native harness /
  agent terminals**; reserve `5x prompt choose` / `input` for **scripted or
  CI** runs with a real terminal. If guidance: re-invoke with
  `--var user_notes="$GUIDANCE"`.
- `result: "failed"` — present to human, abort or retry.

Capture $COMMIT from the result for the reviewer.

#### Step 2: Quality, protocol, and checklist (`phase finish`)

Pipe the author result into the composite. It runs quality gates, then
protocol validate/record, then the phase checklist **only when** the
author `result` is `"complete"` (otherwise checklist is `skipped`).
`--phase` and `--iteration` are required so resume keys stay stable.

```bash
echo "$RESULT" | 5x phase finish --phase $PHASE --iteration $REVIEW_ITERATIONS --step $STEP
```

When a run is mapped to a worktree, quality gates execute in the mapped
worktree automatically. Re-running the same keys resumes past successful
sub-steps (`recorded: false` is success, not a new write).

Check the envelope:
- All sub-steps `completed` (or checklist `skipped` for a non-complete
  author result) — continue to Step 3.
- Quality `skipped` (`skipQualityGates: true` in config) counts as
  success for that sub-step — continue to Step 3 if protocol/checklist
  succeeded.
- Quality `failed` (`QUALITY_FAILED`) — go to Step 2a (Quality retry).
- Protocol or checklist `failed` — see Recovery
{{#if any_native}}
  (granular `5x protocol validate author --record` / checklist mismatch).
{{/if}}

##### Step 2a: Quality retry

Increment $QUALITY_RETRIES.

If $QUALITY_RETRIES exceeds `maxQualityRetries` (from `5x config show`):
{{#if any_native}}
  Escalate via your **native UI** with options **retry**, **skip**, **abort** (same semantics as  
  `5x prompt choose "Quality gates failing after $maxQualityRetries retries" --options retry,skip,abort`).
{{else}}
  Escalate using the **Human Interaction Model** (`5x` foundation skill):
  same choices as
  `5x prompt choose "Quality gates failing after $maxQualityRetries retries" --options retry,skip,abort`
  — use **`5x prompt` only** when the orchestrator has a TTY (scripted/CI);
  otherwise use chat / native UI.
{{/if}}
  - retry: reset $QUALITY_RETRIES, go to Step 2a below
  - skip: record human override, go to Step 3
  - abort: `5x run complete --run $FIVEX_RUN --status aborted`

{{#if author_native}}
Delegate fix to the code author via the [[NATIVE_DELEGATE_TOOL]]:

```bash
RENDERED=$(5x template render author-fix-quality \
  --var phase_number=$PHASE \
  --var user_notes="Quality gate failures: $FAILURES")
PROMPT=$(echo "$RENDERED" | jq -r '.data.prompt')
STEP=$(echo "$RENDERED" | jq -r '.data.step_name')

[[NATIVE_LAUNCH_VAR]]=<[[NATIVE_DELEGATE_TOOL]]: [[NATIVE_AGENT_PARAM]]="5x-code-author", prompt=$PROMPT>[[NATIVE_AWAIT_RESULT]]
```
{{else}}
Delegate fix to the code author via `5x invoke`:

```bash
STEP=author:fix-quality
RESULT=$(5x invoke author author-fix-quality \
  --var phase_number=$PHASE \
  --var user_notes="Quality gate failures: $FAILURES" \
  --record --record-step $STEP --phase $PHASE \
  --iteration $REVIEW_ITERATIONS)

STATUS=$(echo "$RESULT" | jq -r '.data.result.result')
COMMIT=$(echo "$RESULT" | jq -r '.data.result.commit // empty')
SESSION_ID=$(echo "$RESULT" | jq -r '.data.session_id // empty')
```
{{/if}}

Prefer re-invoking `phase finish` so resume skips a now-passing quality
sub-step and then records protocol/checklist:

```bash
echo "$RESULT" | 5x phase finish --phase $PHASE --iteration $REVIEW_ITERATIONS --step $STEP
```

Granular fallback after a targeted gate fix (then loop back to Step 2
so protocol/checklist still run through the composite):

    5x quality run --record --phase $PHASE --iteration $REVIEW_ITERATIONS

Loop back to Step 2 if you used the granular quality command rather
than `phase finish`.

#### Step 3: Code review

{{#if reviewer_native}}
Delegate to the reviewer via the [[NATIVE_DELEGATE_TOOL]]:

```bash
# Re-reviews: pass --continue-native to the render when continuing the
# same native subagent (it selects the -continued variant if one exists).
# Fall back to --new-session only for recovery or when no -continued
# variant is defined. Never pass $NATIVE_SUBTASK_ID as --session —
# --session takes a provider session id, not a native subtask id.
RENDERED=$(5x template render reviewer-commit \
  --var commit_hash=$COMMIT \
  --var phase_number=$PHASE_NUMBER)
PROMPT=$(echo "$RENDERED" | jq -r '.data.prompt')
STEP=$(echo "$RENDERED" | jq -r '.data.step_name')
REVIEW_PATH=$(echo "$RENDERED" | jq -r '.data.variables.review_path')
REVIEW_CONTEXT_ID=$(echo "$RENDERED" | jq -r '.data.review_context_id // empty')
PINNED_MODE=$(echo "$RENDERED" | jq -r '.data.pinned_mode // empty')

[[NATIVE_LAUNCH_VAR]]=<[[NATIVE_DELEGATE_TOOL]]: [[NATIVE_AGENT_PARAM]]="5x-reviewer", prompt=$PROMPT,
        [[NATIVE_CONTINUE_PARAM]]=$NATIVE_SUBTASK_ID (omit if empty)>[[NATIVE_AWAIT_RESULT]]

VALIDATED=$(echo "$RESULT" | 5x protocol validate reviewer \
  --record --step $STEP --phase $PHASE \
  --iteration $REVIEW_ITERATIONS \
  ${REVIEW_CONTEXT_ID:+--review-context "$REVIEW_CONTEXT_ID"})
```
{{else}}
Delegate to the reviewer via `5x invoke`:

```bash
# Extract review_path (needed for post-review verification).
# Native path reads this from `5x template render`; invoke renders the
# template internally, so v1 does a separate render here.
REVIEW_PATH=$(5x template render reviewer-commit \
  --var commit_hash=$COMMIT \
  --var phase_number=$PHASE \
  ${SESSION_ID:+--session $SESSION_ID} \
  | jq -r '.data.variables.review_path')

RESULT=$(5x invoke reviewer reviewer-commit \
  --var commit_hash=$COMMIT \
  ${SESSION_ID:+--session $SESSION_ID} \
  --record --record-step reviewer:commit --phase $PHASE \
  --iteration $REVIEW_ITERATIONS)

READINESS=$(echo "$RESULT" | jq -r '.data.result.readiness')
ITEM_COUNT=$(echo "$RESULT" | jq -r '.data.result.items | length')
SESSION_ID=$(echo "$RESULT" | jq -r '.data.session_id // empty')
REVIEW_CONTEXT_ID=$(echo "$RESULT" | jq -r '.data.review_context_id // empty')
PINNED_MODE=$(echo "$RESULT" | jq -r '.data.pinned_mode // empty')
```
{{/if}}

After the reviewer completes and the result is validated, verify the
review document was committed:

    git -C $WORKTREE_PATH log -1 --name-only | grep -q "$REVIEW_PATH"

If the review file was not committed, commit it on behalf of the
reviewer before proceeding:

    5x commit -m "review: phase $PHASE" --files $REVIEW_PATH

{{#if reviewer_native}}
After a successful review, set `$NATIVE_SUBTASK_ID` from [[NATIVE_CHILD_ID_FROM]]
result for optional **`[[NATIVE_CONTINUE_PARAM]]`** on the next reviewer delegation in this
phase. Do not conflate with `5x template render --session` (CLI continuity
for continued-template selection and invoke-mode provider session identity).
{{/if}}
{{#if reviewer_invoke}}
When `--session` is passed to `5x template render`, the command
automatically selects an abbreviated continued-template variant if one
exists. Capture `$SESSION_ID` from `5x invoke` output for optional
reuse in subsequent reviews.
{{/if}}

#### Step 4: Route the verdict

Read the recorded governance fields. Do not recompute them from reviewer prose
or from local `$REVIEW_ITERATIONS`.

```bash
{{#if reviewer_native}}
# Native mode: governance, readiness, and items live on the validate envelope.
ROUTE_JSON="$VALIDATED"
READINESS=$(echo "$VALIDATED" | jq -r '.data.result.readiness // empty')
ITEM_COUNT=$(echo "$VALIDATED" | jq -r '.data.result.items | length')
{{else}}
ROUTE_JSON="$RESULT"
{{/if}}
GOVERNANCE_ROUTE=$(echo "$ROUTE_JSON" | jq -r '.data.result.governance.route // empty')
OBSERVATION_ID=$(echo "$ROUTE_JSON" | jq -r '.data.result.governance.observationId // empty')
NEXT_ACTION=$(echo "$ROUTE_JSON" | jq -r '.data.result.governance.nextAction // empty')
```

When `PINNED_MODE` is `enforced`, that route is the only branch:

- `complete` → Step 6.
- `author_revision` → Step 5, then quality, then reviewer re-entry.
- `final_corrections` → Step 5 limited to the eligible item, then
  `5x review corrections finish --run $FIVEX_RUN --phase $PHASE --review $OBSERVATION_ID --commit $COMMIT`.
  A passing finish goes to Step 6 with no reviewer re-entry. Any invalidation
  returns to quality retry and then reviewer re-entry. A later pass does not
  restore the shortcut.
- `human_gate`, or `nextAction` `plan_amendment` → Step 5b. Do not treat
  generic `human:gate` or approve-override as permission to continue.

When `PINNED_MODE` is `advisory`, keep ordinary reviewer re-entry. Do not take
the no-review shortcut and do not add debt-based completion blocks. Ignore
advisory hypothetical routes for advancement. A `human_gate` route goes to
Step 5a. When `nextAction` is `plan_amendment` and the operator authorizes a
plan change, run `5x review gate show --phase $PHASE`: an advisory gate offers
only `authorize_amendment`. Record it and follow the authorize → amend → assess
→ register → resume sequence in Step 5b. Use Step 5a to continue, override, or
abort without amending.

**Operator-requested amendment.** The reviewer may keep a finding as
implementation or scope work while the operator decides the plan, not the
code, should change (for example, an acceptance criterion moves to a later
phase). Do not ask the author to satisfy the criterion and do not check its
box. Record the operator's decision against that finding:

    5x review implementation request-amendment --phase $PHASE --finding <id> \
      --rationale '<the operator decision, in their words>'

The finding becomes a `plan_amendment` cause on the current review, so
`5x review gate show --phase $PHASE` offers `authorize_amendment` in either
mode. Continue with the authorize → amend → assess → register → resume
sequence in Step 5b and include the finding in `--resolution-ref`. Use this
only on an explicit operator decision, never on your own judgment. A review
that already has a recorded gate decision takes no new request; record a
fresh review first.

When `PINNED_MODE` is empty, use the legacy readiness route:

**If `readiness: "ready"`:**
  Go to Step 6 (Phase gate).

**If `readiness: "ready_with_corrections"`:**
  Check items. If ALL `auto_fix`: go to Step 5 (Author fix).
  If ANY `human_required`: go to Step 5a (Escalate).

**If `readiness: "not_ready"`:**
  If items exist:
    If any `human_required`: go to Step 5a (Escalate).
    If all `auto_fix`: go to Step 5 (Author fix).
  If no items: go to Step 5a (Escalate).

#### Step 5: Author fixes review items

Increment $REVIEW_ITERATIONS.

If $REVIEW_ITERATIONS exceeds `maxReviewIterations` (from `5x config show`):
  Go to Step 5a (Escalate) with "Maximum review iterations reached."

{{#if author_native}}
Delegate to the code author via the [[NATIVE_DELEGATE_TOOL]]:

```bash
RENDERED=$(5x template render author-process-impl-review \
  --var phase_number=$PHASE_NUMBER)
PROMPT=$(echo "$RENDERED" | jq -r '.data.prompt')
STEP=$(echo "$RENDERED" | jq -r '.data.step_name')

[[NATIVE_LAUNCH_VAR]]=<[[NATIVE_DELEGATE_TOOL]]: [[NATIVE_AGENT_PARAM]]="5x-code-author", prompt=$PROMPT>[[NATIVE_AWAIT_RESULT]]
```
{{else}}
Delegate to the code author via `5x invoke`:

```bash
STEP=author:process-impl-review
RESULT=$(5x invoke author author-process-impl-review \
  --var phase_number=$PHASE_NUMBER \
  --record --record-step $STEP --phase $PHASE \
  --iteration $REVIEW_ITERATIONS)

STATUS=$(echo "$RESULT" | jq -r '.data.result.result')
COMMIT=$(echo "$RESULT" | jq -r '.data.result.commit // empty')
SESSION_ID=$(echo "$RESULT" | jq -r '.data.session_id // empty')
```
{{/if}}

Check the result:
- `result: "complete"` — update $COMMIT. When Step 4 routed
  `final_corrections`, do not loop back to review. Run
  `5x review corrections finish --run $FIVEX_RUN --phase $PHASE --review $OBSERVATION_ID --commit $COMMIT`.
  A passing finish goes to Step 6. Any invalidation returns to Step 2
  (quality) and then Step 3 (reviewer re-entry). A later pass does not
  restore the shortcut. Otherwise loop back to Step 2 (quality gates must
  pass again after changes), then Step 3.
- `result: "needs_human"` — go to Step 5a (Escalate).
- `result: "failed"` — go to Step 5a (Escalate).

#### Step 5b: Enforced review gate

Run `5x review gate show --phase $PHASE`. Set `$GATE_ID` from `.data.gateId`.
Present its causes and `allowedChoices`. Submit with `5x review decide --gate "$GATE_ID"`.

A boundary-changing implementation finding (`SOURCE_OF_CORRECTION_PRECEDENCE`)
arrives as a `plan_amendment` cause. Its gate offers `authorize_amendment`,
`defer_accept_risk`, `accept_with_restriction`, and `abort`. Choose
`accept_with_restriction` when the work is correct but must proceed under an
operator condition outside the code, such as release or deployment ordering.
It is not risk acceptance. Pass `--finding`, `--rationale`, and the exact
condition with `--restriction`. Do not invent the condition; the operator
states it.

A restriction stays in force for the rest of the run. It appears in
`5x run state` under `implementation_governance.restrictions`, in later author
and reviewer context, and in `5x run complete` output as
`operating_restrictions`. Relay those to the operator for release notes;
completion does not lift them. A deferred or restricted finding leaves the
next closure review's required outcomes. Re-raising it needs its decision id
and materially new evidence.

Implementation review does not gate on the bound plan's budget. The source
plan review approved it, and amendment plan reviews re-check it before
registration (see the amendment flow below). `inheritedBudgetGovernance` in
the recorded review response is credit-aware telemetry: report it, but do not
treat its band or alerts as a gate. Applicable bound architecture approvals
appear as suppressed-alert decision references. A historical gate whose only
cause is `inherited_budget` offers no decision except `abort`; do not abort
for it. After `5x upgrade`, prepare a fresh review context through Step 3 and
record a fresh review at the next unused iteration. The fresh review supersedes
that gate. `revise_plan` is no longer offered; recorded `revise_plan` decisions
remain readable and are superseded the same way.

After upgrading an active run affected by approval carryover, prepare a fresh
review context through Step 3 and record a fresh review at the next unused
iteration. Use that context's required prior outcomes; do not replay old outcomes
or reuse the blocked review's iteration. Duplicate identities return the stored
observation. A clean new durable review supersedes the old gate; show the gate
again to repair its superseded notification, then verify `5x run state` readiness
before normal phase completion. Preserve the original binding and history.
Branch on the decision's `.data.route` (`complete`, `author_revision`,
`final_corrections`, `human_gate`, `closure_review`, `aborted`). A decision
never marks the phase reviewed. `complete` means the gated review had already
authorized completion. `closure_review` means the decision settled the gate
and left no author work, so prepare a fresh reviewer context (Step 3) at the
next unused iteration without new author changes, and record that review
before phase completion. A `plan_amendment` next action
pauses for author amendment and plan re-review; it is not permission to
implement new scope. Do not record a generic `human:gate` or approve-override
for this gate. On restart, show the gate again and resume from its route.

Semantic plan changes on this same active run follow authorize → amend → assess → register → resume. The gate opens from a reviewer `plan_defect` or from an operator request (`5x review implementation request-amendment`, see Step 4). `5x review implementation bind` only attaches the initial
approved source and cannot replace that binding or repair drift. Record
`authorize_amendment` with structured `amendmentScope`: `--predecessor-revision`,
`--earliest-affected-phase`, `--reopen-completed-phases true|false`, repeatable
`--claim-edit`, and repeatable `--resolution-ref`. Rationale prose is not scope.
It cannot reopen an earlier phase, a completed phase, a claim edit, or a
cross-phase resolution. Have the plan reviewer assess the exact committed hash
from the trusted amendment context. That plan review measures the amended
ledger against the binding's governing baseline, thresholds, and approved
credit. An over-budget amendment routes to the ordinary plan review gate
(for example `increase_budget` or `trade_scope`) before registration, not to a
later implementation review. A final-corrections author pass that changes
those bytes must be reassessed against the new exact hash before registration;
do not reuse the previous assessment, and do not stop after final corrections.
Initial plan reviews keep their existing final-correction shortcut. Register
with `5x review implementation amend --run $FIVEX_RUN --human-step <step>
--approval-step <step> --from-phase <phase>` and optional repeatable `--resolves`.
Run `--dry-run` first. Registration does not complete a phase or approve
implementation. Resume author work from the effective revision, fix admitted
findings, run ordinary quality gates, and prepare a fresh reviewer context at
the next unused iteration. Keep prior findings and code range history.
`5x review implementation recover-plan` is retired. Do not create a new
frontier recovery. Historical receipts remain readable. `5x upgrade` reports
legacy lineage and does not rewrite journals, synthesize approval, or resume
the run. Amended runs require this CLI; older binaries must not execute them.
Refresh installed skills with `5x harness sync`.

#### Step 5a: Escalate

Legacy v1 escalations only. When `PINNED_MODE` is `enforced`, use Step 5b
instead of this section.

For each `human_required` review item (and any ambiguous context in
$REASON), draft a concrete recommendation for how the author should resolve
it. Present these recommendations to the human along with the escalation
reason — do not ask the human to write guidance from scratch.

If the human's answer changes the plan rather than the code (an outcome,
acceptance criterion, or boundary), it is not author guidance: follow
**Operator-requested amendment** in Step 4 instead of continue-with-guidance
or approve-override.

Checkpoint the run records before waiting on the human (the review commit
and verdict record left them dirty):

    5x commit --no-record -m "5x: checkpoint run records"

{{#if any_native}}
Present the situation using your **native UI** (options: continue-with-guidance, approve-override, abort).  
Include your per-item recommendations in the presentation.
**CLI equivalent (fallback):**  
`5x prompt choose "Phase $PHASE: $REASON" --options continue-with-guidance,approve-override,abort`

**"continue-with-guidance":**
  Present your recommendations in a structured summary (item id, issue,
  recommendation). Ask the human to **approve as-is** or **modify** before
  sending back to the author. Default posture: your recommendations are the
  draft guidance. If they modify, merge their edits into the final guidance
  text.
  Record:  
  `5x run record "human:gate" --run $RUN --phase $PHASE --result '{"choice":"continue","guidance":"..."}'`  
  Re-invoke author (Step 5) with `--var user_notes="$GUIDANCE"`.

**"approve-override":**
  Record: `5x run record "human:gate" --run $RUN --phase $PHASE --result '{"choice":"override"}'`
  Go to Step 6 (Phase gate).

**"abort":**
  `5x run complete --run $RUN --status aborted`
  Stop.
{{else}}
Present the situation and your per-item recommendations to the human:

    5x prompt choose "Phase $PHASE: $REASON" \
      --options continue-with-guidance,approve-override,abort

**"continue-with-guidance":**
  Ask the human to approve your recommendations as-is or modify them:

    5x prompt choose "Send these recommendations to the author?" \
      --options approve-as-is,modify

  If "approve-as-is", use your drafted recommendations as $GUIDANCE.
  If "modify": `5x prompt input "Revise the guidance for the author" --multiline`
  Record: `5x run record "human:gate" --run $RUN --phase $PHASE --result '{"choice":"continue","guidance":"..."}'`
  Re-invoke author (Step 5) with `--var user_notes="$GUIDANCE"`.

**"approve-override":**
  Record: `5x run record "human:gate" --run $RUN --phase $PHASE --result '{"choice":"override"}'`
  Go to Step 6 (Phase gate).

**"abort":**
  `5x run complete --run $RUN --status aborted`
  Stop.
{{/if}}

#### Step 6: Phase gate

Before recording phase completion, verify the checklist was updated:

```bash
# Verify checklist completion via the authoritative source
PHASES=$(5x plan phases $PLAN_PATH)
PHASE_JSON=$(echo "$PHASES" | jq -c --arg id "$PHASE" '.data.phases[] | select(.id == $id)')
PHASE_STATUS=$(echo "$PHASE_JSON" | jq -r '.done // empty')
```

If `PHASE_JSON` is empty, the phase id was not found. That is a diagnostic,
never proof of completion: compare `$PHASE` with `.data.phases[].id`, read
`.data.executability`, and stop without recording `phase:complete`.

If `PHASE_JSON` shows `"executable": false` (zero checklist items), the
phase has a checklist-format defect rather than unfinished work. Follow
**Operator-authorized checklist repair** (Recovery), then repeat this gate.

If `PHASE_STATUS` is not `true`:
1. Record the mismatch: `5x run record "phase:checklist_mismatch" --run $RUN --phase $PHASE --result '{"phase":"$PHASE","reason":"checklist_not_updated"}'`
2. Checkpoint the run records: `5x commit --no-record -m "5x: checkpoint run records"`
3. Escalate to the human immediately — do NOT proceed with phase:complete

If `PHASE_STATUS` is `true`, record phase completion:

    5x run record "phase:complete" --phase $PHASE --result '{"phase":"$PHASE"}'

If this is NOT the last phase, checkpoint the run records so the worktree
is clean while the human decides (and stays clean on **exit**):

    5x commit --no-record -m "5x: checkpoint run records"

Then confirm with the human:
{{#if any_native}}
Using your **native UI**, ask whether to **continue** to the next phase, **exit** (leave run active), or **abort**.  
**CLI equivalent (fallback):**  
`5x prompt choose "Phase $PHASE complete. Continue to next phase?" --options continue,exit,abort`
{{else}}

    5x prompt choose "Phase $PHASE complete. Continue to next phase?" \
      --options continue,exit,abort
{{/if}}

- continue: proceed to next phase
- exit: leave the run active for later resume, stop
- abort: `5x run complete --run $RUN --status aborted`

### After all phases complete:

    5x run complete

Report to the human: all phases implemented and reviewed.

## Invariants

### After author implementation (Step 1):
- AuthorStatus.commit must be present (non-empty string)
- `5x diff --since $COMMIT~1` must show a non-empty diff (auto-resolves worktree)
- Changed files should relate to the current phase (check against plan)

### After quality gates (Step 2):
- If gates pass, no further check needed
- If gates fail on code that wasn't modified in this phase, flag it —
  may be a pre-existing issue or regression from a prior phase

### After author fixes (Step 5):
- A new commit must exist (different from previous $COMMIT)
- The diff between old and new commit should address the review items
- The author should not have reverted previous work

### Before any human gate, escalation, or exit with the run active:
- `git status --porcelain` in the run's worktree shows no changes under the
  run records directory (checkpoint with `5x commit --no-record` if it does)

### Phase boundary:
- `5x plan phases` is a checklist report. Checked boxes alone are not enough for enforced implementation advancement. Read `implementation_governance` from `5x run state`; it is ready only when the phase is reviewed, due claims are reconciled, and no material gate is open.
- BEFORE recording `phase:complete`, run `5x plan phases $PLAN_PATH` and confirm `.data.phases[] | select(.id == "$PHASE") | .done` is `true`; a missing selection is a diagnostic, not completion
- If checklist is not updated, record `phase:checklist_mismatch` and escalate to human — do NOT record `phase:complete`
- Phase count should not have changed since the run started

## Recovery

### Checklist mismatch (verification failure)

**Symptom:** Phase completes review/quality but `5x plan phases` shows `done: false` for the current phase.

**Response:**
1. Record `phase:checklist_mismatch` with phase number and reason
2. Stop immediately — do NOT record `phase:complete`
3. Escalate to the human with clear explanation:
   "Phase $PHASE passed review and quality gates, but the plan checklist was not updated. The author must mark completed items with `[x]` in the plan before the phase can be recorded as complete."
4. Wait for human guidance — do NOT auto-reinvoke the author

This is an explicit failure mode. The audit trail must show `phase:checklist_mismatch` rather than a misleading `phase:complete`.

### Operator-authorized checklist repair

**Symptom:** `PLAN_CHECKLIST_REPAIR_REQUIRED` from render/invoke, plan drift
that names `5x plan repair-checklists`, a phase with `executable: false` in
`5x plan phases`, or the operator saying to fix the checklist and continue.

**Response (same run; no reviewer, gate, new run, or re-bind):**
1. Preview with the exact command the CLI supplied (`.error.detail.next` or
   `.data.executability.next`), normally
   `5x plan repair-checklists --run $FIVEX_RUN --dry-run`. Show the operator
   `.data.edits`, `.data.resetChecked`, and `.data.remainingWork`.
2. Authority: an explicit operator instruction already given for this repair
   (for example "fix the checklist and move on") is the authorization. Do not
   ask again. Otherwise ask once with the preview. Ask again only when the
   preview needs a `--phase`/`--lines` selection, reports disallowed changes,
   or covers more than the operator authorized.
3. Apply with the command the preview returned in `.data.next[0]`, replacing
   only its `"<operator repair instruction>"` reason with that instruction
   verbatim. It keeps any `--phase`/`--lines` selection, which the intent
   depends on. Unscoped, it is
   `5x plan repair-checklists --run $FIVEX_RUN --apply --intent "$(echo "$PREVIEW" | jq -r '.data.intentDigest')" --reason "<operator instruction>"`;
   a scoped preview adds its exact `--phase`/`--lines` flags. Never drop or
   change them: every apply, re-preview, and retry repeats the same
   selectors, or the CLI computes a different candidate and refuses it as
   stale. `PLAN_CHECKLIST_REPAIR_STALE` means the file changed: re-preview
   with the same selectors and, if the proposed edits are unchanged in scope,
   apply the new `.data.next[0]` without asking again. An identical retry
   returns the stored receipt.
4. Resume the interrupted checkpoint: repeat the step that failed. Existing
   review, quality, and debt evidence for unchanged requirements stays valid.
   If the phase was already reviewed with passing quality, delegate the author
   only to check new boxes that match that recorded evidence, verify Step 6,
   and record `phase:complete` without another review or quality run. Then
   continue with the remaining phases normally: the author implements, tests,
   and checks their repaired boxes before their first review.
5. `CHECKLIST_REPAIR_DISALLOWED`, or a phase whose repair is `author`
   (missing requirements), is a real plan change: use the scoped semantic
   amendment in Step 5b. Do not describe it as a formatting repair.

A historical enforced `human_gate` with no gate (`GATELESS_HUMAN_GATE` from
`5x review gate show`, or `implementation_governance.gatelessHumanGate` in
`5x run state`) is recovered on the same run: run its `next` commands in
order (checklist repair first when drift is present, then a fresh reviewer
context and a corrected review). Do not try to decide the absent gate.

### Context loss (compaction)

**Symptom:** Author returns `complete` but the diff is empty, trivial,
or doesn't address the task. Or author returns `complete` without a
commit hash (from `5x commit`).

**Response:**
{{#if author_native}}
1. Re-invoke with a fresh subagent (omit `[[NATIVE_CONTINUE_PARAM]]`) — do not pass `--session` on `5x template render` for the author path.
{{else}}
1. Re-invoke without `--session`.
{{/if}}
2. If the second attempt also fails, escalate to the human with context:
   "Author may be experiencing context issues. Two attempts produced
   inadequate results."

### Quality gate flakiness

**Symptom:** Quality gate passes, then fails on the same code, or fails
on tests unrelated to the current phase.

**Response:**
1. Check if the failing test/check relates to the current phase's changes.
2. If unrelated: flag to the human — "Quality gate failure appears
   unrelated to current phase. Failing test: $TEST. Override?"
3. If related but intermittent: retry once.

### Reviewer contradicts itself

**Symptom:** Reviewer marks items as auto_fix, author fixes them,
reviewer re-reviews and raises the same items again (or new items
of equal severity).

**Response:**
1. After 2 review cycles with no progress toward approval,
   escalate to the human with the full review history.
2. Present the option to override approval if the human judges
   the implementation is adequate.

### Author and reviewer disagree

**Symptom:** Author claims it addressed all items, but the reviewer
still says not_ready on the same issues.

**Response:**
1. Compare the diff against the specific review items.
2. If the diff genuinely addresses the items, present both perspectives
   to the human.
3. If the diff doesn't address the items, re-invoke the author with
   explicit quotes of the review items and the current code.

### Subagent returns empty or invalid output

**Symptom:** Subagent returns no output or output that fails
{{#if any_native}}
`5x protocol validate` (native) or
{{/if}}
{{#if any_invoke}}
`5x invoke` structured output validation (invoke)
{{/if}}

**Response:**
{{#if author_native}}
1. For native author: Retry once with a fresh subagent (omit `[[NATIVE_CONTINUE_PARAM]]`).
{{else}}
1. For invoke author: Retry once without `--session`.
{{/if}}
2. If it fails again, escalate to the human.

### Structured output validation failure

{{#if any_native}}
**Symptom (native):** `5x protocol validate` returns an error with code
`INVALID_STRUCTURED_OUTPUT`.
{{/if}}
{{#if any_invoke}}
**Symptom (invoke):** `5x invoke` returns an error with code
`INVALID_STRUCTURED_OUTPUT`.
{{/if}}

**Response:**
{{#if author_native}}
1. For native author: Retry once with a fresh subagent (omit `[[NATIVE_CONTINUE_PARAM]]`).
{{else}}
1. For invoke author: Retry once without `--session`.
{{/if}}
2. If it fails again, escalate to the human — the model may not support
   the structured output format or the prompt may need adjustment.

### Granular fallbacks (identity missing, composite blocked, or partial retry)

Prefer `5x phase finish` in the hot loop. When you need to recover a
single sub-step, or ambient identity is missing, use the granular
commands with an explicit `--run`:

```bash
5x quality run --record --run $FIVEX_RUN --phase $PHASE --iteration $REVIEW_ITERATIONS
{{#if any_native}}
echo "$RESULT" | 5x protocol validate author --record --run $FIVEX_RUN \
  --step $STEP --phase $PHASE --iteration $REVIEW_ITERATIONS
{{/if}}
5x run record "phase:complete" --run $FIVEX_RUN --phase $PHASE \
  --result '{"phase":"$PHASE"}'
5x commit --run $FIVEX_RUN -m "fix: phase $PHASE" --all-files
```

{{#if any_native}}
`5x protocol validate --record` and `5x quality run --record` remain the
recovery recording points when the composite cannot run.
{{else}}
`5x quality run --record` remains the recovery recording point when the
composite cannot run.
{{/if}}
Pass `--run` whenever `FIVEX_RUN` / worktree mapping / `.5x/current-run`
is absent or ambiguous.

## Completion

The workflow is complete when:
1. ALL phases have recorded "phase:complete" steps, AND
2. The run is marked complete via `5x run complete`
