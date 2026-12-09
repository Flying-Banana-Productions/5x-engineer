# Changelog

All notable changes to `@5x-ai/5x-cli` will be documented in this file.

Format: categorized summary per release, newest first. Each entry is the
source of truth for the corresponding GitHub Release.

## 2.0.0-beta.2 (Unreleased)

Next prerelease of the 2.0.0 line. It moves the bundled OpenCode provider and
the OpenCode harness to OpenCode 2.x.

### Breaking Changes

- **OpenCode 2.x required** — 5x 2.x requires OpenCode 2.x, at least
  `MIN_OPENCODE_VERSION` (2.4.2). There is no OpenCode 1.x support. The bundled
  provider now uses `@opencode/client` (exact-pinned) instead of
  `@opencode-ai/sdk` 1.x, and checks the server version in both managed and
  external mode. A 1.x binary or server fails with "5x 2.x requires OpenCode ≥
  2.4.2 (found 1.x) — run `opencode upgrade --major`"; an older 2.x asks for
  `opencode upgrade`. Managed mode starts a private `opencode serve` for each
  provider, protected by a random password, and never starts, reuses, or
  restarts the OpenCode background service.
- **External OpenCode servers authenticate with `OPENCODE_PASSWORD`** —
  `opencode.url` / `--opencode-url` are unchanged. For a password-protected
  server, 5x reads the password in its own process from `OPENCODE_PASSWORD`,
  falling back to `OPENCODE_SERVER_PASSWORD`; set it where `5x` runs. With
  neither set, 5x sends no credentials, so an unprotected server still works.
  No password key is added to `5x.toml`. A protected server with no password
  set fails with "the OpenCode server requires a password — set
  OPENCODE_PASSWORD".
- **OpenCode harness agents use 2.x frontmatter** — agents drop `name:` and the
  1.x `tools:` block in favor of `permissions:` rules (the orchestrator denies
  `edit`; subagents deny `subagent`). Skills name the 2.x `subagent` tool with
  `agent` and `sessionID`, and wait for the child's background completion report
  before validating its result. Run `5x harness sync opencode` (or `5x upgrade
  --sync`) to refresh an existing install; freshness reports it as stale until
  then.
- **`OpenCodeProvider` and event-mapper exports changed** — the package root
  (`@5x-ai/5x-cli`, the only `package.json` export) adds `MIN_OPENCODE_VERSION`
  beside `OpenCodeProvider`, which now wraps the 2.x client; structured output
  is prompted and parsed, with up to two corrective prompts, because 2.x has no
  JSON-schema output format. The other changes are to the internal provider
  barrel (`src/providers/index.ts`), which is not a package entry point and
  cannot be imported from the package: the 1.x mapper exports
  (`mapSseToAgentEvent`, `mapSseStreamToAgentEvents`, `getEventSessionId`,
  `createSessionResolveContext`, `resolveSessionIdWithContext`,
  `MAX_TRACKED_DELTA_PART_IDS`, `EventMapperOptions`, `SessionResolveContext`)
  are replaced there by `mapOpenCodeEvent` and `eventSessionId` for 2.x events,
  and it adds `parseServeListenUrl`, `OpenCodeFactoryDeps`, and the
  structured-output helpers (`extractStructuredJson`,
  `buildStructuredOutputPrompt`, `buildCorrectivePrompt`).
- **OpenCode turns own exactly one prompt** — a turn on a session that is
  already running or has queued input fails with a busy error, and a turn that
  shares its execution with other input fails as ambiguous, instead of
  returning another prompt's result. A turn whose prompt state cannot be
  established (unresolved admission, or a prompt that left the inbox but is not
  in the transcript) fails instead of succeeding. Token usage comes only from
  the turn's own transcript window. Timeout or cancellation cleanup depends on
  evidence of the prompt's state, and the error does not by itself mean the
  work stopped: 5x attempts to cancel the turn's own queued prompt by its id;
  if the prompt was delivered, managed mode attempts to interrupt the private
  server's execution, while an external server is never interrupted and the
  error says the execution was left running; if neither removal nor delivery
  is confirmed, nothing is interrupted and the error says the prompt may still
  be queued or run.
- **TUI attach modules removed** — the unused `opencode attach` /
  `--tui-listen` modules (`src/tui/*`, `src/utils/event-router.ts`) are deleted,
  and `5x init` no longer prints the `--tui-listen` hint.

### Features

- **`5x doctor` OpenCode check** — when a role uses the `opencode` provider or
  an OpenCode harness manifest exists, doctor runs `opencode --version` and
  warns with `opencode-missing` or `opencode-outdated` (with the matching
  `opencode upgrade --major` / `opencode upgrade` hint). It is detect-only.

### Fixes

- **Off-branch author commits are refused at record time** — on a bound
  implementation run, recording an `author:*` result in a numeric phase now
  replays that phase's admission walk with the new `commit` before appending.
  A commit that does not descend from the phase's admitted work (for example
  one made in another worktree or branch), or that the run's worktree cannot
  resolve, fails with `IMPLEMENTATION_COMMIT_NOT_ADMISSIBLE` and is not
  written. Before, it was accepted, and every later review render for the
  phase failed with `CODE_DIFF_NOT_ANCESTOR`, even for unrelated commits. If
  the phase history is already broken, recording fails with
  `IMPLEMENTATION_ADMISSION_HISTORY_INVALID` and names the offending step;
  `CODE_DIFF_NOT_ANCESTOR` from review rendering now names it too. This
  applies in every governance mode. Record the run-branch commit as `commit`
  and cite other SHAs in `notes`. The implementation author prompts now state
  this rule.

### Upgrade notes

- Upgrade OpenCode to 2.x with `opencode upgrade --major`. The 2.x installer
  replaces the 1.x binary. Then run `5x harness sync opencode`.

## 2.0.0-beta.1 (2026-11-18)

First prerelease of the 2.0.0 line, published under the npm `beta` dist-tag
(`npm install -g @5x-ai/5x-cli@beta`); `latest` remains 1.3.0. The entries below
describe changes since 1.3.0. Dashboard delivery and output normalization remain
pending and may be deferred beyond 2.0.0.

### Features

- **Plan-authoring guide for tools without a harness** — `5x guide plan [source]
  [--out <plan-path>]` prints this project's plan-authoring rules as markdown for
  an agent to follow, so a tool with no 5x harness installed can write a plan
  that an orchestrator reviews later. It is built from the `author-generate-plan`
  prompt, including a project override, and ends with standalone instructions:
  check with `5x plan phases`, commit only on the operator's go-ahead, and hand
  off for plan review. It is read-only and works before `5x init`. `--json`
  returns an envelope.
- **Delivery Budget check in `plan phases`** — `5x plan phases` adds a `budget`
  block (`ok`, `required`, and a `diagnostic` when it fails) with the verdict
  the pre-review repair gate would reach, so an author can check a draft's
  Delivery Budget and debt-claim evidence before any review exists. It is
  additive and nonblocking; `required` is false when review budgeting is off.
- **Configurable worktree root** — `[worktree] root` sets where 5x creates plan
  worktrees. Relative values resolve against the config file's directory;
  absolute values may point outside the repository. Unset keeps
  `<stateDir>/worktrees`. Like `db`, the key is repo-wide: only the root config
  and root `5x.toml.local` may set it, and sub-project values are ignored with a
  warning.
- **Home expansion in configured paths** — a leading `~` or `~/…` in
  `worktree.root`, `paths.*` (including `paths.templates.*`), and `db.path`
  expands to the user's home directory. `~user/…` and environment variables are
  not expanded.
- **Operator-directed checklist repair** — `5x plan repair-checklists` converts
  plain list markers in completion-gate lists into task markers, proving that
  only list prefixes change. `--plan` repairs an unapproved draft in place;
  `--run --apply --reason` repairs an approved plan on the same run, commits
  only the plan file, and records a `plan-checklist-repair` receipt with the
  operator's instruction. No reviewer finding, gate, re-review, or new run is
  required, and no phase is marked complete. Shared executability diagnostics
  report the phase/line, whether a deterministic repair exists, and runnable
  next commands; `plan phases` and run state stay usable on a non-executable
  plan.
- **Same-run semantic plan amendments** — `5x review implementation amend`
  registers a human-authorized, reviewer-approved plan amendment on an existing
  execution run. The original binding, budget baseline, run identity, and code
  history are preserved; author admission, prompts, review validation, claim
  reconciliation, gates, and run state consume the effective revision.
  `review implementation recover-plan` is retired: historical receipts stay
  readable and `5x upgrade` only reports them.
- **Plan schema 1 execution contract** — schema 1 plans mark their governing
  contract so informational text (status lines, execution context) can change
  during an approved run without drift, while approved obligations stay bound.
  `5x plan migrate` wraps or checks an unapproved plan, and
  `5x review migrate-schema` records an equivalent or selective migration for
  an approved or bound run without resetting budgets or decisions. Unversioned
  plans and historical approvals keep schema 0 behavior.

- **Explicit GitHub issue resolution** — new `5x-issue-resolution` skill
  resolves one github.com issue in the current repository by composing the
  existing plan, plan-review, and phase-execution workflows, with no new CLI
  command, schema, or run type. A new `author-issue-intake` prompt (recorded as
  `author:issue-intake` in phase `plan`, never implementation admission)
  commits a write-once source snapshot and intake brief outside plan discovery.
  Plan author/reviewer and implementation reviewer prompts gain compact-plan
  and `## Issue Coverage` guidance gated on the brief marker; non-issue renders
  are unchanged. Publication asks for operator authorization, PR bodies use
  `Refs` only, merge stays external, and resume verifies delivery identity
  from sealed run records before posting one marked resolution comment and
  closing. A mandatory receipt preflight stops with `needs_human` and no
  writes on duplicate or invalid receipts; external closures are reported as
  `resolved_externally_closed_unverified` on every resume. Operator docs and a
  manual smoke matrix (`docs/issue-resolution-smoke.md`) are included.
- **Harness asset freshness** — installed harnesses track baked configuration
  and per-file hashes in `.5x-manifest.json`. Freshness warnings surface at
  `run init`, baked-key config changes, `config show`, and `harness list`.
  `5x harness sync` re-renders installed scopes and establishes a verified
  baseline while preserving user-owned changes. `5x upgrade` reports freshness
  and supports `--sync` / `--no-sync`; automatic lossless sync is opt-in through
  `harness.autoSync`. Warnings can be disabled with `harness.freshnessWarnings`.
- **Recovery and doctor** — `5x doctor` diagnoses harness freshness, locks,
  worktree mappings, lingering runs, database health, orphaned prompts, and
  git-native records. `--fix` applies deterministic safe repairs. `5x lock list`
  and `5x unlock` expose targeted lock recovery, while run state reports step
  budget usage and remaining capacity.
- **Ambient run identity and phase finish** — run-scoped commands resolve
  identity from `--run`, `FIVEX_RUN`, a unique linked-worktree mapping, then
  `.5x/current-run`, rejecting ambiguous or incompatible context. `run list`
  identifies the ambient selection. `5x phase finish` composes quality gates,
  author-result validation, checklist checks, and recording with retry-safe
  recovery; reviewer approval remains a separate boundary.
- **Durable prompt queue** — human prompts are UUID-addressed records with
  first-writer-wins answers shared by terminal and future control-plane
  adapters. Defaults, polling, timeouts, interruption, and terminal-run cleanup
  use the same store; doctor detects and repairs orphaned prompts.
- **Invocation registry** — agent invocations have UUID identities, lifecycle
  state, and a provider-neutral cancellation contract. `5x invoke status`
  inspects an invocation or explicit run; `5x invoke cancel` requests supported
  cancellation and rejects unsupported providers without changing run status.
  Provider-specific process cancellation adapters remain follow-up work.
- **Git-native run records** — run summaries, append-only steps, decisions, and
  origin attribution are tracked under configurable `paths.records` (default
  `docs/development/runs/`). Durable history travels with the plan branch;
  SQLite remains a rebuildable local index. Record writes use crash-recoverable
  journals and per-run writer locks. `5x records index` rebuilds projections,
  and `5x records backfill` exports historical SQLite runs with dry-run and
  target-branch controls. Sessions, log paths, and transcripts stay local;
  `records.redact` supports additional field redaction.
- **Git-aware plan progress** — `plan list`, `plan phases`, and `run state --plan`
  resolve progress across mapped worktrees, local and remote plan branches,
  configured branches, and HEAD. Branch-only plans are discoverable; source
  metadata, divergence reporting, `--fetch`, and `--all-refs` make provenance
  inspectable without requiring a checkout switch.
- **Review-budget advisory foundation** — Delivery Budget ledgers, work-item
  estimates, debt claims, immutable baselines, and deterministic forecasts are
  persisted alongside reviewer steps. Configuration controls growth ceilings,
  architecture thresholds, and credit limits; run state separates gross effort,
  positive architecture burden, provisional credit, and effective budget.
- **Plan-review governance** — exhaustive initial reviews converge through
  evidence-checked closure reviews. Enforced, baseline-pinned runs derive
  deterministic complete/revision/final-correction/human-gate routes and expose
  `review gate show` / `review decide` for append-only budget, baseline, scope,
  architecture, risk, re-estimate, and abort decisions. Run state includes the
  governing baseline/scope, active gate, stable decision IDs, and diagnostics;
  record-index rebuild restores budget and governance projections. Advisory
  remains the default, and existing runs retain their pinned policy.
- **Implementation-review governance** — budgeted execution binds an approved
  plan, reviews an exact code range, and reconciles inherited debt. Findings
  distinguish implementation defects, plan defects, scope expansion, and
  pre-existing issues, with approved work-item links and diff-causal closure
  evidence. Guarded text-only plan amendments preserve approved scope; eligible
  mechanical final corrections require a fresh full quality run. Debt-claim
  reconciliation and durable review evidence govern phase/run completion.
  Native and invoke reviewers receive the same runtime context. Run state
  reports binding, range, gate, quality attempt, claims, and telemetry, with
  gross effort, ceilings, provisional credit, realized credit, and positive
  burden kept separate. Advisory remains the default.
- **Governance adapter seams** — exported redacted prompt/read and decision
  action contracts are ready for a later authenticated dashboard. No dashboard
  HTTP, WebSocket, or browser implementation is included.

### Fixes

- **Plan amendments on advisory runs** — a run pinned to `advisory` mode can now
  register a semantic plan amendment. Before, `review decide` rejected every
  advisory decision, so `authorize_amendment` could not be recorded and an
  amended plan stayed blocked by drift. When the latest phase review carries a
  `plan_amendment` cause, `5x review gate show --phase <p>` now shows a gate
  over only those causes that offers only `authorize_amendment`; then authorize,
  amend, assess, register, and resume as in enforced mode. The gate never blocks
  phase completion and creates no prompt. Advisory runs still use the v1 human
  gate to continue, override, or abort.
- **Template path defaults** — `paths.templates.plan` and
  `paths.templates.review` now default to the skeletons that `5x init` and
  `5x upgrade` scaffold under `.5x/templates/`, so new projects no longer point
  authors and reviewers at files that do not exist. `5x upgrade` never rewrites
  config for this; it warns about a file left at a former default path, a
  missing or outdated custom template, or an outdated managed copy.
- **Worktree paths with an absolute `db.path`** — worktrees are no longer
  created at a shadow path under the project root.
- **Final plan approval consistency** — final corrections are finalized against
  the committed plan, reconciling the approval ledger with the approved bytes
  and validating that the committed blob is executable.
- **Actionable human gates** — an enforced gate invariant rejects a
  `human_gate` route with no actionable gate; empty-verdict reviewer responses
  are repaired, and historical gate-less runs have a recovery path.
- **Clean records at human gates and exits** — `5x commit --no-record` with no
  `--files`/`--all-files` now commits only the active run's records and is a
  successful no-op (`committed: false`) when they are already committed. The
  phase-execution and plan-review skills checkpoint before every human gate,
  escalation, or exit, so review commits and verdict/gate records no longer
  leave `steps.jsonl` / `decisions.jsonl` dirty. Commit envelopes gain an
  additive `committed` field. Run `5x harness sync` to pick up the skill change.
- **Truncated JSON on pipes** — output larger than the pipe buffer (~64 KiB,
  e.g. `5x doctor | jq`) was cut off. CLI stdout is now written synchronously
  and losslessly, including on error exits and with slow readers.
- **Stale worktree mappings** — `plan list`, `plan phases`, `records index`, and
  `run state --plan` no longer fail with `ENOENT: posix_spawn 'git'` when a plan
  is still mapped to a removed worktree directory.
- **Portable plan and run resolution** — recorded plan paths are repository
  relative and re-index correctly in another checkout. Plan content resolves
  from available checkouts and ref tips after pruning stale ancestor refs;
  archived plans no longer contaminate active progress selection. `plan list`
  compacts source details into numbered references.
- **Subproject bootstrap** — run initialization from a subproject uses the
  repository control plane, bootstraps its runtime directories, and resolves
  worktree paths consistently.
- **Review decision races** — concurrent gate decisions use atomic acceptance
  and reject stale or losing submissions without contradictory durable state.
- **Governance continuity** — implementation bindings carry approved
  architecture decisions; closure history uses coupled reviewer/snapshot
  evidence. Advisory diagnostics remain nonblocking, review-only artifact
  commits preserve freshness/readiness, and reviewed amendments at unfinished
  implementation frontiers can be recovered repeatedly.
- **Historical record backfill** — temporary export worktrees are initialized
  correctly, and backfill commits skip git hooks.

### Upgrade notes

- Projects that relied on the former template defaults
  (`docs/_implementation_plan_template.md`,
  `docs/development/reviews/_review_template.md`) without setting
  `[paths.templates]` now use `.5x/templates/`. Set `paths.templates.*`
  explicitly to keep the old files; `5x upgrade` warns when one is still
  present.
- Cursor Agent provider users need `@5x-ai/provider-cursor-agent` 1.0.1 or
  later; 1.0.0 declares a peer range that excludes 2.x.
- Runs that record an amendment, schema migration, or checklist repair require
  this CLI; older binaries must not execute them.
- Run `5x upgrade` to refresh managed project assets and `5x harness sync` to
  synchronize installed agents and skills with the current workflow contracts.
  Plain `harness install` preserves existing agent files and does not establish
  a verified freshness baseline.
- Use `5x records backfill --dry-run` to inspect migration of historical SQLite
  runs, then backfill as appropriate. `5x records index` rebuilds local indexes
  from tracked records; coordination state, locks, sessions, and logs remain
  local.
- Review-budget enforcement is opt-in. Advisory is the default; existing
  bindings and baselines retain their pinned mode. In non-off budgeted
  implementation runs, approved-source binding and plan-drift validation still
  apply in advisory mode.

## 1.3.0 (2026-08-10)

### Features

- **Cursor Agent provider** — the `cursor-agent` provider is now available as a published plugin, `@5x-ai/provider-cursor-agent` (1.0.0). Install it alongside the CLI and set `provider = "cursor-agent"` on a role; options live in an optional `[cursor-agent]` config table. Includes session create/resume via `agent create-chat`/`--resume`, streamed event mapping, prompt-size guarding, structured-output extraction, and credential forwarding via env (never argv).

### Improvements

- **Provider docs** — documented the provider plugin convention (short name → `@5x-ai/provider-<name>`) and the cursor-agent configuration surface in the README.

## 1.2.3 (2026-08-10)

### Fixes

- **Plugin config keys** — provider config tables (e.g. `[claude-code]` in `5x.toml.local`) are now recognized across all config layers, so a provider set in one layer no longer triggers unknown-key warnings for its table in another.
- **`config show --text`** — long values are truncated in the text table instead of breaking the layout.
- **Workspace plugin loading** — the provider factory falls back to workspace `packages/provider-*` sources when a plugin package is linked from a repo checkout, instead of failing with a not-found error.
- **Invoke failure diagnostics** — when structured output is missing or invalid, the error detail now includes `session_id`, `log_path`, template, provider, model, and a provider-text excerpt; with `--record`, the failed invoke attempt is recorded as a failed step so run state reflects the invocation.
- **Provider structured output** — structured output emitted in the final assistant flush is now recovered instead of being reported as missing.

### Improvements

- **Session logs** — the `session_start` NDJSON line now records the provider and model used.
- **Skill guidance** — improved escalation guidance and orchestrator boundaries, and enforced per-role `delegationMode` precedence in orchestration templates.

## 1.2.2 (2026-05-18)

### Features

- **Claude Code provider** — added Claude Code session support, streamed event mapping, resume/cancel behavior, auth-env scrubbing, and provider integration coverage.
- **Config UX overhaul** — added schema-backed config metadata, richer `config show` output, `config set` / `unset` / `add` / `remove` flows, local overlay metadata, sub-project init behavior, and the bundled `5x-config` setup skill.
- **Mixed-mode delegation** — added per-role `delegationMode`, native/invoke rendering directives, harness skill-loader integration, and reinstall behavior that refreshes managed skills while preserving user-owned files.
- **Reviewer continuation** — added continued implementation-review templates with plan-diff context, native continuation support, and clearer session naming.
- **`5x.toml.local` overlays** — optional TOML file merged after the resolved main config (`loadConfig` and layered resolution). Control-plane root local may override `[db]`; sub-project local `[db]` is ignored with a warning. Bootstrap `db.path` reading honors root `5x.toml.local` over `5x.toml`. `5x init` appends `5x.toml.local` to `.gitignore` idempotently.

### Fixes

- **`harness install` config** — resolves `author` / `reviewer` harness model strings via `resolveLayeredConfig` anchored to the current working directory (not only the checkout root), so monorepo `5x.toml` / `5x.toml.local` overrides apply when run from a sub-package.
- **Layered config discovery** — fixed config discovery root-boundary behavior outside the control-plane root and prevented root-level TOML writes from being buried under trailing tables.
- **Quality gate CWD** — quality runs now use the worktree path when no layered sub-project config is present and preflight the CWD more reliably.
- **Reviewer context** — continued reviews now append plan diffs after template rendering, preserving large diff context instead of dropping it through template variables.
- **Run context overrides** — `plan_path` overrides now fail fast when they disagree with the active run context.
- **Claude Code streaming** — stream-event text deltas now contribute to accumulated provider text.

### Improvements

- **Concurrent test coverage** — hardened Claude Code and config integration temp directories for concurrent execution.
- **Skill guidance** — clarified native-vs-invoke session semantics and made continuation syntax harness-specific.

## 1.2.1 (2026-04-04)

### Features

- **Plan list command** — added `5x plan list` with text and JSON output, completion-aware sorting, and `plans_dir` context in text mode.
- **Plan archive command** — added `5x plan archive` to move completed or stale plans out of the active plans tree, with `--dry-run` support.
- **Run relink command** — added `5x run relink` to repair run-to-plan associations after plan moves, alongside shared plan-argument resolution.

### Fixes

- **Layered config path resolution** — `plan list`, `plan archive`, `run relink`, database context resolution, and related plan flows now resolve layered `5x.toml` paths from the current working directory, fixing nested-project and moved-plan workflows.
- **Plan phase filename resolution** — `5x plan phases` now resolves bare plan filenames through the shared plan-argument lookup instead of requiring a direct relative path.
- **Control-plane git-dir comparison** — control-plane checks now normalize `git-dir` and `git-common-dir` to absolute paths before comparing, preventing false mismatches in linked worktrees.
- **Plan list filtering** — `5x plan list` skips review subtrees and sends non-plan markdown warnings to stderr only.

### Improvements

- **Plan workflow coverage** — added unit and integration coverage for `plan list`, `plan archive`, `run relink`, and layered config resolution regressions.

## 1.1.1 (2026-03-31)

### Features

- **Plan inputs** — new `plan-inputs` concept aids in slicing large, complex PRD document trees into inputs for discreet implementation plan generation.
- **Working directory guidance** — added to all author templates for better context.

### Fixes

- **CRLF-safe review parsing** — review summary parsing now handles Windows CRLF line endings correctly.
- **CRLF-safe phase parsing** — `5x plan phases` now parses Windows-authored plans with CRLF line endings correctly.
- **Mapped worktree plan lookup** — `5x plan phases` now reads the mapped worktree copy even when the canonical repo path has not been created yet.
- **Windows worktree branch naming** — plan-derived branch and worktree slugs now normalize Windows-style paths before generating git refs.
- **Protocol validation input** — `5x protocol validate` now accepts a single fenced JSON block in addition to raw JSON.
- **Plan commit scope** — plan-generation and plan-review author prompts now use file-scoped `5x commit --files <plan>` commands instead of `--all-files`.
- **CLI version reporting** — `5x --version` now reads directly from `package.json`.
- **Windows blocking fixes** — wired platform helpers throughout the CLI to resolve shell and home-directory resolution failures on Windows.

### Improvements

- **Optional Windows skill** — added a bundled `5x-windows` supplemental skill with PowerShell, path quoting, JSON parsing, and worktree-path guidance.
- **Windows command help** — `5x plan phases --help` and README examples now include PowerShell-friendly parsing guidance.
- **Cross-platform test infrastructure** — added `test/integration/` script and lock tests that exercise the CLI binary on non-POSIX paths.
- **Cursor harness model overrides** — `harnessModels` overrides now apply correctly when the `cursor` harness is selected.
- **Regression coverage** — added parser, integration, harness, and skill-loader tests for CRLF handling, worktree flows, and Windows compatibility.

## 1.1.1-beta.3 (2026-03-27)

### Fixes

- **CRLF-safe review parsing** — review summary parsing now handles Windows
  CRLF line endings correctly, preventing dropped readiness/addendum and
  priority-item detection in review markdown.
- **CLI version reporting** — `5x --version` now reads directly from
  `package.json`, keeping the reported CLI version aligned with published npm
  releases.

### Improvements

- **Version regression coverage** — added a CLI integration test that asserts
  `--version` matches `package.json`, alongside CRLF review-parser coverage.

## 1.1.1-beta.2 (2026-03-27)

### Fixes

- **CRLF-safe phase parsing** — `5x plan phases` now parses Windows-authored
  plans with CRLF line endings correctly, restoring phase headings,
  completion gates, and checklist detection.
- **Mapped worktree plan lookup** — `5x plan phases` now reads the mapped
  worktree copy even when the canonical repo path has not been created yet,
  eliminating false `PLAN_NOT_FOUND` failures in worktree-first flows.

### Improvements

- **Optional Windows skill** — added a bundled `5x-windows` supplemental skill
  with PowerShell, path quoting, JSON parsing, and worktree-path guidance so
  Windows-specific ergonomics stay out of the main foundation skill by default.
- **Windows command help** — `5x plan phases --help` and README examples now
  include PowerShell-friendly parsing guidance and a `worktree_plan_path`
  fallback hint.
- **Regression coverage** — added parser, integration, harness, and skill-loader
  tests for CRLF handling, missing canonical plans with mapped worktree copies,
  and supplemental-skill installation.

## 1.1.1-beta.1 (2026-03-27)

### Fixes

- **Windows worktree branch naming** — plan-derived branch and worktree slugs
  now normalize Windows-style paths before generating git refs, preventing
  invalid branch names like `5x/D:\...` during `5x run init --worktree`.
- **Protocol validation input** — `5x protocol validate` now accepts a single
  fenced JSON block in addition to raw JSON, reducing friction when native
  subagents accidentally wrap structured output in markdown fences.
- **Plan commit scope** — plan-generation and plan-review author prompts now use
  file-scoped `5x commit --files <plan>` commands instead of `--all-files`,
  reducing scope bleed into unrelated bootstrap or harness files.

### Improvements

- **Worktree failure messaging** — `run init --worktree` now reports more
  clearly when no worktree was created or attached, making fallback behavior
  explicit.
- **Windows docs and guardrails** — README guidance now includes PowerShell-
  friendly `run record` usage, and plan-author harness prompts explicitly
  require raw JSON final output with no markdown fences.
- **Regression coverage** — added tests for Windows-style plan paths, fenced
  protocol input, scoped plan commits, and the template-render no-worktree
  context assertion.

## 1.1.1-beta.0 (2026-03-26)

### Features

- **Windows platform helpers** — new `src/utils/platform.ts` exports
  `getPlatformShell()` and `getPlatformHome()` helpers that return
  platform-appropriate values on Windows vs. POSIX, laying the groundwork
  for Windows 10/11 support.

### Fixes

- **Windows blocking fixes** — wired platform helpers throughout the CLI
  to resolve shell and home-directory resolution failures on Windows.

### Improvements

- **Cross-platform test infrastructure** — added `test/integration/` script
  and lock tests that exercise the CLI binary on non-POSIX paths, ensuring
  CI coverage for Windows compatibility.
- **Cursor harness model overrides** — `harnessModels` overrides now apply
  correctly when the `cursor` harness is selected via `harness install`.

## 1.1.0 (2026-03-25)

### Features

- **Per-harness model overrides** — optional `[author|reviewer].harnessModels` in
  `5x.toml` maps harness names (e.g. `opencode`, `cursor`) to model id strings
  for `5x harness install`, with fallback to `[author|reviewer].model`. Exported
  helper: `resolveHarnessModelForRole`. Documented in the default config template
  and each bundled harness README.
- **Universal harness** — new `universal` harness plugin installs 5x skills
  and agents into any directory (`.agents/`, `.skills/`), suitable for agents
  and tools not covered by a dedicated harness.
- **Cursor harness** — new `cursor` harness installs skills, subagents
  (`5x-plan-author`, `5x-code-author`, `5x-reviewer`), an orchestrator rule,
  and a permissions rule into `.cursor/` (project scope) or `~/.cursor/`
  (user scope). Covers both Cursor IDE and cursor-agent CLI. User-scope rule
  limitation is surfaced explicitly in install output.
- **Shared skill template system** — base skill templates extracted to
  `src/skills/base/` and rendered via `renderAllSkillTemplates()`. Harnesses
  consume shared templates with harness-specific terminology adaptation
  (`native` mode for non-OpenCode harnesses), eliminating per-harness skill
  copies.
- **`5x commit` command** — dedicated commit command that stages files,
  commits, and records the commit in the run journal. Authors use
  `5x commit --run <id>` in place of raw `git commit`.
- **Harness rule support** — optional `rulesDir`, `ruleNames`, `rules`
  install/uninstall summaries, `unsupported`, `warnings`, and `capabilities`
  fields added to the harness plugin contract. `installRuleFiles()` and
  `uninstallRuleFiles()` helpers added to the installer.
- **Scope-aware `describe(scope?)`** — harness plugins return scope-aware
  metadata including `capabilities.rules` used by `harness list` to show
  rules or an unsupported notice per scope.

### Fixes

- Prevent `readUpstreamEnvelope` from blocking on dangling stdin pipe.
- Fix `review_path` doubling when worktree path is already inside
  `worktreeRoot`.
- Fix quality gates using sub-project cwd for layered configs instead of
  worktree root.
- Fix `git:commit` phase resolution and reviewer template compliance.
- Fix native skill template parity with historical OpenCode content.
- Fix text duplication after tool calls in stream output.
- Fix OpenCode provider permission hang and duplicate stream output.
- Fix `discoverConfigFile` escaping project root boundary.
- Fix clear error when creating a worktree in an empty repo (no commits).
- Fix `--record-step` flag usage in `5x invoke` blocks.

### Improvements

- `continuePhaseSessions` now defaults to `true` for the reviewer agent.
- `harness list` shows rule files and a "rules: unsupported" notice for user
  scope; includes `capabilities` and `unsupported` fields in JSON output.
- `printInstallSummary` prints rule install results and warnings array.
- `5x-permissions.mdc` rule (`alwaysApply: true`) installed alongside the
  orchestrator rule in the Cursor harness to pre-authorize `5x` CLI commands
  and file edits, reducing in-agent approval prompts.
- Reviewer issue classification refined to reduce over-escalation of
  auto-fixable items to `human_required`.
- Skills updated to reference `5x commit` instead of raw `git commit`.

## 1.0.0 (2026-03-18)

### Breaking Changes

- **CLI framework migration** — migrated from citty to commander.js. All
  commands retain the same names and semantics, but help output formatting
  and error messages have changed.
- **Environment variable renamed** — `5X_OUTPUT_FORMAT` renamed to
  `FIVEX_OUTPUT_FORMAT` for POSIX compliance.
- **Skills moved to harness** — skill files are no longer scaffolded by
  `5x init`. They are now installed via `5x harness install opencode` and
  live in the OpenCode harness module.

### Features

- **v1 architecture** — complete rewrite of the agent provider system with
  the `AgentProvider` interface, OpenCode provider (managed and external
  server modes), and provider factory with plugin support.
- **Human-readable output** — `--text` / `--json` output modes across all
  commands. Text mode is default for TTY, JSON for pipes. Custom formatters
  for diff, run state, run list, and plan phases.
- **Harness system** — pluggable harness architecture for agent-specific
  integrations. Bundled OpenCode harness with agent templates and skill
  files. `5x harness install`, `5x harness list`, and `5x harness uninstall`
  commands.
- **Worktree-authoritative execution** — `5x run init --worktree` creates
  isolated git worktrees per plan. All `--run`-scoped commands auto-resolve
  the mapped worktree. Quality gates, diffs, and invocations execute in the
  correct worktree without manual `cd`.
- **Native workflow primitives** — `5x template render` and
  `5x protocol validate` commands for composable agent orchestration.
  Templates produce structured JSON envelopes with prompts, step names, and
  variables.
- **Protocol emit** — `5x protocol emit` command for generating structured
  author/reviewer output from agent responses.
- **Pipe infrastructure** — `5x invoke` reads upstream context from stdin,
  `5x run record` accepts piped input, `--var key=@-` reads from stdin and
  `--var key=@path` reads from files.
- **Human interaction commands** — `5x prompt choose`, `5x prompt confirm`,
  `5x prompt input` with /dev/tty fallback for non-interactive environments.
- **Config show** — `5x config show` displays the fully resolved runtime
  configuration with `--context` flag for monorepo sub-project overrides.
- **Template management** — `5x template list` and `5x template describe`
  subcommands. Stale on-disk template override detection with version
  warnings.
- **Session management** — session continuation enforcement when
  `reviewer.continuePhaseSessions` is enabled. `--session` and
  `--new-session` flags for explicit session control.
- **Quality gate improvements** — `skipQualityGates` config option,
  quality gates execute in sub-project cwd for layered configs, git env
  vars stripped from subprocess environments.
- **Run watch** — `5x run watch` command for monitoring agent session logs
  with `--stderr` flag.
- **Upgrade command** — `5x upgrade` with auto-update of stale stock
  prompt templates.

### Improvements

- **Task tool delegation in skills** — opencode skills now delegate to
  subagents via the Task tool's `subagent_type` parameter instead of
  filesystem-based agent detection with `5x invoke` fallback.
- **Foundation skill** — shared `5x` skill covering delegation patterns,
  human interaction model, session reuse, and cross-cutting gotchas.
  Extracted from repeated content across process skills.
- **Checklist verification** — `5x protocol validate author` enforces
  phase checklist completion via `5x plan phases`. Phase completion
  records `phase:checklist_mismatch` on failure instead of silently
  proceeding.
- **Config path resolution** — all `paths.*` values resolved to absolute
  paths after config loading. Layered config discovery bounded to
  control-plane root.
- **Handler extraction** — all command handlers extracted from CLI adapters
  with `startDir` parameter for direct testability without subprocess
  overhead.
- **Test infrastructure** — unit/integration test separation, `cleanGitEnv()`
  helper for subprocess isolation, `stdin: "ignore"` convention, concurrent
  test execution support.

### Fixes

- Plan paths re-rooted to main repo when CWD is inside a worktree.
- Review documents always committed after reviewer invocation.
- Numeric phase references validated with strict parsing.
- Run init validates output plan paths.
- Config discovery skips worktree root to prevent split-brain resolution.
- Lock files use ownership-safe cleanup.
- Non-zero exit codes propagated correctly from quality gates and watches.

## 0.2.0 (2026-03-03)

### Features

- **Session continuation** — agents can resume prior sessions across phase
  execution cycles, preserving context and reducing redundant work.
- **Reviewer session reuse** — the reviewer retains its session across
  review cycles within a phase, enabling follow-up reviews that reference
  prior feedback.
- **Model overrides** — `--author-model` and `--reviewer-model` flags allow
  per-run model selection without changing config.
- **Customizable prompt templates** — prompt templates can be overridden via
  `.5x/templates/` on disk, enabling project-specific tuning.
- **Separate plan and impl review workflows** — plan reviews and
  implementation reviews use distinct templates and produce separate review
  documents, preventing cross-contamination.

### Fixes

- DB-backed phase status with correct monorepo path resolution.
- `--allow-dirty` now respected in phase checkpoint gate.
- Review docs always committed at phase gate regardless of `--allow-dirty`.
- Worktree paths resolved correctly in monorepo subfolders.
- Reject continue-session input when ineligible in TUI gate.
- Clear reviewer session on invalid verdict to prevent stale state.

### Improvements

- Stronger author commit prompting to prevent missing commit hashes —
  structured summary prompt and all author templates now warn that a
  `complete` result without a commit hash triggers automatic escalation.
- Guidance option added to plan-review escalation gate.

## 0.1.1 (2026-02-26)

Initial public release. Core orchestrator with plan generation, phased
execution, automated code review, and human escalation gates.
