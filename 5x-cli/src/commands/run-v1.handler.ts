/**
 * Run v1 command handlers — business logic for run lifecycle management.
 *
 * Framework-independent: no CLI framework imports.
 *
 * Phase 3b (013-worktree-authoritative-execution-context):
 * All run subcommands use `resolveControlPlaneRoot` (via `resolveDbContext`)
 * for DB resolution, ensuring they never read/write a worktree-local DB
 * when a root DB exists. Artifact paths (logs, locks, worktrees) are
 * anchored to `controlPlaneRoot/stateDir`. `run init` validates that plan
 * paths are under `controlPlaneRoot`.
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type FiveXConfig, resolveLayeredConfig } from "../config.js";
import {
	type AppendOp,
	createMemoryRecordStore,
	type RecordLine,
	type RecordOrigin,
	type RecordPerformer,
	type RecordRecorder,
	type RecordStore,
	RecordStoreError,
	type RecordStream,
	RUN_RECORD_FORMAT_VERSION,
	recordedEnvelope,
	redactStepPayload,
	type StepRecordPayload,
	stepIdempotencyKey,
} from "../control-plane/index.js";
import {
	decodeJsonlFile,
	parseRunJson,
} from "../control-plane/record-layout.js";
import type {
	PreparedRecordStep,
	PrepareRecordStepOutcome,
} from "../control-plane/record-writer-types.js";
import {
	createReviewBudgetStore,
	type ReviewBudgetStore,
} from "../control-plane/review-budget-store.js";
import { getDb } from "../db/connection.js";
import { getPlan, upsertPlan } from "../db/operations.js";
import {
	completeRun,
	computeRunSummary,
	createRunV1,
	findExistingStep,
	getActiveRunV1,
	getRunV1,
	getSteps,
	listRuns,
	nextIteration,
	type RunRowV1,
	recordStep,
	reopenRun,
	type StepRow,
	updateRunPlanPath,
} from "../db/operations-v1.js";
import { runMigrations } from "../db/schema.js";
import {
	branchNameFromPlan,
	checkGitSafety,
	commitFiles,
	computeDiffSummary,
	computePatchId,
	createWorktree,
	getLatestCommit,
	gitLsTreePaths,
	gitShowFile,
	isBranchRelevant,
	listChangedFiles,
	listWorktrees,
	runWorktreeSetupCommand,
} from "../git.js";
import { emitFreshnessWarnings } from "../harnesses/freshness.js";
import type { FreshnessReport } from "../harnesses/manifest.js";
import {
	acquireLock,
	isLocked,
	type LockDirOpts,
	type LockInfo,
	registerLockCleanup,
	releaseLock,
} from "../lock.js";
import {
	CliError,
	exitCodeForError,
	formatGenericText,
	getOutputFormat,
	outputError,
	outputSuccess,
} from "../output.js";
import type { DeliveryBudgetParseResult } from "../parsers/delivery-budget.js";
import {
	canonicalizePlanPath,
	isPathUnder,
	planSlugFromPath,
	realpathExisting,
	relativePathUnder,
	resolvePlanArg,
} from "../paths.js";
import {
	extractInvokeMetadata,
	extractPipeContext,
	isStdinPiped,
	readUpstreamEnvelope,
} from "../pipe.js";
import {
	planSchemaCommandMessage,
	readAuthoritativeBudget,
	readAuthoritativePlan,
} from "../plan-schema/authority.js";
import { diagnosePlanExecutability } from "../plan-schema/checklist-repair.js";
import type { ReviewerVerdict } from "../protocol.js";
import type { AgentEvent } from "../providers/types.js";
import {
	envelopeAttribution,
	formatAttributionLines,
} from "../records/attribution.js";
import { resolveRecordPerformer } from "../records/origin.js";
import { localRecordPlanPath, resolveRecordsRoot } from "../records/paths.js";
import {
	envelopeFromProgress,
	fetchFiveXWithWarnings,
	formatProgressSourceLine,
	resolvePlanProgress,
} from "../records/resolve.js";
import { deriveBudget, sumEffort } from "../review-budget/arithmetic.js";
import { executabilityRepairCommands } from "../review-budget/plan-repair.js";
import type {
	ImplementationBindingPayload,
	ImplementationCorrectionAttemptPayload,
	ImplementationCreditClaimRecord,
	ImplementationCreditReconciliationPayload,
	ImplementationReviewContextPayload,
	ImplementationReviewObservationPayload,
} from "../review-budget/record-lines.js";
import {
	type BaselineDirection,
	type BudgetAlert,
	type BudgetBand,
	isCompleteDebtClaimEvidence,
	type ReviewBudgetMode,
} from "../review-budget/types.js";
import {
	changedCodePaths,
	isCodeAncestor,
	workdirCodeDiffGit,
} from "../review-governance/code-diff.js";
import {
	type GoverningReviewState,
	listGovernanceDecisions,
	type ReviewDecisionPayload,
} from "../review-governance/decisions.js";
import {
	type GatelessHumanGateReport,
	implementationGatelessReport,
	planGatelessReport,
} from "../review-governance/gate-invariant.js";
import { canonicalPhaseId } from "../review-governance/implementation.js";
import {
	foldEffectiveExecution,
	phaseReopenedByRevision,
	type RevisionProvenance,
	type RevisionProvenanceFailure,
	readRevisionProvenance,
} from "../review-governance/implementation-amendment.js";
import {
	evaluateStoredImplementationBoundary,
	type ImplementationGovernanceReadiness,
} from "../review-governance/implementation-boundary.js";
import {
	checkImplementationAdmissionCandidate,
	describeBindingReadError,
	ensureImplementationAdmission,
	expectedSchemaForStore,
	isImplementationAuthorAdmission,
	planApprovalFinalizationOp,
	prepareSourceApprovalFinalization,
	type SourceApprovalFinalization,
	showPlanAtCommit,
} from "../review-governance/implementation-state.js";
import {
	listOperatingRestrictions,
	type OperatingRestriction,
} from "../review-governance/restrictions.js";
import { routeAfterDecision } from "../review-governance/routing.js";
import {
	allowedChoicesForGate,
	createReviewGovernanceStore,
	type DerivedImplementationGate,
	deriveOpenImplementationGate,
} from "../review-governance/store.js";
import type {
	ReviewDecisionRoute,
	ReviewGateCause,
} from "../review-governance/types.js";
import { generateRunId, validateRunId } from "../run-id.js";
import { NdjsonTailer } from "../utils/ndjson-tailer.js";
import { StreamWriter } from "../utils/stream-writer.js";
import { version } from "../version.js";
import { type DbContext, resolveDbContext } from "./context.js";
import {
	assertNoLegacySubprojectState,
	type ControlPlaneResult,
	controlPlaneDbPath,
	controlPlaneStatePath,
	normalizeDbPath,
	resolveControlPlaneRoot,
	worktreesRoot,
} from "./control-plane.js";
import { createRecordContext, RecordContextError } from "./record-context.js";
import { createReviewBudgetContext } from "./review-budget-context.js";
import { resolveRunExecutionContext } from "./run-context.js";
import {
	type AmbientRunResult,
	type AmbientRunSource,
	requireAmbientRunId,
	resolveAmbientRunId,
} from "./run-identity.js";
import {
	clearPointerIfMatch,
	currentRunPath,
	writePointer,
} from "./run-pointer.js";
import { implementationExcludedPaths } from "./template-vars.js";

export type { PreparedRecordStep, PrepareRecordStepOutcome };

// ---------------------------------------------------------------------------
// Param interfaces
// ---------------------------------------------------------------------------

export interface RunInitParams {
	plan: string;
	allowDirty?: boolean;
	worktree?: boolean;
	worktreePath?: string;
}

export interface RunStateParams {
	run?: string;
	plan?: string;
	tail?: number;
	sinceStep?: number;
	startDir?: string;
	env?: NodeJS.Dict<string>;
	fetch?: boolean;
	allRefs?: boolean;
	/** Test seam for the already-resolved control-plane context. */
	dbContext?: DbContext;
	/** Warning sink; defaults to stderr. */
	warn?: (message: string) => void;
	/** Unit-test seam; production uses the git-backed progress resolver. */
	progressResolver?: typeof resolvePlanProgress;
}

export interface RunRecordParams {
	stepName?: string; // can come from pipe (template's step_name) or positional
	run?: string; // can come from pipe
	result?: string; // raw JSON string, "-" for stdin, "@path" for file; can come from pipe
	phase?: string;
	iteration?: number;
	sessionId?: string;
	model?: string;
	tokensIn?: number;
	tokensOut?: number;
	costUsd?: number;
	durationMs?: number;
	logPath?: string;
	startDir?: string;
	env?: NodeJS.Dict<string>;
	/**
	 * Who performed this step. Callers that know (invoke, protocol with role)
	 * MUST pass this. Omitted → `resolveRecordPerformer` default
	 * `{ kind: "system", role: "cli" }` except `human:*` steps.
	 * Never inferred from Git, OS username, or hostname.
	 */
	performer?: RecordPerformer;
}

export interface RunCompleteParams {
	run?: string;
	status?: "completed" | "aborted";
	reason?: string;
	startDir?: string;
	env?: NodeJS.Dict<string>;
}

export interface RunReopenParams {
	run?: string;
	startDir?: string;
	env?: NodeJS.Dict<string>;
}

export interface RunListParams {
	plan?: string;
	status?: string;
	limit?: number;
	startDir?: string;
	env?: NodeJS.Dict<string>;
}

/** Ambient sources `run list` may advertise. `flag` / `pipe` are never used here. */
export type ListAmbientSource = "environment" | "worktree" | "pointer";

const LIST_FOCUS_LABEL: Record<ListAmbientSource, string> = {
	environment: "env",
	worktree: "worktree",
	pointer: "pointer",
};

export interface ListRunRow {
	id: string;
	plan_path: string;
	status: string;
	created_at: string;
	updated_at: string;
	step_count: number;
	ambient?: true;
	ambient_source?: ListAmbientSource;
}

function isListAmbientSource(
	source: AmbientRunSource,
): source is ListAmbientSource {
	return (
		source === "environment" || source === "worktree" || source === "pointer"
	);
}

/**
 * Stamp the ambiently focused run (if listed). Resolution failures and
 * `source: "none"` leave the payload unmarked — list itself still succeeds.
 */
export function applyAmbientListMarker(
	runs: ListRunRow[],
	ambient: AmbientRunResult,
): ListRunRow[] {
	if (!ambient.ok || !ambient.runId || !isListAmbientSource(ambient.source)) {
		return runs;
	}
	const focused = runs.find((r) => r.id === ambient.runId);
	if (!focused) return runs;
	focused.ambient = true;
	focused.ambient_source = ambient.source;
	return runs;
}

export interface RunRelinkParams {
	run?: string;
	plan?: string | true; // path, or true for auto-search by filename
	worktree?: string;
	startDir?: string;
	env?: NodeJS.Dict<string>;
}

// ---------------------------------------------------------------------------
// RecordError — structured domain error for recording failures
// ---------------------------------------------------------------------------

/** Structured recording error — preserves code/detail without CLI side effects. */
export class RecordError extends Error {
	readonly code: string;
	readonly detail?: unknown;

	constructor(code: string, message: string, detail?: unknown) {
		super(message);
		this.name = "RecordError";
		this.code = code;
		this.detail = detail;
	}
}

/** Result from recording a step (no CLI side effects). */
export interface RecordStepResult {
	step_id: number;
	step_name: string;
	phase: string | null;
	iteration: number | null;
	recorded: boolean;
	/** Post-insert step count (idempotent re-records report the true total). */
	total_steps: number;
}

export interface RecordStepContext {
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	recordStore?: RecordStore;
	originFor?: (performer: RecordPerformer) => RecordOrigin;
	redactedRecorder?: () => RecordRecorder;
	/** Lines appended atomically with the step (for example a completion record). */
	extraOps?: (
		finalized: FinalizedRecordStep,
		envelope: ReturnType<typeof recordedEnvelope>,
	) => AppendOp[];
}

function storeGetLine(
	recordStore: RecordStore,
	runId: string,
	stream: "steps" | "decisions" | "budget",
	idempotencyKey: string,
): RecordLine | null {
	try {
		return recordStore.getLine(runId, stream, idempotencyKey);
	} catch (err) {
		if (err instanceof RecordStoreError && err.code === "RUN_NOT_FOUND") {
			return null;
		}
		throw err;
	}
}

function storeListLines(
	recordStore: RecordStore,
	runId: string,
	stream: "steps" | "decisions" | "budget",
): RecordLine[] {
	try {
		return recordStore.listLines(runId, stream);
	} catch (err) {
		if (err instanceof RecordStoreError && err.code === "RUN_NOT_FOUND") {
			return [];
		}
		throw err;
	}
}

function maxStoreIteration(
	lines: RecordLine[],
	stepName: string,
	phase: string | undefined,
): number | null {
	const phaseVal = phase ?? null;
	let max: number | null = null;
	for (const line of lines) {
		const payload = line.payload as Partial<StepRecordPayload> | null;
		if (!payload || typeof payload !== "object") continue;
		if (payload.step_name !== stepName) continue;
		if ((payload.phase ?? null) !== phaseVal) continue;
		if (typeof payload.iteration === "number") {
			if (max === null || payload.iteration > max) max = payload.iteration;
		}
	}
	return max;
}

function lastHeadCommit(lines: RecordLine[]): string | undefined {
	for (let i = lines.length - 1; i >= 0; i--) {
		const payload = lines[i]?.payload as Partial<StepRecordPayload> | undefined;
		if (typeof payload?.head_commit === "string" && payload.head_commit) {
			return payload.head_commit;
		}
	}
	return undefined;
}

function parseConfigJson(raw: string | null): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return null;
	}
}

function copyPerformer(performer: RecordPerformer): RecordPerformer {
	const out: RecordPerformer = { kind: performer.kind };
	if (performer.role !== undefined) out.role = performer.role;
	if (performer.provider !== undefined) out.provider = performer.provider;
	return out;
}

function parseStepPayload(payload: unknown): StepRecordPayload | null {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return null;
	}
	const p = payload as Partial<StepRecordPayload>;
	if (typeof p.step_name !== "string" || typeof p.iteration !== "number") {
		return null;
	}
	return p as StepRecordPayload;
}

function rethrowAsRecordError(err: unknown): never {
	if (err instanceof RecordError) throw err;
	if (err instanceof RecordContextError) {
		throw new RecordError(err.code, err.message, err.detail);
	}
	if (err instanceof RecordStoreError) {
		throw new RecordError(err.code, err.message);
	}
	throw err;
}

function ensureRunRecord(
	recordStore: RecordStore,
	run: RunRowV1,
	originFor: (performer: RecordPerformer) => RecordOrigin,
): void {
	if (recordStore.getRun(run.id) !== null) return;
	recordStore.putRun({
		id: run.id,
		plan_path: run.plan_path,
		config_json: parseConfigJson(run.config_json),
		created_at: run.created_at,
		sealed_at: null,
		status: "active",
		final_head_commit: null,
		cli_version: version,
		format_version: RUN_RECORD_FORMAT_VERSION,
		creator: null,
		materializer: originFor({ kind: "system", role: "exporter" }),
	});
}

async function resolveRecordWriter(
	params: { run: string; startDir?: string },
	dbContext?: RecordStepContext,
): Promise<{
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	recordStore: RecordStore;
	originFor: (performer: RecordPerformer) => RecordOrigin;
	redactedRecorder: () => RecordRecorder;
}> {
	if (
		dbContext?.recordStore &&
		dbContext.originFor &&
		dbContext.redactedRecorder
	) {
		return {
			db: dbContext.db,
			config: dbContext.config,
			controlPlane: dbContext.controlPlane,
			recordStore: dbContext.recordStore,
			originFor: dbContext.originFor,
			redactedRecorder: dbContext.redactedRecorder,
		};
	}
	if (dbContext?.recordStore && dbContext.originFor) {
		const originFor = dbContext.originFor;
		return {
			db: dbContext.db,
			config: dbContext.config,
			controlPlane: dbContext.controlPlane,
			recordStore: dbContext.recordStore,
			originFor,
			redactedRecorder: () =>
				originFor({ kind: "system", role: "cli" }).recorder,
		};
	}
	try {
		const ctx = await createRecordContext({
			runId: params.run,
			startDir: params.startDir,
			dbContext: dbContext
				? {
						projectRoot:
							dbContext.controlPlane?.controlPlaneRoot ?? process.cwd(),
						db: dbContext.db,
						config: dbContext.config,
						controlPlane: dbContext.controlPlane,
					}
				: undefined,
		});
		return {
			db: dbContext?.db ?? ctx.db,
			config: dbContext?.config ?? ctx.config,
			controlPlane: dbContext?.controlPlane ?? ctx.controlPlane,
			recordStore: ctx.recordStore,
			originFor: ctx.originFor,
			redactedRecorder: ctx.redactedRecorder,
		};
	} catch (err) {
		rethrowAsRecordError(err);
	}
}

async function writeRunRecordOnInit(opts: {
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	projectRoot: string;
	run: RunRowV1;
	resume: boolean;
}): Promise<void> {
	let ctx: Awaited<ReturnType<typeof createRecordContext>>;
	try {
		ctx = await createRecordContext({
			runId: opts.run.id,
			dbContext: {
				projectRoot: opts.projectRoot,
				db: opts.db,
				config: opts.config,
				controlPlane: opts.controlPlane,
			},
		});
	} catch (err) {
		if (err instanceof RecordContextError) {
			outputError(err.code, err.message, err.detail);
		}
		throw err;
	}

	const existing = ctx.recordStore.getRun(opts.run.id);
	if (opts.resume) {
		if (existing && existing.format_version > RUN_RECORD_FORMAT_VERSION) {
			return;
		}
		if (existing?.sealed_at) return;
		if (existing) return;
		ctx.recordStore.putRun({
			id: opts.run.id,
			plan_path: opts.run.plan_path,
			config_json: parseConfigJson(opts.run.config_json),
			created_at: opts.run.created_at,
			sealed_at: null,
			status: "active",
			final_head_commit: null,
			cli_version: version,
			format_version: RUN_RECORD_FORMAT_VERSION,
			creator: null,
			materializer: ctx.originFor({ kind: "system", role: "exporter" }),
		});
		return;
	}

	ctx.recordStore.putRun({
		id: opts.run.id,
		plan_path: opts.run.plan_path,
		config_json: {
			maxStepsPerRun: getMaxStepsPerRun(
				opts.config as unknown as Record<string, unknown>,
			),
		},
		created_at: opts.run.created_at,
		sealed_at: null,
		status: "active",
		final_head_commit: null,
		cli_version: version,
		format_version: RUN_RECORD_FORMAT_VERSION,
		creator: ctx.redactedRecorder(),
	});
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read --result value: raw JSON string, "-" for stdin, "@path" for file. */
async function readResultJson(raw: string): Promise<string> {
	if (raw === "-") {
		// Read from stdin
		const chunks: Buffer[] = [];
		for await (const chunk of Bun.stdin.stream()) {
			chunks.push(Buffer.from(chunk));
		}
		return Buffer.concat(chunks).toString("utf-8").trim();
	}

	if (raw.startsWith("@")) {
		const filePath = resolve(raw.slice(1));
		return readFileSync(filePath, "utf-8").trim();
	}

	return raw;
}

/** Get maxStepsPerRun from config, honoring deprecated maxAutoIterations alias. */
function getMaxStepsPerRun(config: Record<string, unknown>): number {
	if (
		typeof config === "object" &&
		config !== null &&
		"maxStepsPerRun" in config &&
		typeof config.maxStepsPerRun === "number"
	) {
		return config.maxStepsPerRun;
	}
	// Fallback: honor deprecated maxAutoIterations if maxStepsPerRun absent
	if (
		typeof config === "object" &&
		config !== null &&
		"maxAutoIterations" in config &&
		typeof config.maxAutoIterations === "number"
	) {
		return config.maxAutoIterations;
	}
	return 250; // default
}

/** Fixed v2 warning band — not configurable (203 plan-input assumption). */
export const STEP_WARNING_RATIO = 0.8;

export interface StepBudget {
	used: number;
	max: number;
	remaining: number;
}

export function computeStepBudget(used: number, max: number): StepBudget {
	return { used, max, remaining: Math.max(0, max - used) };
}

export function stepBudgetWarning(budget: StepBudget): string | undefined {
	if (budget.max <= 0) return undefined;
	if (budget.used / budget.max < STEP_WARNING_RATIO) return undefined;
	return `Approaching maxStepsPerRun (${budget.used}/${budget.max}); raise maxStepsPerRun or split the work.`;
}

type WorktreeAction = "reused" | "attached" | "created";

interface WorktreeInitResult {
	action: WorktreeAction;
	worktree_path: string;
	branch: string;
	warnings?: string[];
}

/**
 * Phase 4: Derive top-level `worktree_path` and `worktree_plan_path` fields
 * for the `run init` success payload. These fields sit alongside the nested
 * `worktree` object so that `extractPipeContext` (which reads top-level keys)
 * can propagate worktree context to downstream pipe consumers without having
 * to dive into nested structures.
 *
 * `worktree_plan_path` is the plan file path re-rooted into the mapped
 * worktree. It is only included when the plan file actually exists there.
 */
function deriveWorktreeContextFields(
	worktreeResult: WorktreeInitResult | undefined,
	planPath: string,
	controlPlaneRoot: string,
): { worktree_path?: string; worktree_plan_path?: string } {
	if (!worktreeResult) return {};

	const fields: { worktree_path?: string; worktree_plan_path?: string } = {
		worktree_path: worktreeResult.worktree_path,
	};

	// Derive worktree-relative plan path and include only if the file exists.
	const relPlanPath = relativePathUnder(planPath, controlPlaneRoot);
	if (relPlanPath !== null) {
		const worktreePlanPath = join(worktreeResult.worktree_path, relPlanPath);
		if (existsSync(worktreePlanPath)) {
			fields.worktree_plan_path = worktreePlanPath;
		}
	}

	return fields;
}

/**
 * Additive JSON fields for stale harness installs (201-harness-freshness §2.4).
 *
 * Returns `{}` when nothing is stale, so the common-case envelope is byte-identical
 * to the pre-freshness one. `warnings` and `harness_freshness` are purely additive:
 * no existing field changes type or disappears.
 */
function harnessFreshnessFields(
	stale: FreshnessReport[],
): Record<string, unknown> {
	if (stale.length === 0) return {};
	return {
		warnings: stale.map(
			(r) => `${r.harness} (${r.scope}) assets are ${r.status}`,
		),
		harness_freshness: stale.map((r) => ({
			harness: r.harness,
			scope: r.scope,
			status: r.status,
			reason: r.reason,
		})),
	};
}

/**
 * Phase 3b: `stateDir` parameter anchors worktree path to
 * `<projectRoot>/<stateDir>/worktrees/` instead of `<projectRoot>/.5x/worktrees/`.
 * `worktree.root` in config overrides the parent directory entirely.
 */
function deriveDefaultWorktreeDir(
	projectRoot: string,
	planPath: string,
	stateDir = ".5x",
	configuredRoot?: string,
): string {
	const slug = planSlugFromPath(planPath);
	const hash = createHash("sha256").update(planPath).digest("hex").slice(0, 6);
	return join(
		worktreesRoot(projectRoot, stateDir, configuredRoot),
		`${slug}-${hash}`,
	);
}

/**
 * Resolve a configured path against projectRoot.
 * Note: paths.* values are always absolute after config loading,
 * so this is effectively a no-op for config paths. Kept for
 * non-config paths that may still be relative.
 */
function resolveConfiguredPath(
	projectRoot: string,
	configuredPath: string,
): string {
	return isAbsolute(configuredPath)
		? resolve(configuredPath)
		: resolve(projectRoot, configuredPath);
}

async function ensureRunWorktree(
	db: Database,
	projectRoot: string,
	planPath: string,
	explicitPath: string | undefined,
	postCreateHook: string | undefined,
	stateDir = ".5x",
	configuredRoot?: string,
): Promise<WorktreeInitResult> {
	const gitWorktrees = await listWorktrees(projectRoot);

	if (explicitPath) {
		const absPath = realpathExisting(explicitPath);
		const match = gitWorktrees.find(
			(w) => realpathExisting(w.path) === absPath,
		);
		if (!match) {
			if (!existsSync(absPath)) {
				outputError(
					"WORKTREE_NOT_FOUND",
					`Worktree path not found: ${absPath}`,
					{
						path: absPath,
					},
				);
			}
			outputError(
				"WORKTREE_INVALID",
				`Path is not a git worktree in this repository: ${absPath}`,
				{ path: absPath },
			);
		}

		upsertPlan(db, {
			planPath,
			worktreePath: absPath,
			branch: match.branch,
		});

		return {
			action: "attached",
			worktree_path: absPath,
			branch: match.branch,
		};
	}

	const existing = getPlan(db, planPath);
	if (existing?.worktree_path) {
		const existingPath = realpathExisting(existing.worktree_path);
		const match = gitWorktrees.find(
			(w) => realpathExisting(w.path) === existingPath,
		);
		if (match) {
			return {
				action: "reused",
				worktree_path: match.path,
				branch: match.branch,
			};
		}
	}

	const expectedBranch = branchNameFromPlan(planPath);
	const cwd = realpathExisting(".");
	const cwdWorktree = gitWorktrees.find(
		(w) => realpathExisting(w.path) === cwd,
	);
	if (
		cwdWorktree &&
		(cwdWorktree.branch === expectedBranch ||
			isBranchRelevant(cwdWorktree.branch, planPath))
	) {
		upsertPlan(db, {
			planPath,
			worktreePath: cwdWorktree.path,
			branch: cwdWorktree.branch,
		});
		return {
			action: "attached",
			worktree_path: cwdWorktree.path,
			branch: cwdWorktree.branch,
		};
	}

	const candidates = gitWorktrees.filter(
		(w) => w.branch === expectedBranch || isBranchRelevant(w.branch, planPath),
	);

	if (candidates.length === 1) {
		const candidate = candidates[0] as { path: string; branch: string };
		upsertPlan(db, {
			planPath,
			worktreePath: candidate.path,
			branch: candidate.branch,
		});
		return {
			action: "attached",
			worktree_path: candidate.path,
			branch: candidate.branch,
		};
	}

	if (candidates.length > 1) {
		outputError(
			"WORKTREE_AMBIGUOUS",
			`Multiple matching worktrees found for plan: ${planPath}`,
			{
				plan_path: planPath,
				expected_branch: expectedBranch,
				candidates: candidates.map((w) => ({
					worktree_path: w.path,
					branch: w.branch,
				})),
			},
		);
	}

	const branch = expectedBranch;
	const wtPath = deriveDefaultWorktreeDir(
		projectRoot,
		planPath,
		stateDir,
		configuredRoot,
	);

	const physicalWtPath = realpathExisting(wtPath);
	const existingByPath = gitWorktrees.find(
		(w) => realpathExisting(w.path) === physicalWtPath,
	);
	if (existingByPath) {
		upsertPlan(db, {
			planPath,
			worktreePath: wtPath,
			branch: existingByPath.branch,
		});
		return {
			action: "attached",
			worktree_path: wtPath,
			branch: existingByPath.branch,
		};
	}

	if (existsSync(wtPath)) {
		outputError(
			"WORKTREE_INVALID",
			`Default worktree path exists but is not registered in git: ${wtPath}`,
			{ path: wtPath },
		);
	}

	try {
		await createWorktree(projectRoot, branch, wtPath);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		outputError(
			"WORKTREE_ERROR",
			`Failed to create worktree for plan \`${planPath}\`: ${detail} No worktree was attached or created for this run. Re-run without --worktree to use the current checkout, or fix the worktree error and retry.`,
			{
				plan_path: planPath,
				worktree_path: wtPath,
				branch,
			},
		);
	}

	const warnings: string[] = [];
	if (postCreateHook) {
		try {
			await runWorktreeSetupCommand(wtPath, postCreateHook);
		} catch (err) {
			const msg = `postCreate hook failed: ${err instanceof Error ? err.message : String(err)}`;
			process.stderr.write(`Warning: ${msg}\n`);
			warnings.push(msg);
		}
	}

	upsertPlan(db, {
		planPath,
		worktreePath: wtPath,
		branch,
	});

	return {
		action: "created",
		worktree_path: wtPath,
		branch,
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

function formatStep(step: StepRow) {
	return {
		id: step.id,
		step_name: step.step_name,
		phase: step.phase,
		iteration: step.iteration,
		result_json: step.result_json,
		session_id: step.session_id,
		model: step.model,
		tokens_in: step.tokens_in,
		tokens_out: step.tokens_out,
		cost_usd: step.cost_usd,
		duration_ms: step.duration_ms,
		log_path: step.log_path,
		created_at: step.created_at,
	};
}

export interface ReviewBudgetState {
	status: "active" | "v1_compat" | "uninitialized";
	mode: ReviewBudgetMode;
	capture_kind?: "initial" | "opt_in";
	B0?: number;
	B?: number;
	W?: number;
	R?: number;
	projected_effort?: number;
	S?: number;
	N?: number;
	D?: number;
	E?: number;
	A?: number;
	P?: number;
	I?: number | null;
	baseline_direction?: BaselineDirection | null;
	budget_band?: BudgetBand;
	budget_alerts?: BudgetAlert[];
	requires_human?: boolean;
	stale_plan?: true;
	enforcement_implemented: boolean;
}

export interface ReviewGovernanceState {
	normalized_route?: ReviewDecisionRoute;
	normalized_readiness?: "ready" | "ready_with_corrections" | "not_ready";
	active_gate?: {
		gate_id: string;
		snapshot_id: string;
		causes: ReviewGateCause[];
		allowed_choices: ReviewDecisionPayload["choice"][];
	};
	governing_baseline: number;
	approved_scope: { retained: string[]; removed: string[] };
	accepted_risks: Array<{
		decision_id: string;
		finding_id: string;
		fingerprint: string;
	}>;
	decision_count: number;
	latest_decisions: Array<{
		decision_id: string;
		gate_id: string;
		choice: ReviewDecisionPayload["choice"];
		snapshot_id: string;
		created_at: string;
	}>;
	diagnostics: string[];
	/** A recorded enforced `human_gate` with no gate, with same-run recovery. */
	gate_inconsistency?: GatelessHumanGateReport;
}

/** Build the dashboard/CLI read model strictly from authoritative records. */
export function buildReviewGovernanceState(input: {
	runId: string;
	b0: number;
	recordStore: RecordStore;
	reviewBudgetStore: ReviewBudgetStore;
	governingState?: GoverningReviewState;
}): ReviewGovernanceState {
	const listed = listGovernanceDecisions(input.recordStore, input.runId);
	const governanceStore = createReviewGovernanceStore(input.recordStore);
	const governing =
		input.governingState ??
		governanceStore.deriveGoverningState(input.runId, input.b0);
	const latestSnapshot = input.reviewBudgetStore.latestSnapshot(input.runId);
	const activeGate = governanceStore.deriveOpenGate(input.runId);
	let normalizedRoute: ReviewDecisionRoute | undefined;
	let normalizedReadiness: ReviewGovernanceState["normalized_readiness"];
	let latestVerdict: ReviewerVerdict | undefined;
	const readDiagnostics: string[] = [];
	if (latestSnapshot?.stepName && latestSnapshot.iteration !== null) {
		const key = stepIdempotencyKey({
			runId: input.runId,
			stepName: latestSnapshot.stepName,
			phase: latestSnapshot.phase,
			iteration: latestSnapshot.iteration,
		});
		const result = (
			input.recordStore.getLine(input.runId, "steps", key)?.payload as
				| Partial<StepRecordPayload>
				| undefined
		)?.result_json;
		if (result && typeof result === "object") {
			latestVerdict = result as ReviewerVerdict;
			const governance = (result as { governance?: unknown }).governance;
			if (governance && typeof governance === "object") {
				const route = (governance as { route?: unknown }).route;
				if (
					route === "complete" ||
					route === "author_revision" ||
					route === "final_corrections" ||
					route === "human_gate"
				)
					normalizedRoute = route;
				const readiness = (governance as { normalizedReadiness?: unknown })
					.normalizedReadiness;
				if (
					readiness === "ready" ||
					readiness === "ready_with_corrections" ||
					readiness === "not_ready"
				)
					normalizedReadiness = readiness;
			}
		}
	}
	const latestDecision = governing.history.at(-1);
	if (
		latestDecision &&
		latestSnapshot &&
		latestVerdict &&
		latestDecision.snapshotId === latestSnapshot.id
	) {
		if (latestSnapshot.derived) {
			normalizedRoute = routeAfterDecision({
				latestVerdict,
				latestBudgetSnapshot: latestSnapshot,
				newGoverningState: governing,
				decision: latestDecision,
			});
		} else {
			// Snapshots written before derived budget projection was persisted are
			// valid record history. Their governing fold remains readable, but there
			// is not enough authoritative input to replay a post-decision route.
			readDiagnostics.push(
				`${latestDecision.decisionId}: post-decision route unavailable because the legacy snapshot has no derived budget`,
			);
		}
	}
	const gateInconsistency = activeGate
		? null
		: planGatelessReport({
				recordStore: input.recordStore,
				runId: input.runId,
			});
	if (gateInconsistency) readDiagnostics.push(gateInconsistency.message);
	const diagnostics = [
		...listed.diagnostics,
		...governing.auditOnly.map(
			(entry) => `${entry.decision.decisionId}: ${entry.diagnostic}`,
		),
		...readDiagnostics,
	];
	return {
		...(normalizedRoute ? { normalized_route: normalizedRoute } : {}),
		...(normalizedReadiness
			? { normalized_readiness: normalizedReadiness }
			: {}),
		...(activeGate
			? {
					active_gate: {
						gate_id: activeGate.gateId,
						snapshot_id: activeGate.snapshotId,
						causes: structuredClone(activeGate.causes),
						allowed_choices: allowedChoicesForGate({
							causes: activeGate.causes,
							baselineReestimatePending:
								governing.baselineReestimatePending !== undefined,
						}),
					},
				}
			: {}),
		governing_baseline: governing.governingBaseline,
		approved_scope: structuredClone(governing.approvedScope),
		accepted_risks: governing.acceptedRisks.map((risk) => ({
			decision_id: risk.decisionId,
			finding_id: risk.findingId,
			fingerprint: risk.fingerprint,
		})),
		decision_count: listed.decisions.length,
		latest_decisions: [...listed.decisions].slice(-10).map((decision) => ({
			decision_id: decision.decisionId,
			gate_id: decision.gateId,
			choice: decision.choice,
			snapshot_id: decision.snapshotId,
			created_at: decision.createdAt,
		})),
		diagnostics,
		...(gateInconsistency ? { gate_inconsistency: gateInconsistency } : {}),
	};
}

export function tryBuildReviewGovernanceState(
	input: Parameters<typeof buildReviewGovernanceState>[0],
	warn: (message: string) => void,
): ReviewGovernanceState | undefined {
	try {
		return buildReviewGovernanceState(input);
	} catch (error) {
		warn(
			`Unable to read review governance records for run ${input.runId}; omitting review_governance: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

export interface ImplementationGovernanceClaimView {
	creditClaimId: string;
	phase: string;
	status: ImplementationCreditClaimRecord["status"] | "unassessed";
	due: boolean;
	reconciled: boolean;
	approvedArchitectureDelta: number;
	/** Approved envelope after a waiver or reduction. Not a measured post-state. */
	effectiveApprovedMagnitude: number;
	/** Measured post-state. Null when the claim has not been assessed. */
	measuredArchitectureDelta: number | null;
	/**
	 * Spendable realized magnitude. Zero for waived, not_realized, pending,
	 * future, and unassessed claims.
	 */
	realizedCredit: number;
	/** True only when measured simplification was actually retained. */
	physicallyRealized: boolean;
	waiverDecisionId: string | null;
}

export interface ImplementationGovernanceCreditView {
	grossEffort: number;
	inheritedBaseline: number;
	standardCeiling: number;
	effectiveCeiling: number;
	absoluteCeiling: number;
	provisionalCredit: number;
	realizedCredit: number;
	positiveBurden: number;
}

/** Run-state read model. Readiness fields stay; presentation is additive. */
export interface ImplementationGovernanceState
	extends ImplementationGovernanceReadiness {
	domain: "implementation";
	phase: string | null;
	binding: {
		id: string;
		sourceRunId: string;
		sourceSnapshotId: string;
		sourceBaselineId: string;
		approvedPlanCommit: string;
		mode: "advisory" | "enforced";
	} | null;
	reviewedRange: {
		phase: string;
		contextId: string;
		baseCommit: string;
		reviewedCommit: string;
		patchHash: string;
	} | null;
	activeGate: {
		gateId: string;
		phase: string;
		observationId: string;
		bindingId: string;
		causes: DerivedImplementationGate["causes"];
	} | null;
	qualityAttempt: {
		id: string;
		observationId: string;
		phase: string;
		outcome: ImplementationCorrectionAttemptPayload["outcome"];
		shortcutInvalidated: boolean;
		qualityPassed: boolean;
		qualitySkipped: boolean;
		qualityTimedOut: boolean;
	} | null;
	claims: ImplementationGovernanceClaimView[];
	telemetry: {
		phase: string;
		reviewCycles: number;
		fixCycles: number;
		reviewOriginatedCommits: number;
		qualityReruns: number;
		classCounts: ImplementationReviewObservationPayload["telemetry"]["classCounts"];
		planAmendments: number;
		addedPaths: string[];
		effortVariance: number;
		architectureVariance: number;
	} | null;
	credit: ImplementationGovernanceCreditView | null;
	/** Accepted operating restrictions on this binding, every phase. */
	restrictions: OperatingRestriction[];
	/**
	 * Original binding provenance versus the effective revision. Absent when
	 * the caller did not supply a record store. Never implementation completion.
	 */
	revision?: RevisionProvenance | RevisionProvenanceFailure;
	/**
	 * A recorded enforced `human_gate` with no gate (historical records only).
	 * Carries the same-run repair and corrective-review commands. Absent when
	 * consistent or when the caller did not supply a record store.
	 */
	gatelessHumanGate?: GatelessHumanGateReport;
}

function phaseOrdinal(
	phaseMap: readonly { id: string }[],
	phaseId: string,
): number {
	return phaseMap.findIndex((phase) => phase.id === phaseId);
}

function approvedIntrinsicClaims(binding: ImplementationBindingPayload): Array<{
	creditClaimId: string;
	phase: string;
	approvedArchitectureDelta: number;
}> {
	const claims = [];
	for (const item of binding.ledger.workItems) {
		if (item.architectureDelta >= 0) continue;
		const claim = item.debtClaim;
		if (!isCompleteDebtClaimEvidence(claim)) continue;
		if (claim.coupling !== "intrinsic") continue;
		const target = binding.debtTargets.find(
			(entry) => entry.claimId === claim.debtClaimId,
		);
		if (!target || phaseOrdinal(binding.phaseMap, target.phaseId) < 0) continue;
		claims.push({
			creditClaimId: claim.debtClaimId,
			phase: target.phaseId,
			approvedArchitectureDelta: item.architectureDelta,
		});
	}
	return claims;
}

function latestClaimRecord(
	reconciliations: readonly ImplementationCreditReconciliationPayload[],
	bindingId: string,
	creditClaimId: string,
): ImplementationCreditClaimRecord | undefined {
	for (const record of [...reconciliations].reverse()) {
		if (record.bindingId !== bindingId) continue;
		const claim = record.claims.find(
			(entry) => entry.creditClaimId === creditClaimId,
		);
		if (claim) return claim;
	}
	return undefined;
}

function claimView(
	claim: ReturnType<typeof approvedIntrinsicClaims>[number],
	record: ImplementationCreditClaimRecord | undefined,
	due: boolean,
): ImplementationGovernanceClaimView {
	const status = record?.status ?? "unassessed";
	const measured = record?.realizedArchitectureDelta ?? null;
	const effective =
		record?.effectiveApprovedMagnitude ??
		Math.abs(claim.approvedArchitectureDelta);
	const spendable =
		status === "realized" || status === "partial"
			? Math.min(Math.abs(measured ?? 0), effective)
			: 0;
	return {
		creditClaimId: claim.creditClaimId,
		phase: claim.phase,
		status,
		due,
		reconciled:
			status === "realized" ||
			status === "partial" ||
			status === "not_realized" ||
			status === "waived",
		approvedArchitectureDelta: claim.approvedArchitectureDelta,
		effectiveApprovedMagnitude: effective,
		measuredArchitectureDelta: measured,
		realizedCredit: spendable,
		physicallyRealized: spendable > 0,
		waiverDecisionId: record?.waiverDecisionId ?? null,
	};
}

function creditView(
	binding: ImplementationBindingPayload,
	reconciliations: readonly ImplementationCreditReconciliationPayload[],
): ImplementationGovernanceCreditView {
	const latest = [...reconciliations]
		.reverse()
		.find((record) => record.bindingId === binding.id);
	if (latest) {
		return {
			grossEffort: latest.budget.W,
			inheritedBaseline: latest.budget.B,
			standardCeiling: latest.budget.S,
			effectiveCeiling: latest.budget.E,
			absoluteCeiling: latest.budget.A,
			provisionalCredit: latest.budget.provisionalCredit,
			realizedCredit: latest.budget.realizedCredit,
			positiveBurden: latest.budget.P,
		};
	}
	// Before any reconciliation every approved intrinsic claim is still
	// provisional; count it so the ceiling matches the reported credit.
	const provisionalCredit = approvedIntrinsicClaims(binding).reduce(
		(sum, claim) => sum + Math.abs(claim.approvedArchitectureDelta),
		0,
	);
	const derived = deriveBudget({
		B0: binding.b0,
		B: binding.governingB,
		I: null,
		workItems: binding.ledger.workItems,
		findings: [],
		assessments: [],
		config: binding.thresholds,
		semanticHumanRequired: false,
		approvedClaimContribution: {
			spendableN: provisionalCredit,
			provisionalN: provisionalCredit,
			realizedN: 0,
		},
	});
	return {
		grossEffort: derived.W,
		inheritedBaseline: derived.B,
		standardCeiling: derived.S,
		effectiveCeiling: derived.E,
		absoluteCeiling: derived.A,
		provisionalCredit,
		realizedCredit: 0,
		positiveBurden: derived.P,
	};
}

/**
 * Add binding, range, gate, quality, claim, and credit detail to readiness.
 * Waived and not-realized claims contribute zero realized credit.
 */
export function presentImplementationGovernance(input: {
	readiness: ImplementationGovernanceReadiness;
	binding: ImplementationBindingPayload | null;
	contexts: readonly ImplementationReviewContextPayload[];
	observations: readonly ImplementationReviewObservationPayload[];
	reconciliations: readonly ImplementationCreditReconciliationPayload[];
	correctionAttempts: readonly ImplementationCorrectionAttemptPayload[];
	activeGate: DerivedImplementationGate | null;
	restrictions?: readonly OperatingRestriction[];
	recordStore?: RecordStore;
	runId?: string;
}): ImplementationGovernanceState {
	const binding = input.binding;
	const observations = binding
		? input.observations.filter((row) => row.bindingId === binding.id)
		: [];
	const latestObservation = observations.at(-1);
	const context = latestObservation
		? input.contexts.find((row) => row.id === latestObservation.contextId)
		: undefined;
	const focusPhase =
		latestObservation?.phase ?? binding?.phaseMap[0]?.id ?? null;
	const focusIndex =
		binding && focusPhase ? phaseOrdinal(binding.phaseMap, focusPhase) : -1;
	const attempt = [...input.correctionAttempts]
		.reverse()
		.find(
			(row) =>
				binding !== null &&
				row.bindingId === binding.id &&
				(latestObservation === undefined ||
					row.observationId === latestObservation.id),
		);
	const telemetry = latestObservation?.telemetry;
	return {
		...input.readiness,
		domain: "implementation",
		phase: focusPhase,
		binding: binding
			? {
					id: binding.id,
					sourceRunId: binding.sourceRunId,
					sourceSnapshotId: binding.sourceSnapshotId,
					sourceBaselineId: binding.sourceBaselineId,
					approvedPlanCommit: binding.approvedPlanCommit,
					mode: binding.mode,
				}
			: null,
		reviewedRange:
			context && latestObservation
				? {
						phase: latestObservation.phase,
						contextId: context.id,
						baseCommit: context.baseCommit,
						reviewedCommit: context.reviewedCommit,
						patchHash: context.patchHash,
					}
				: null,
		activeGate: input.activeGate
			? {
					gateId: input.activeGate.gateId,
					phase: input.activeGate.phase,
					observationId: input.activeGate.observationId,
					bindingId: input.activeGate.bindingId,
					causes: structuredClone(input.activeGate.causes),
				}
			: null,
		qualityAttempt: attempt
			? {
					id: attempt.id,
					observationId: attempt.observationId,
					phase: attempt.phase,
					outcome: attempt.outcome,
					shortcutInvalidated: attempt.shortcutInvalidated,
					qualityPassed: attempt.qualityPassed,
					qualitySkipped: attempt.qualitySkipped,
					qualityTimedOut: attempt.qualityTimedOut,
				}
			: null,
		claims: binding
			? approvedIntrinsicClaims(binding).map((claim) =>
					claimView(
						claim,
						latestClaimRecord(
							input.reconciliations,
							binding.id,
							claim.creditClaimId,
						),
						focusIndex >= 0 &&
							phaseOrdinal(binding.phaseMap, claim.phase) <= focusIndex,
					),
				)
			: [],
		telemetry:
			telemetry && latestObservation
				? {
						phase: latestObservation.phase,
						reviewCycles: telemetry.reviewCycles,
						fixCycles: telemetry.fixCycles,
						reviewOriginatedCommits: telemetry.reviewOriginatedCommits,
						qualityReruns: telemetry.qualityReruns,
						classCounts: { ...telemetry.classCounts },
						planAmendments: telemetry.planAmendments,
						addedPaths: [...telemetry.addedPaths],
						effortVariance: telemetry.effortVariance,
						architectureVariance: telemetry.architectureVariance,
					}
				: null,
		credit: binding ? creditView(binding, input.reconciliations) : null,
		restrictions: structuredClone([...(input.restrictions ?? [])]),
		...(binding && input.recordStore && input.runId
			? {
					revision: readRevisionProvenance({
						binding,
						recordStore: input.recordStore,
						runId: input.runId,
					}),
				}
			: {}),
		...gatelessGovernanceField(input),
	};
}

function gatelessGovernanceField(input: {
	readiness: ImplementationGovernanceReadiness;
	binding: ImplementationBindingPayload | null;
	recordStore?: RecordStore;
	runId?: string;
}): { gatelessHumanGate?: GatelessHumanGateReport } {
	if (!input.binding || !input.recordStore || !input.runId) return {};
	if (input.binding.mode !== "enforced") return {};
	for (const phase of input.binding.phaseMap) {
		const report = implementationGatelessReport({
			recordStore: input.recordStore,
			runId: input.runId,
			phase: phase.id,
			planDrifted: input.readiness.planDrifted,
		});
		if (report) return { gatelessHumanGate: report };
	}
	return {};
}

function openImplementationGate(
	recordStore: RecordStore,
	runId: string,
	binding: ImplementationBindingPayload | null,
): DerivedImplementationGate | null {
	if (!binding) return null;
	for (const phase of binding.phaseMap) {
		const gate = deriveOpenImplementationGate(recordStore, runId, phase.id);
		if (gate) return gate;
	}
	return null;
}

function tryPresentImplementationGovernance(
	input: {
		readiness: ImplementationGovernanceReadiness;
		store: ReviewBudgetStore;
		recordStore: RecordStore;
		runId: string;
	},
	warn: (message: string) => void,
): ImplementationGovernanceState | undefined {
	try {
		const binding = input.store.getImplementationBinding(input.runId);
		const observations = binding
			? input.store.listImplementationReviews(input.runId)
			: [];
		const contexts = observations.flatMap((observation) => {
			const context = input.store.getImplementationReviewContext(
				input.runId,
				observation.contextId,
			);
			return context ? [context] : [];
		});
		return presentImplementationGovernance({
			readiness: input.readiness,
			binding,
			contexts,
			observations,
			reconciliations: binding
				? input.store.listImplementationCreditReconciliations(input.runId)
				: [],
			correctionAttempts: binding
				? input.store.listImplementationCorrectionAttempts(input.runId)
				: [],
			activeGate: openImplementationGate(
				input.recordStore,
				input.runId,
				binding,
			),
			restrictions: binding
				? listOperatingRestrictions({
						recordStore: input.recordStore,
						runId: input.runId,
						bindingId: binding.id,
					})
				: [],
			recordStore: input.recordStore,
			runId: input.runId,
		});
	} catch (error) {
		warn(
			`Unable to read implementation governance detail for run ${input.runId}; omitting implementation_governance: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

function tryDeriveGoverningReviewState(
	recordStore: RecordStore,
	runId: string,
	b0: number,
	warn: (message: string) => void,
): GoverningReviewState | undefined {
	try {
		return createReviewGovernanceStore(recordStore).deriveGoverningState(
			runId,
			b0,
		);
	} catch (error) {
		warn(
			`Unable to fold review governance records for run ${runId}; using the captured baseline: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

/**
 * Build the delivery-budget header from authoritative record lines. The
 * facade deliberately reads through (and repairs) an empty SQLite index.
 */
function readBoundaryBudget(
	markdown: string,
	store: Parameters<typeof expectedSchemaForStore>[0],
	runId: string,
): DeliveryBudgetParseResult {
	let expected: ReturnType<typeof expectedSchemaForStore>;
	try {
		expected = expectedSchemaForStore(store, runId);
	} catch (error) {
		const described = describeBindingReadError(error);
		throw new RecordError(described.code, described.message);
	}
	const loaded = readAuthoritativeBudget(markdown, expected);
	if (!loaded.ok) {
		throw new RecordError(loaded.code, planSchemaCommandMessage(loaded));
	}
	return loaded.parsed;
}

function authoritativeBudgetOk(
	markdown: string,
	store: Parameters<typeof expectedSchemaForStore>[0],
	runId: string,
): boolean {
	try {
		return readBoundaryBudget(markdown, store, runId).ok;
	} catch (error) {
		if (error instanceof RecordError) {
			outputError(error.code, error.message, error.detail);
		}
		throw error;
	}
}

export function buildReviewBudgetState(input: {
	runId: string;
	mode: ReviewBudgetMode;
	store: ReviewBudgetStore;
	hasPriorPlanReviewerStep: boolean;
	currentPlanMarkdown?: string;
	governingBaseline?: number;
	semanticHumanRequiredFor?: (
		snapshot: NonNullable<ReturnType<ReviewBudgetStore["latestSnapshot"]>>,
	) => boolean;
}): ReviewBudgetState | undefined {
	const baseline = input.store.getBaseline(input.runId);
	if (!baseline) {
		if (input.mode === "off") return undefined;
		return {
			status: input.hasPriorPlanReviewerStep ? "v1_compat" : "uninitialized",
			mode: input.mode,
			enforcement_implemented: false,
		};
	}
	const pinnedMode = baseline.mode;

	const snapshots = input.store.listSnapshots(input.runId);
	const latest = snapshots.at(-1);
	const initialAssessment = snapshots.find(
		(snapshot) => snapshot.baselineAssessment !== undefined,
	)?.baselineAssessment;
	let currentParse: DeliveryBudgetParseResult | undefined;
	if (input.currentPlanMarkdown !== undefined) {
		const loaded = readAuthoritativeBudget(
			input.currentPlanMarkdown,
			expectedSchemaForStore(input.store, input.runId),
		);
		if (loaded.ok) currentParse = loaded.parsed;
	}

	let derived = latest?.derived ?? null;
	// baselineAssessment is a record fact. A cache row with no derived JSON (or
	// an old/incomplete derived row) must not erase the initial estimate.
	if (
		latest &&
		(derived === null ||
			(derived.I === null && initialAssessment !== undefined))
	) {
		derived = deriveBudget({
			B0: baseline.b0,
			B: input.governingBaseline ?? baseline.b,
			I: initialAssessment?.independentEffortEstimate ?? null,
			workItems: latest.currentLedger.workItems,
			findings: latest.findings,
			assessments: latest.assessments,
			config: baseline.configSnapshot,
			semanticHumanRequired: input.semanticHumanRequiredFor?.(latest) ?? false,
		});
	}
	if (!latest) {
		const ledger = currentParse?.ok
			? currentParse.value
			: baseline.originalLedger;
		derived = deriveBudget({
			B0: baseline.b0,
			B: input.governingBaseline ?? baseline.b,
			I: null,
			workItems: ledger.workItems,
			findings: [],
			assessments: [],
			config: baseline.configSnapshot,
			semanticHumanRequired: false,
		});
	}

	const stalePlan =
		latest !== undefined &&
		currentParse?.ok === true &&
		derived !== null &&
		sumEffort(currentParse.value.workItems) !== derived.W;
	return {
		status: "active",
		mode: pinnedMode,
		capture_kind: baseline.captureKind,
		B0: baseline.b0,
		B: derived?.B ?? input.governingBaseline ?? baseline.b,
		...(derived
			? {
					W: derived.W,
					R: derived.R,
					projected_effort: derived.projectedEffort,
					S: derived.S,
					N: derived.N,
					D: derived.D,
					E: derived.E,
					A: derived.A,
					P: derived.P,
					I: derived.I,
					baseline_direction: derived.baselineDirection,
					budget_band: derived.budgetBand,
					budget_alerts: derived.budgetAlerts,
					requires_human: derived.requiresHuman,
				}
			: {}),
		...(stalePlan ? { stale_plan: true as const } : {}),
		enforcement_implemented: pinnedMode === "enforced",
	};
}

export function tryBuildReviewBudgetState(
	input: Parameters<typeof buildReviewBudgetState>[0],
	warn: (message: string) => void,
): ReviewBudgetState | undefined {
	try {
		return buildReviewBudgetState(input);
	} catch (error) {
		warn(
			`Unable to read review budget records for run ${input.runId}; omitting review_budget: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

function resultHasHumanRequired(result: unknown): boolean {
	let value = result;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return false;
		}
	}
	if (typeof value !== "object" || value === null) return false;
	const items = (value as { items?: unknown }).items;
	return (
		Array.isArray(items) &&
		items.some(
			(item) =>
				typeof item === "object" &&
				item !== null &&
				(item as { action?: unknown }).action === "human_required",
		)
	);
}

export function semanticHumanRequiredFromSteps(
	snapshot: {
		stepName?: string;
		phase: string | null;
		iteration: number | null;
	},
	steps: ReadonlyArray<{
		step_name: string;
		phase: string | null;
		iteration: number | null;
		result_json: unknown;
	}>,
): boolean {
	if (!snapshot.stepName) return false;
	const step = steps.find(
		(candidate) =>
			candidate.step_name === snapshot.stepName &&
			candidate.phase === snapshot.phase &&
			candidate.iteration === snapshot.iteration,
	);
	return resultHasHumanRequired(step?.result_json);
}

// ---------------------------------------------------------------------------
// Text formatters
// ---------------------------------------------------------------------------

/** Format duration_ms as human-readable string (e.g., "2m 15s" or "45s"). */
function formatDuration(ms: number): string {
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes > 0) {
		return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	}
	return `${seconds}s`;
}

/** Format cost as $X.XX. */
function formatCost(usd: number): string {
	return `$${usd.toFixed(2)}`;
}

/**
 * Human-readable text formatter for `run state` output.
 *
 * Renders a run info header, padded step table, and summary line.
 * Omits columns where all values are null.
 */
export function formatStateText(data: {
	run: {
		id: string;
		plan_path: string;
		status: string;
		created_at: string;
		updated_at: string;
		worktree_path?: string;
	};
	steps: Array<{
		id?: number | null;
		step_name: string;
		phase: string | null;
		iteration: number | null;
		duration_ms: number | null;
		cost_usd: number | null;
		created_at: string;
		[key: string]: unknown;
	}>;
	summary: {
		total_steps: number;
		phases_completed: string[];
		total_tokens_in: number;
		total_tokens_out: number;
		total_cost_usd: number;
		total_duration_ms: number;
	};
	steps_used: number;
	max_steps: number;
	steps_remaining: number;
	source?: string;
	source_ref?: string;
	source_age_seconds?: number;
	creator?: RecordRecorder | null;
	sealer?: RecordRecorder | null;
	exported_by?: RecordOrigin;
	review_budget?: ReviewBudgetState;
	review_governance?: ReviewGovernanceState;
	implementation_governance?: ImplementationGovernanceState;
}): void {
	const { run, steps, summary } = data;

	const sourceLine =
		typeof data.source === "string"
			? formatProgressSourceLine({
					kind:
						data.source === "worktree"
							? "worktree"
							: data.source === "HEAD"
								? "HEAD"
								: data.source === "diverged"
									? "diverged"
									: data.source === "backfilled"
										? "backfilled"
										: "remote",
					label: data.source,
					age_seconds: data.source_age_seconds,
				})
			: null;
	if (sourceLine) console.log(sourceLine);

	// Header
	console.log(`Run:     ${run.id}`);
	console.log(`Plan:    ${run.plan_path}`);
	console.log(`Status:  ${run.status}`);
	console.log(`Created: ${run.created_at}`);
	if (data.creator !== undefined || data.exported_by) {
		for (const line of formatAttributionLines({
			creator: data.creator ?? null,
			sealer: data.sealer,
			exported_by: data.exported_by,
		})) {
			console.log(line);
		}
	}
	console.log(
		`Steps:   ${data.steps_used} / ${data.max_steps} (${data.steps_remaining} remaining)`,
	);
	if (data.review_budget) {
		const budget = data.review_budget;
		const modeLabel =
			budget.mode === "enforced"
				? "enforced: deterministic governance routing active"
				: "advisory";
		if (
			budget.status === "active" &&
			budget.W !== undefined &&
			budget.R !== undefined &&
			budget.E !== undefined &&
			budget.budget_band !== undefined
		) {
			const alerts = budget.budget_alerts?.join(",") || "none";
			console.log(
				`Budget:  W+R=${budget.W + budget.R}  E=${budget.E}  band=${budget.budget_band}  alerts=${alerts}  (${modeLabel}${budget.stale_plan ? ", stale plan" : ""})`,
			);
		} else {
			console.log(`Budget:  status=${budget.status}  (${modeLabel})`);
		}
	}
	if (data.review_governance) {
		const governance = data.review_governance;
		const route = governance.normalized_route ?? "pending";
		const gate = governance.active_gate
			? ` gate=${governance.active_gate.gate_id}`
			: "";
		console.log(
			`Governance: route=${route}  B=${governance.governing_baseline}  decisions=${governance.decision_count}${gate}`,
		);
		if (governance.diagnostics.length > 0)
			console.log(
				`Governance diagnostics: ${governance.diagnostics.join("; ")}`,
			);
	}
	if (data.implementation_governance?.executionObligations) {
		const governance = data.implementation_governance;
		const ready = governance.phases
			.filter((phase) => phase.ready)
			.map((phase) => phase.phase);
		console.log(
			`Implementation governance: domain=${governance.domain} phase=${governance.phase ?? "none"} obligations=yes checklist_sufficient=no ready=${ready.join(",") || "none"}${governance.planDrifted ? " plan_drift=yes" : ""}`,
		);
		if (governance.binding) {
			console.log(
				`Implementation binding: id=${governance.binding.id} source_run=${governance.binding.sourceRunId} source_snapshot=${governance.binding.sourceSnapshotId} mode=${governance.binding.mode}`,
			);
		}
		if (governance.revision?.ok) {
			const revision = governance.revision;
			const history = revision.history
				.map((entry) => `${entry.kind}:${entry.id}`)
				.join(" -> ");
			const pending = revision.pendingFindings
				.map((finding) => finding.findingId)
				.join(",");
			const resolved = revision.resolvedFindings
				.map((finding) => finding.findingId)
				.join(",");
			const credits =
				revision.creditDifferences
					.map((edit) => `${edit.creditClaimId}=${edit.effect}`)
					.join(",") || "none";
			console.log(
				`Implementation provenance: original_binding=${revision.original.bindingId} original_source=${revision.original.sourceRunId} original_commit=${revision.original.approvedPlanCommit} original_hash=${revision.original.approvedPlanHash} effective_revision=${revision.effective.revisionId} effective_kind=${revision.effective.kind} effective_hash=${revision.effective.approvedPlanHash} completion_authorized=no`,
			);
			console.log(`Implementation history: ${history}`);
			console.log(
				`Implementation affected phases: ${revision.affectedPhases.join(",") || "none"}`,
			);
			console.log(
				`Implementation retained evidence: ${revision.retainedEvidence.length}`,
			);
			console.log(
				`Implementation findings: pending=${pending || "none"} resolved=${resolved || "none"}`,
			);
			console.log(
				`Implementation credit differences: ${credits} unchanged=${revision.unchangedClaimIds.join(",") || "none"} baseline_unchanged=yes`,
			);
		} else if (governance.revision) {
			console.log(
				`Implementation provenance: original_binding=${governance.revision.original.bindingId} lineage=invalid completion_authorized=no diagnostic=${governance.revision.diagnostic.message}`,
			);
		}
		if (governance.reviewedRange) {
			const range = governance.reviewedRange;
			console.log(
				`Implementation range: ${range.baseCommit.slice(0, 12)}..${range.reviewedCommit.slice(0, 12)} phase=${range.phase}`,
			);
		}
		if (governance.activeGate) {
			console.log(
				`Implementation gate: ${governance.activeGate.gateId} phase=${governance.activeGate.phase}`,
			);
		}
		if (governance.qualityAttempt) {
			const attempt = governance.qualityAttempt;
			console.log(
				`Implementation quality: outcome=${attempt.outcome} invalidated=${attempt.shortcutInvalidated ? "yes" : "no"} passed=${attempt.qualityPassed ? "yes" : "no"}`,
			);
		}
		if (governance.credit) {
			const credit = governance.credit;
			console.log(
				`Implementation credit: gross_effort=${credit.grossEffort} baseline=${credit.inheritedBaseline} standard=${credit.standardCeiling} effective=${credit.effectiveCeiling} absolute=${credit.absoluteCeiling} provisional=${credit.provisionalCredit} realized=${credit.realizedCredit} positive_burden=${credit.positiveBurden}`,
			);
		}
		if (governance.claims.length > 0) {
			const claims = governance.claims
				.map((claim) => {
					const physical =
						claim.status === "waived" || claim.status === "not_realized"
							? " not_physically_realized"
							: "";
					const measured =
						claim.measuredArchitectureDelta === null
							? "none"
							: String(claim.measuredArchitectureDelta);
					return `${claim.creditClaimId}=${claim.status} measured=${measured} credit=${claim.realizedCredit}${physical}`;
				})
				.join("; ");
			console.log(`Implementation claims: ${claims}`);
		}
		for (const restriction of governance.restrictions ?? []) {
			console.log(
				`Implementation restriction: ${restriction.restriction} (phase ${restriction.phase}, findings ${restriction.findingIds.join(",")}, decision ${restriction.decisionId})`,
			);
		}
	}

	if (steps.length === 0) {
		console.log();
		console.log("Steps: (none)");
		return;
	}

	// Determine which optional columns have data
	const hasId = steps.some((s) => s.id != null);
	const hasPhase = steps.some((s) => s.phase != null);
	const hasIteration = steps.some((s) => s.iteration != null);
	const hasDuration = steps.some((s) => s.duration_ms != null);
	const hasCost = steps.some((s) => s.cost_usd != null);

	// Build column definitions: [header, width, getter]
	type Col = {
		header: string;
		width: number;
		get: (s: (typeof steps)[0]) => string;
	};
	const cols: Col[] = [];
	if (hasId) {
		cols.push({
			header: "#",
			width: 1,
			get: (s) => (s.id != null ? String(s.id) : ""),
		});
	}
	cols.push({ header: "Step", width: 4, get: (s) => s.step_name });
	if (hasPhase)
		cols.push({ header: "Phase", width: 5, get: (s) => s.phase ?? "" });
	if (hasIteration)
		cols.push({
			header: "Iter",
			width: 4,
			get: (s) => (s.iteration != null ? String(s.iteration) : ""),
		});
	if (hasDuration)
		cols.push({
			header: "Duration",
			width: 8,
			get: (s) => (s.duration_ms != null ? formatDuration(s.duration_ms) : ""),
		});
	if (hasCost)
		cols.push({
			header: "Cost",
			width: 4,
			get: (s) => (s.cost_usd != null ? formatCost(s.cost_usd) : ""),
		});
	cols.push({ header: "Created", width: 7, get: (s) => s.created_at });

	// Calculate actual widths from data
	for (const col of cols) {
		col.width = Math.max(col.width, col.header.length);
		for (const s of steps) {
			col.width = Math.max(col.width, col.get(s).length);
		}
	}

	// Print table
	console.log();
	console.log("Steps:");
	const headerLine = cols.map((c) => c.header.padEnd(c.width)).join("  ");
	console.log(`  ${headerLine}`);
	for (const step of steps) {
		const row = cols.map((c) => c.get(step).padEnd(c.width)).join("  ");
		console.log(`  ${row}`);
	}

	// Summary line
	const parts: string[] = [`${summary.total_steps} steps`];
	if (summary.phases_completed.length > 0) {
		parts.push(`Phases completed: ${summary.phases_completed.length}`);
	}
	if (summary.total_cost_usd > 0) {
		parts.push(`Cost: ${formatCost(summary.total_cost_usd)}`);
	}
	if (summary.total_duration_ms > 0) {
		parts.push(`Duration: ${formatDuration(summary.total_duration_ms)}`);
	}

	console.log();
	console.log(`Summary: ${parts.join(" | ")}`);
}

/**
 * Text formatter for `run record`. Omits `step_budget` / `warnings` so they
 * stay off stdout (warnings go to stderr in text mode; JSON keeps them).
 */
function formatRecordText(
	data: RecordStepResult & {
		step_budget?: StepBudget;
		warnings?: string[];
	},
): void {
	const { step_budget: _budget, warnings: _warnings, ...rest } = data;
	formatGenericText(rest);
}

/**
 * Human-readable text formatter for `run list` output.
 *
 * Column-aligned table with Focus, ID, Plan, Status, Steps, Created.
 * Truncates long plan paths with `...`.
 */
function formatListText(data: { runs: ListRunRow[] }): void {
	const { runs } = data;

	if (runs.length === 0) {
		console.log("(no runs)");
		return;
	}

	const MAX_PLAN_WIDTH = 50;

	function truncatePlan(path: string): string {
		if (path.length <= MAX_PLAN_WIDTH) return path;
		return `...${path.slice(-(MAX_PLAN_WIDTH - 3))}`;
	}

	// Format rows first to compute widths
	const rows = runs.map((r) => ({
		focus:
			r.ambient && r.ambient_source ? LIST_FOCUS_LABEL[r.ambient_source] : "",
		id: r.id,
		plan: truncatePlan(r.plan_path),
		status: r.status,
		steps: String(r.step_count),
		created: r.created_at.split("T")[0] ?? r.created_at,
	}));

	type ColDef = { header: string; key: keyof (typeof rows)[0]; width: number };
	const cols: ColDef[] = [
		{ header: "Focus", key: "focus", width: 5 },
		{ header: "ID", key: "id", width: 2 },
		{ header: "Plan", key: "plan", width: 4 },
		{ header: "Status", key: "status", width: 6 },
		{ header: "Steps", key: "steps", width: 5 },
		{ header: "Created", key: "created", width: 7 },
	];

	for (const col of cols) {
		for (const row of rows) {
			col.width = Math.max(col.width, row[col.key].length);
		}
	}

	const headerLine = cols.map((c) => c.header.padEnd(c.width)).join("  ");
	console.log(headerLine);
	for (const row of rows) {
		const line = cols.map((c) => row[c.key].padEnd(c.width)).join("  ");
		console.log(line);
	}
}

/**
 * Additive PLAN_LOCKED detail: keep pid / started_at, add nested holder,
 * stale: false, and a remediation naming `5x unlock <plan> --force`.
 */
export function planLockedDetail(
	planPath: string,
	lock: LockInfo,
): Record<string, unknown> {
	return {
		pid: lock.pid,
		started_at: lock.startedAt,
		holder: { pid: lock.pid, startedAt: lock.startedAt },
		stale: false,
		remediation: `If this process is hung, run \`5x unlock ${planPath} --force\`.`,
	};
}

// ---------------------------------------------------------------------------
// Focus pointer
// ---------------------------------------------------------------------------

function exportHint(runId: string): string {
	return `export FIVEX_RUN=${runId}`;
}

/** Write the local focus pointer. Fail the command on I/O errors. */
function writeFocusPointer(
	projectRoot: string,
	stateDir: string,
	runId: string,
): void {
	const path = currentRunPath(projectRoot, stateDir);
	try {
		writePointer(path, runId);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		outputError(
			"RUN_POINTER_WRITE_FAILED",
			`Failed to write focus pointer: ${msg}`,
			{
				path,
				run_id: runId,
			},
		);
	}
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export async function runV1Init(params: RunInitParams): Promise<void> {
	// Phase 3b: resolve control-plane root for DB location.
	// `run init` from a linked worktree creates the run in the root DB.
	const controlPlane = resolveControlPlaneRoot();
	const projectRoot = controlPlane.controlPlaneRoot;

	// Bare filenames use the invoking subproject's plans directory. Infrastructure
	// remains root-owned; final execution config is anchored to the selected plan.
	const initialResult = await resolveLayeredConfig(projectRoot, resolve("."));
	const planPath = canonicalizePlanPath(
		resolvePlanArg(params.plan, initialResult.config.paths.plans),
	);

	// Phase 3b: plan-path validation — plan must be under controlPlaneRoot
	// (or projectRoot in none mode). This ensures stored plan_path values
	// are re-rootable into mapped worktrees.
	if (!isPathUnder(planPath, projectRoot)) {
		outputError(
			"PLAN_OUTSIDE_CONTROL_PLANE",
			`Plan path \`${planPath}\` is outside the repository root \`${projectRoot}\`. Move the plan under the repository root.`,
			{
				plan_path: planPath,
				control_plane_root: projectRoot,
			},
		);
	}

	const result = await resolveLayeredConfig(projectRoot, dirname(planPath));
	const config = result.config;
	const configPath = result.nearestConfigPath ?? result.rootConfigPath;

	const configuredPlansDir = resolveConfiguredPath(
		projectRoot,
		config.paths.plans,
	);
	if (!isPathUnder(planPath, configuredPlansDir)) {
		const configHint = configPath
			? ` Update \`${configPath}\` if this project should use a different plans directory.`
			: " Configure `[paths].plans` in `5x.toml` if this project should use a different plans directory.";
		outputError(
			"INVALID_ARGS",
			`Plan path \`${planPath}\` must be inside configured paths.plans directory \`${configuredPlansDir}\`.${configHint}`,
			{
				plan_path: planPath,
				configured_plans_dir: configuredPlansDir,
				config_path: configPath,
			},
		);
	}

	// Bootstrap uses the fully loaded root config, including JS/MJS configs.
	// All state (DB, locks, pointer, records) shares this same resolution.
	if (controlPlane.mode === "none") {
		controlPlane.stateDir = normalizeDbPath(config.db.path);
	}
	const stateDir = controlPlane.stateDir;
	// Also inspect the selected plan's subproject when init is invoked from root.
	assertNoLegacySubprojectState(
		dirname(planPath),
		projectRoot,
		projectRoot,
		stateDir,
	);
	const lockOpts: LockDirOpts = { stateDir };
	const db = getDb(projectRoot, controlPlaneDbPath(projectRoot, stateDir));
	runMigrations(db);

	const requestedWorktreePath =
		params.worktreePath && params.worktreePath.trim().length > 0
			? params.worktreePath
			: undefined;
	if (requestedWorktreePath && !params.worktree) {
		outputError("INVALID_ARGS", "--worktree-path requires --worktree", {
			worktree_path: requestedWorktreePath,
		});
	}

	// 1. Lock-first invariant: acquire plan lock before checking for active run
	// Phase 3c: pass stateDir to anchor locks under controlPlaneRoot/stateDir
	const lockResult = acquireLock(projectRoot, planPath, lockOpts);
	if (!lockResult.acquired) {
		const existing = lockResult.existingLock;
		if (!existing) {
			outputError("PLAN_LOCKED", "Plan is locked");
		}
		outputError(
			"PLAN_LOCKED",
			`Plan is locked by PID ${existing.pid}`,
			planLockedDetail(planPath, existing),
		);
	}

	let lockCleanupRegistered = false;

	try {
		let worktreeResult: WorktreeInitResult | undefined;
		if (params.worktree) {
			worktreeResult = await ensureRunWorktree(
				db,
				projectRoot,
				planPath,
				requestedWorktreePath,
				config.worktree?.postCreate,
				stateDir,
				config.worktree?.root,
			);
		}

		// 2. Check git safety (skip when --worktree: worktrees are isolated)
		if (!params.allowDirty && !params.worktree) {
			try {
				const recordsRoot = resolveRecordsRoot({
					recordsConfigAbs: config.paths.records,
					controlPlaneRoot: projectRoot,
					effectiveWorkdir: projectRoot,
				});
				const safety = await checkGitSafety(projectRoot, {
					exemptRoots: [recordsRoot.recordsAbsPath],
				});
				if (!safety.safe) {
					outputError(
						"DIRTY_WORKTREE",
						"Worktree has uncommitted changes. Use --allow-dirty to override.",
						{
							untracked_files: safety.untrackedFiles,
							branch: safety.branch,
						},
					);
				}
			} catch (err) {
				// Re-throw CliError (from outputError above), only catch git failures
				if (err instanceof CliError) throw err;
				// Not a git repo or git not available — skip safety check
			}
		}

		// 2b. Harness freshness fire point (201-harness-freshness §2.4). Tier 1
		// only, once per `run init`, before any work is delegated. Anchored to the
		// plan's directory because that is the context config was resolved from
		// above — using cwd would compare against the wrong context in a monorepo
		// and report a spurious `context-mismatch`.
		//
		// `emitFreshnessWarnings` swallows its own failures: a broken freshness
		// check must never block run creation.
		const staleHarnesses = await emitFreshnessWarnings({
			startDir: dirname(planPath),
		});
		const freshnessFields = harnessFreshnessFields(staleHarnesses);

		// 3. Idempotent: return existing active run if one exists
		const existing = getActiveRunV1(db, planPath);
		if (existing) {
			await writeRunRecordOnInit({
				db,
				config,
				controlPlane,
				projectRoot,
				run: existing,
				resume: true,
			});
			writeFocusPointer(projectRoot, stateDir, existing.id);
			registerLockCleanup(projectRoot, planPath, lockOpts);
			lockCleanupRegistered = true;
			outputSuccess({
				run_id: existing.id,
				plan_path: existing.plan_path,
				status: existing.status,
				created_at: existing.created_at,
				resumed: true,
				export_hint: exportHint(existing.id),
				...(worktreeResult ? { worktree: worktreeResult } : {}),
				// Phase 4: top-level worktree context for downstream pipe consumers
				...deriveWorktreeContextFields(worktreeResult, planPath, projectRoot),
				...freshnessFields,
			});
			return;
		}

		// 4. Create new run
		const runId = generateRunId();
		createRunV1(db, {
			id: runId,
			planPath,
			configJson: JSON.stringify({
				maxStepsPerRun: getMaxStepsPerRun(
					config as unknown as Record<string, unknown>,
				),
			}),
		});

		writeFocusPointer(projectRoot, stateDir, runId);
		registerLockCleanup(projectRoot, planPath, lockOpts);
		lockCleanupRegistered = true;

		const run = getRunV1(db, runId);
		if (run) {
			await writeRunRecordOnInit({
				db,
				config,
				controlPlane,
				projectRoot,
				run,
				resume: false,
			});
		}
		outputSuccess({
			run_id: runId,
			plan_path: run?.plan_path ?? planPath,
			status: "active",
			created_at: run?.created_at ?? new Date().toISOString(),
			resumed: false,
			export_hint: exportHint(runId),
			...(worktreeResult ? { worktree: worktreeResult } : {}),
			// Phase 4: top-level worktree context for downstream pipe consumers
			...deriveWorktreeContextFields(worktreeResult, planPath, projectRoot),
			...freshnessFields,
		});
	} catch (err) {
		if (!lockCleanupRegistered) {
			releaseLock(projectRoot, planPath, lockOpts);
		}
		throw err;
	}
}

function stringifyResultJson(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return "null";
	}
}

function formatGitRecordStep(line: RecordLine) {
	const payload = (line.payload ?? {}) as Partial<StepRecordPayload>;
	return {
		step_name: typeof payload.step_name === "string" ? payload.step_name : "",
		phase: payload.phase ?? null,
		iteration: payload.iteration ?? null,
		result_json: stringifyResultJson(payload.result_json),
		model: payload.model ?? null,
		tokens_in: payload.tokens_in ?? null,
		tokens_out: payload.tokens_out ?? null,
		cost_usd: payload.cost_usd ?? null,
		duration_ms: payload.duration_ms ?? null,
		created_at: line.createdAt,
	};
}

function summaryFromGitSteps(
	steps: ReturnType<typeof formatGitRecordStep>[],
): ReturnType<typeof computeRunSummary> {
	const phases = [
		...new Set(
			steps
				.filter((s) => s.step_name === "phase:complete" && s.phase)
				.map((s) => s.phase as string),
		),
	];
	return {
		total_steps: steps.length,
		phases_completed: phases,
		total_tokens_in: steps.reduce((n, s) => n + (s.tokens_in ?? 0), 0),
		total_tokens_out: steps.reduce((n, s) => n + (s.tokens_out ?? 0), 0),
		total_cost_usd: steps.reduce((n, s) => n + (s.cost_usd ?? 0), 0),
		total_duration_ms: steps.reduce((n, s) => n + (s.duration_ms ?? 0), 0),
	};
}

export async function loadGitRecordForPlan(opts: {
	workdir: string;
	planPath: string;
	commit: string | null;
	recordsRelPath: string;
	slug: string;
	worktreePath?: string | null;
}): Promise<{
	summary: ReturnType<typeof parseRunJson>;
	steps: ReturnType<typeof formatGitRecordStep>[];
	stepLines: RecordLine[];
	budgetLines: RecordLine[];
	decisionLines: RecordLine[];
	budgetDecodeError?: string;
} | null> {
	const prefix = `${opts.recordsRelPath.replace(/\\/g, "/").replace(/\/$/, "")}/${opts.slug}`;
	let runJsonRels: string[] = [];
	if (opts.commit) {
		runJsonRels = (
			await gitLsTreePaths(opts.workdir, opts.commit, prefix)
		).filter((p) => p.endsWith("/run.json"));
	}

	type Loaded = {
		summary: ReturnType<typeof parseRunJson>;
		stepsText: string | null;
		budgetText: string | null;
		decisionsText: string | null;
	};
	const loaded: Loaded[] = [];

	for (const rel of runJsonRels) {
		if (!opts.commit) continue;
		const text = await gitShowFile(opts.workdir, opts.commit, rel);
		if (text == null) continue;
		try {
			const summary = parseRunJson(text);
			const stepsRel = rel.replace(/run\.json$/, "steps.jsonl");
			const stepsText = await gitShowFile(opts.workdir, opts.commit, stepsRel);
			const budgetRel = rel.replace(/run\.json$/, "budget.jsonl");
			const budgetText = await gitShowFile(
				opts.workdir,
				opts.commit,
				budgetRel,
			);
			const decisionsRel = rel.replace(/run\.json$/, "decisions.jsonl");
			const decisionsText = await gitShowFile(
				opts.workdir,
				opts.commit,
				decisionsRel,
			);
			loaded.push({ summary, stepsText, budgetText, decisionsText });
		} catch {}
	}

	if (loaded.length === 0) {
		const roots = [
			opts.worktreePath ? join(opts.worktreePath, ...prefix.split("/")) : null,
			join(opts.workdir, ...prefix.split("/")),
		].filter((p): p is string => Boolean(p));
		for (const root of roots) {
			if (!existsSync(root)) continue;
			try {
				for (const ent of readdirSync(root, { withFileTypes: true })) {
					if (!ent.isDirectory()) continue;
					const runJsonPath = join(root, ent.name, "run.json");
					if (!existsSync(runJsonPath)) continue;
					try {
						const summary = parseRunJson(readFileSync(runJsonPath, "utf-8"));
						const stepsPath = join(root, ent.name, "steps.jsonl");
						const stepsText = existsSync(stepsPath)
							? readFileSync(stepsPath, "utf-8")
							: null;
						const budgetPath = join(root, ent.name, "budget.jsonl");
						const budgetText = existsSync(budgetPath)
							? readFileSync(budgetPath, "utf-8")
							: null;
						const decisionsPath = join(root, ent.name, "decisions.jsonl");
						const decisionsText = existsSync(decisionsPath)
							? readFileSync(decisionsPath, "utf-8")
							: null;
						loaded.push({ summary, stepsText, budgetText, decisionsText });
					} catch {}
				}
			} catch {}
		}
	}

	if (loaded.length === 0) return null;
	loaded.sort((a, b) => {
		const aActive = a.summary.status === "active" ? 1 : 0;
		const bActive = b.summary.status === "active" ? 1 : 0;
		if (aActive !== bActive) return bActive - aActive;
		return b.summary.created_at.localeCompare(a.summary.created_at);
	});
	const win = loaded[0];
	if (!win) return null;
	let steps: ReturnType<typeof formatGitRecordStep>[] = [];
	let stepLines: RecordLine[] = [];
	if (win.stepsText) {
		try {
			stepLines = decodeJsonlFile(win.stepsText, win.summary.id).filter(
				(line) => line.stream === "steps",
			);
			steps = stepLines.map(formatGitRecordStep);
		} catch {
			steps = [];
			stepLines = [];
		}
	}
	let budgetLines: RecordLine[] = [];
	let budgetDecodeError: string | undefined;
	if (win.budgetText) {
		try {
			budgetLines = decodeJsonlFile(win.budgetText, win.summary.id).filter(
				(line) => line.stream === "budget",
			);
		} catch (error) {
			budgetLines = [];
			budgetDecodeError =
				error instanceof Error ? error.message : String(error);
		}
	}
	let decisionLines: RecordLine[] = [];
	if (win.decisionsText) {
		try {
			decisionLines = decodeJsonlFile(win.decisionsText, win.summary.id).filter(
				(line) => line.stream === "decisions",
			);
		} catch {
			decisionLines = [];
		}
	}
	return {
		summary: {
			...win.summary,
			plan_path: localRecordPlanPath(
				win.summary.plan_path,
				opts.workdir,
				opts.planPath,
			),
		},
		steps,
		stepLines,
		budgetLines,
		decisionLines,
		...(budgetDecodeError ? { budgetDecodeError } : {}),
	};
}

function posixJoinRecords(...parts: string[]): string {
	return parts
		.map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
		.filter(Boolean)
		.join("/");
}

function loadDiskRunSummary(opts: {
	workdir: string;
	recordsRelPath: string;
	planPath: string;
	runId: string;
	worktreePath?: string | null;
}): ReturnType<typeof parseRunJson> | null {
	const slug = planSlugFromPath(opts.planPath);
	const prefix = posixJoinRecords(opts.recordsRelPath, slug, opts.runId);
	const roots = [
		opts.worktreePath ? join(opts.worktreePath, ...prefix.split("/")) : null,
		join(opts.workdir, ...prefix.split("/")),
	].filter((p): p is string => Boolean(p));
	for (const root of roots) {
		const runJsonPath = join(root, "run.json");
		if (!existsSync(runJsonPath)) continue;
		try {
			return parseRunJson(readFileSync(runJsonPath, "utf-8"));
		} catch {
			/* try next root */
		}
	}
	return null;
}

export async function runV1State(params: RunStateParams): Promise<void> {
	const dbContext =
		params.dbContext ??
		(await resolveDbContext({
			startDir: params.startDir,
		}));
	const { config, db, controlPlane, projectRoot } = dbContext;

	// `--plan` is an explicit selector: skip ambient identity (including FIVEX_RUN).
	// `--run` wins when both are present (checked first today).
	let run: RunRowV1 | null = null;
	let progressFields: Record<string, unknown> = {};
	if (params.plan && !params.run) {
		const planPath = canonicalizePlanPath(
			resolvePlanArg(params.plan, config.paths.plans),
		);
		run = getActiveRunV1(db, planPath);
		if (params.fetch) {
			await fetchFiveXWithWarnings(projectRoot);
		}
		const recordsRelPath = resolveRecordsRoot({
			recordsConfigAbs: config.paths.records,
			controlPlaneRoot: projectRoot,
			effectiveWorkdir: projectRoot,
		}).recordsRelPath;
		const rel =
			relativePathUnder(planPath, projectRoot)?.replace(/\\/g, "/") ??
			params.plan.replace(/\\/g, "/");
		const mapped = planPath ? getPlan(db, planPath) : null;
		const resolved = await (params.progressResolver ?? resolvePlanProgress)({
			workdir: projectRoot,
			planPath,
			planSlug: planSlugFromPath(rel),
			recordsRelPath,
			worktreePath: mapped?.worktree_path ?? null,
			plansBranch: config.plans.branch ?? null,
			allRefs: params.allRefs,
		});
		progressFields = envelopeFromProgress(resolved);

		if (!run) {
			const gitRecord = await loadGitRecordForPlan({
				workdir: projectRoot,
				planPath,
				commit: resolved.commit,
				recordsRelPath,
				slug: planSlugFromPath(rel),
				worktreePath: mapped?.worktree_path ?? null,
			}).catch((err: unknown) => {
				if (err instanceof RecordStoreError) outputError(err.code, err.message);
				throw err;
			});
			if (!gitRecord) {
				outputError("RUN_NOT_FOUND", "Run not found");
			}
			const allSteps = gitRecord.steps;
			let steps = allSteps;
			if (params.tail !== undefined) {
				steps = steps.slice(-params.tail);
			}
			const summary = summaryFromGitSteps(steps);
			const maxSteps = getMaxStepsPerRun(
				config as unknown as Record<string, unknown>,
			);
			const budget = computeStepBudget(summary.total_steps, maxSteps);
			let reviewBudget: ReviewBudgetState | undefined;
			let reviewGovernance: ReviewGovernanceState | undefined;
			let implementationGovernance: ImplementationGovernanceState | undefined;
			// No live run context exists here; anchor current policy to the known
			// plan, while durable baselines below continue to pin their own policy.
			const { config: planConfig } = await resolveLayeredConfig(
				projectRoot,
				dirname(planPath),
			);
			if (
				planConfig.reviewBudget.mode !== "off" ||
				gitRecord.budgetLines.length > 0
			) {
				const warn =
					params.warn ??
					((message: string) => process.stderr.write(`Warning: ${message}\n`));
				if (gitRecord.budgetDecodeError) {
					warn(
						`Unable to read review budget records for run ${gitRecord.summary.id}; omitting review_budget: ${gitRecord.budgetDecodeError}`,
					);
				} else {
					const records = createMemoryRecordStore();
					records.putRun(gitRecord.summary);
					const archivedLines = [
						...gitRecord.stepLines,
						...gitRecord.decisionLines,
						...gitRecord.budgetLines,
					];
					if (archivedLines.length > 0) {
						records.atomicAppend(
							archivedLines.map((line) => ({
								...line,
							})),
						);
					}
					const priorReviewer = allSteps.some(
						(step) =>
							step.phase === "plan" && step.step_name.startsWith("reviewer:"),
					);
					const archivedBudgetStore = createReviewBudgetStore(
						records,
						undefined,
						warn,
					);
					let archivedBaseline: ReturnType<
						typeof archivedBudgetStore.getBaseline
					> = null;
					try {
						archivedBaseline = archivedBudgetStore.getBaseline(
							gitRecord.summary.id,
						);
					} catch {
						// The budget wrapper below emits the canonical baseline-decode warning.
					}
					let governingState: GoverningReviewState | undefined;
					if (archivedBaseline) {
						governingState = tryDeriveGoverningReviewState(
							records,
							gitRecord.summary.id,
							archivedBaseline.b,
							warn,
						);
						if (governingState)
							reviewGovernance = tryBuildReviewGovernanceState(
								{
									runId: gitRecord.summary.id,
									b0: archivedBaseline.b0,
									recordStore: records,
									reviewBudgetStore: archivedBudgetStore,
									governingState,
								},
								warn,
							);
					}
					const governingBaseline = governingState?.governingBaseline;
					reviewBudget = tryBuildReviewBudgetState(
						{
							runId: gitRecord.summary.id,
							mode: planConfig.reviewBudget.mode,
							store: archivedBudgetStore,
							hasPriorPlanReviewerStep: priorReviewer,
							...(governingBaseline !== undefined ? { governingBaseline } : {}),
							semanticHumanRequiredFor: (snapshot) => {
								return semanticHumanRequiredFromSteps(snapshot, allSteps);
							},
							...(existsSync(planPath)
								? { currentPlanMarkdown: readFileSync(planPath, "utf-8") }
								: {}),
						},
						warn,
					);
					const archivedPlan = existsSync(planPath)
						? readFileSync(planPath, "utf-8")
						: null;
					const hasImplementationHistory = gitRecord.steps.some((step) =>
						isNumericImplementationPhase(step.phase),
					);
					let archivedEvidence = hasImplementationHistory;
					if (!archivedEvidence) {
						try {
							archivedEvidence =
								archivedBudgetStore.getImplementationBinding(
									gitRecord.summary.id,
								) !== null ||
								archivedBudgetStore.getImplementationCompatibility(
									gitRecord.summary.id,
								) !== null;
						} catch {
							archivedEvidence = false;
						}
					}
					if (archivedEvidence) {
						let archivedHead: string | null = null;
						try {
							archivedHead = await getLatestCommit(projectRoot);
						} catch {
							archivedHead = null;
						}
						try {
							const codeEquivalentCommits = archivedHead
								? await equivalentReviewedCommits({
										store: archivedBudgetStore,
										runId: gitRecord.summary.id,
										headCommit: archivedHead,
										workdir: projectRoot,
										intent: "run_complete",
									})
								: [];
							const readiness = evaluateStoredImplementationBoundary({
								store: archivedBudgetStore,
								recordStore: records,
								runId: gitRecord.summary.id,
								intent: "run_complete",
								mode: planConfig.reviewBudget.mode,
								currentPlanBytes: archivedPlan,
								headCommit: archivedHead,
								codeEquivalentCommits,
								hasImplementationHistory,
								hasDeliveryBudget: archivedPlan
									? authoritativeBudgetOk(
											archivedPlan,
											archivedBudgetStore,
											gitRecord.summary.id,
										)
									: false,
							}).readiness;
							if (readiness.executionObligations) {
								implementationGovernance = tryPresentImplementationGovernance(
									{
										readiness,
										store: archivedBudgetStore,
										recordStore: records,
										runId: gitRecord.summary.id,
									},
									warn,
								);
							}
						} catch (error) {
							if (error instanceof CliError) throw error;
							warn(
								`Unable to read implementation boundary for run ${gitRecord.summary.id}; omitting implementation_governance: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
				}
			}
			outputSuccess(
				{
					run: {
						id: gitRecord.summary.id,
						plan_path: gitRecord.summary.plan_path,
						status: gitRecord.summary.status,
						created_at: gitRecord.summary.created_at,
						updated_at:
							gitRecord.summary.sealed_at ?? gitRecord.summary.created_at,
					},
					steps,
					summary,
					steps_used: budget.used,
					max_steps: budget.max,
					steps_remaining: budget.remaining,
					...(reviewBudget ? { review_budget: reviewBudget } : {}),
					...(reviewGovernance ? { review_governance: reviewGovernance } : {}),
					...(implementationGovernance
						? { implementation_governance: implementationGovernance }
						: {}),
					...progressFields,
					...envelopeAttribution(gitRecord.summary),
				},
				formatStateText,
			);
			return;
		}
	} else {
		if (!controlPlane) {
			outputError(
				"NO_CONTROL_PLANE",
				`No 5x control-plane DB found. Initialize with "5x init" first.`,
			);
		}
		const runId = requireAmbientRunId({
			explicitRun: params.run,
			startDir: params.startDir,
			env: params.env,
			db,
			controlPlane,
		});
		validateRunId(runId);
		params.run = runId;
		run = getRunV1(db, runId);
	}

	if (!run) {
		outputError("RUN_NOT_FOUND", "Run not found");
	}

	// Phase 3 fix: validate run-scoped context via shared resolver to honor
	// the fail-closed worktree contract. If the mapped worktree is missing,
	// fail with WORKTREE_MISSING instead of silently returning data from
	// the wrong checkout context.
	const controlPlaneRoot = controlPlane?.controlPlaneRoot;
	if (controlPlaneRoot) {
		const ctxResult = resolveRunExecutionContext(db, run.id, {
			controlPlaneRoot,
		});
		if (!ctxResult.ok) {
			outputError(ctxResult.error.code, ctxResult.error.message, {
				detail: ctxResult.error.detail,
			});
		}
	}

	// Build step query options
	const stepOpts: { sinceStepId?: number; tail?: number } = {};
	if (params.sinceStep !== undefined) {
		stepOpts.sinceStepId = params.sinceStep;
	} else if (params.tail !== undefined) {
		stepOpts.tail = params.tail;
	}

	const steps = getSteps(db, run.id, stepOpts);
	const summary = computeRunSummary(db, run.id);
	const maxSteps = getMaxStepsPerRun(
		config as unknown as Record<string, unknown>,
	);
	const budget = computeStepBudget(summary.total_steps, maxSteps);

	// Phase 3b: report worktree path when run has a mapped worktree
	const plan = run.plan_path ? getPlan(db, run.plan_path) : null;
	const worktreePath = plan?.worktree_path || null;
	const recordsRelPath = resolveRecordsRoot({
		recordsConfigAbs: config.paths.records,
		controlPlaneRoot: projectRoot,
		effectiveWorkdir: worktreePath ?? projectRoot,
	}).recordsRelPath;
	const diskSummary = loadDiskRunSummary({
		workdir: projectRoot,
		recordsRelPath,
		planPath: run.plan_path,
		runId: run.id,
		worktreePath,
	});
	let reviewBudget: ReviewBudgetState | undefined;
	let reviewGovernance: ReviewGovernanceState | undefined;
	let implementationGovernance: ImplementationGovernanceState | undefined;
	{
		const warn =
			params.warn ??
			((message: string) => process.stderr.write(`Warning: ${message}\n`));
		const recordContext = await createReviewBudgetContext(
			{ runId: run.id, startDir: params.startDir, dbContext },
			warn,
		);
		const reviewStore = recordContext.store;
		const configuredMode = recordContext.config.reviewBudget.mode;
		const hasRecordRun = recordContext.recordStore.getRun(run.id) !== null;
		let governingBaseline: number | undefined;
		if (hasRecordRun) {
			let baseline: ReturnType<typeof reviewStore.getBaseline> = null;
			try {
				baseline = reviewStore.getBaseline(run.id);
			} catch {
				// The budget wrapper below emits the canonical baseline-decode warning.
			}
			if (baseline) {
				const governingState = tryDeriveGoverningReviewState(
					recordContext.recordStore,
					run.id,
					baseline.b,
					warn,
				);
				governingBaseline = governingState?.governingBaseline;
				if (governingState)
					reviewGovernance = tryBuildReviewGovernanceState(
						{
							runId: run.id,
							b0: baseline.b,
							recordStore: recordContext.recordStore,
							reviewBudgetStore: reviewStore,
							governingState,
						},
						warn,
					);
			}
		}
		const isPlanReviewer = (stepName: unknown, phase: unknown) =>
			phase === "plan" &&
			typeof stepName === "string" &&
			stepName.startsWith("reviewer:");
		const priorInDb = getSteps(db, run.id).some((step) =>
			isPlanReviewer(step.step_name, step.phase),
		);
		const priorInRecords =
			hasRecordRun &&
			recordContext.recordStore.listLines(run.id, "steps").some((line) => {
				const payload = line.payload as Partial<StepRecordPayload>;
				return isPlanReviewer(payload.step_name, payload.phase);
			});
		let currentPlanMarkdown: string | undefined;
		if (existsSync(recordContext.executionContext.effectivePlanPath)) {
			currentPlanMarkdown = readFileSync(
				recordContext.executionContext.effectivePlanPath,
				"utf-8",
			);
		}
		reviewBudget = hasRecordRun
			? tryBuildReviewBudgetState(
					{
						runId: run.id,
						mode: configuredMode,
						store: reviewStore,
						governingBaseline,
						hasPriorPlanReviewerStep: priorInDb || priorInRecords,
						currentPlanMarkdown,
						semanticHumanRequiredFor: (snapshot) => {
							if (!snapshot.stepName || snapshot.iteration === null)
								return false;
							const key = stepIdempotencyKey({
								runId: run.id,
								stepName: snapshot.stepName,
								phase: snapshot.phase,
								iteration: snapshot.iteration,
							});
							const line = recordContext.recordStore.getLine(
								run.id,
								"steps",
								key,
							);
							if (line) {
								return resultHasHumanRequired(
									(line.payload as Partial<StepRecordPayload>).result_json,
								);
							}
							return semanticHumanRequiredFromSteps(
								snapshot,
								getSteps(db, run.id),
							);
						},
					},
					warn,
				)
			: configuredMode === "off"
				? undefined
				: {
						status: priorInDb ? "v1_compat" : "uninitialized",
						mode: configuredMode,
						enforcement_implemented: false,
					};
		if (hasRecordRun) {
			const hasImplementationHistory = implementationHistoryPresent(
				db,
				recordContext.recordStore,
				run.id,
			);
			let implementationEvidence = hasImplementationHistory;
			if (!implementationEvidence) {
				try {
					implementationEvidence =
						reviewStore.getImplementationBinding(run.id) !== null ||
						reviewStore.getImplementationCompatibility(run.id) !== null;
				} catch {
					// The plan budget reader already reports an unreadable budget stream.
				}
			}
			if (implementationEvidence) {
				let headCommit: string | null = null;
				try {
					headCommit = await getLatestCommit(
						recordContext.executionContext.effectiveWorkingDirectory,
					);
				} catch {
					headCommit = null;
				}
				try {
					const codeEquivalentCommits = headCommit
						? await equivalentReviewedCommits({
								store: reviewStore,
								runId: run.id,
								headCommit,
								workdir:
									recordContext.executionContext.effectiveWorkingDirectory,
								intent: "run_complete",
							})
						: [];
					const readiness = evaluateStoredImplementationBoundary({
						store: reviewStore,
						recordStore: recordContext.recordStore,
						runId: run.id,
						intent: "run_complete",
						mode: configuredMode,
						currentPlanBytes: currentPlanMarkdown ?? null,
						headCommit,
						codeEquivalentCommits,
						hasImplementationHistory,
						hasDeliveryBudget: currentPlanMarkdown
							? authoritativeBudgetOk(currentPlanMarkdown, reviewStore, run.id)
							: false,
					}).readiness;
					if (readiness.executionObligations) {
						implementationGovernance = tryPresentImplementationGovernance(
							{
								readiness,
								store: reviewStore,
								recordStore: recordContext.recordStore,
								runId: run.id,
							},
							warn,
						);
					}
				} catch (error) {
					if (error instanceof CliError) throw error;
					warn(
						`Unable to read implementation boundary for run ${run.id}; omitting implementation_governance: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
	}

	outputSuccess(
		{
			run: {
				id: run.id,
				plan_path: run.plan_path,
				status: run.status,
				created_at: run.created_at,
				updated_at: run.updated_at,
				...(worktreePath ? { worktree_path: worktreePath } : {}),
			},
			steps: steps.map(formatStep),
			summary,
			steps_used: budget.used,
			max_steps: budget.max,
			steps_remaining: budget.remaining,
			...(reviewBudget ? { review_budget: reviewBudget } : {}),
			...(reviewGovernance ? { review_governance: reviewGovernance } : {}),
			...(implementationGovernance
				? { implementation_governance: implementationGovernance }
				: {}),
			...progressFields,
			...(diskSummary ? envelopeAttribution(diskSummary) : {}),
		},
		formatStateText,
	);
}

/**
 * Admit or detect a duplicate step before any JSONL/SQLite write.
 * Slice 06's mixed `[step, budget]` wrapper calls this then `atomicAppend`.
 */
export async function prepareRecordStepAppend(
	params: RunRecordParams & { run: string; stepName: string; result: string },
	ctx: {
		db: Database;
		config: FiveXConfig;
		controlPlane?: ControlPlaneResult;
		recordStore: RecordStore;
	},
): Promise<PrepareRecordStepOutcome> {
	const { db, config, controlPlane, recordStore } = ctx;

	const run = getRunV1(db, params.run);
	if (!run) {
		throw new RecordError("RUN_NOT_FOUND", `Run ${params.run} not found`);
	}
	if (run.status !== "active") {
		throw new RecordError(
			"RUN_NOT_ACTIVE",
			`Run ${params.run} is ${run.status}, not active`,
		);
	}

	let effectiveWorkdir: string | undefined;
	const controlPlaneRoot = controlPlane?.controlPlaneRoot;
	if (controlPlaneRoot) {
		const ctxResult = resolveRunExecutionContext(db, params.run, {
			controlPlaneRoot,
		});
		if (!ctxResult.ok) {
			throw new RecordError(
				ctxResult.error.code,
				ctxResult.error.message,
				ctxResult.error.detail,
			);
		}
		effectiveWorkdir = ctxResult.context.effectiveWorkingDirectory;
	}

	let headCommit: string | undefined;
	if (effectiveWorkdir) {
		try {
			headCommit = await getLatestCommit(effectiveWorkdir);
		} catch {
			// Not a git repo or git unavailable — leave head_commit null
		}
	}

	const maxSteps = getMaxStepsPerRun(
		config as unknown as Record<string, unknown>,
	);

	const lookupExisting = (): boolean => {
		if (params.iteration === undefined) return false;
		const key = stepIdempotencyKey({
			runId: params.run,
			stepName: params.stepName,
			phase: params.phase ?? null,
			iteration: params.iteration,
		});
		if (storeGetLine(recordStore, params.run, "steps", key)) return true;
		return (
			findExistingStep(db, {
				run_id: params.run,
				step_name: params.stepName,
				phase: params.phase,
				iteration: params.iteration,
			}) !== null
		);
	};

	const summary = computeRunSummary(db, params.run);
	if (summary.total_steps >= maxSteps) {
		if (!lookupExisting()) {
			throw new RecordError(
				"MAX_STEPS_EXCEEDED",
				`Run has reached the maximum of ${maxSteps} steps`,
				{
					current_steps: summary.total_steps,
					max_steps: maxSteps,
					remediation:
						"Raise maxStepsPerRun via `5x config set maxStepsPerRun <n>`, or split the work into a new run.",
				},
			);
		}
	}

	try {
		JSON.parse(params.result);
	} catch {
		throw new RecordError("INVALID_JSON", "--result must be valid JSON", {
			raw: params.result.slice(0, 200),
		});
	}

	let performer: RecordPerformer;
	if (params.performer) {
		if (
			params.performer.kind !== "human" &&
			params.performer.kind !== "agent" &&
			params.performer.kind !== "system"
		) {
			throw new RecordError(
				"INVALID_ARGS",
				`invalid performer.kind: ${String(params.performer.kind)}`,
			);
		}
		performer = copyPerformer(params.performer);
	} else {
		performer = resolveRecordPerformer({ stepName: params.stepName });
	}

	const prepared: PreparedRecordStep = {
		runId: params.run,
		stepName: params.stepName,
		phase: params.phase,
		iteration: params.iteration,
		resultJson: params.result,
		headCommit,
		sessionId: params.sessionId,
		model: params.model,
		tokensIn: params.tokensIn,
		tokensOut: params.tokensOut,
		costUsd: params.costUsd,
		durationMs: params.durationMs,
		logPath: params.logPath,
		effectiveWorkdir,
		maxSteps,
		performer,
	};

	if (params.iteration !== undefined && lookupExisting()) {
		return { outcome: "duplicate", prepared };
	}
	return { outcome: "admit", prepared };
}

function projectStepToSqlite(
	db: Database,
	prepared: PreparedRecordStep,
	payload: StepRecordPayload,
	iteration: number,
): ReturnType<typeof recordStep> {
	return recordStep(db, {
		run_id: prepared.runId,
		step_name: prepared.stepName,
		phase: prepared.phase,
		iteration,
		result_json: prepared.resultJson,
		session_id: prepared.sessionId,
		model: payload.model ?? undefined,
		tokens_in: payload.tokens_in ?? undefined,
		tokens_out: payload.tokens_out ?? undefined,
		cost_usd: payload.cost_usd ?? undefined,
		duration_ms: payload.duration_ms ?? undefined,
		log_path: prepared.logPath,
		head_commit: payload.head_commit ?? prepared.headCommit,
	});
}

export interface FinalizedRecordStep extends PreparedRecordStep {
	iteration: number;
}

export type FinalizeWriteMode = "generic" | "paired-all-new";

export type FinalizeAndWritePreparedStepResult =
	| {
			outcome: "written";
			finalized: FinalizedRecordStep;
			recorded: boolean;
			stepLine: RecordLine;
			dbResult: ReturnType<typeof recordStep>;
	  }
	| {
			outcome: "coupled-key-exists";
			finalized: FinalizedRecordStep;
			key: string;
			line: RecordLine;
	  };

/**
 * Resolve an admitted step's iteration, append its durable record operation(s),
 * and project the authoritative step line. Omitted-iteration collisions are
 * races, not duplicates: re-read the store and allocate the next identity.
 */
export async function finalizeAndWritePreparedStep(
	prepared: PreparedRecordStep,
	ctx: {
		db: Database;
		config: FiveXConfig;
		recordStore: RecordStore;
		originFor: (performer: RecordPerformer) => RecordOrigin;
		run: RunRowV1;
	},
	opts: {
		mode: FinalizeWriteMode;
		/** Journal keys captured before validation. Paired mode rejects a stale history. */
		expectedKeys?: Partial<Record<RecordStream, string[]>>;
		extraOps?: (
			finalized: FinalizedRecordStep,
			envelope: ReturnType<typeof recordedEnvelope>,
		) => AppendOp[];
	},
): Promise<FinalizeAndWritePreparedStepResult> {
	const callerOmittedIteration = prepared.iteration === undefined;
	const initialSummary = computeRunSummary(ctx.db, prepared.runId);
	const maxAttempts = callerOmittedIteration
		? Math.max(1, prepared.maxSteps - initialSummary.total_steps)
		: 1;
	let attempts = 0;
	let retry = false;
	for (;;) {
		attempts++;
		if (retry) {
			const summary = computeRunSummary(ctx.db, prepared.runId);
			if (summary.total_steps >= prepared.maxSteps) {
				throw new RecordError(
					"MAX_STEPS_EXCEEDED",
					`Run has reached the maximum of ${prepared.maxSteps} steps`,
				);
			}
		}
		const stepLines = storeListLines(ctx.recordStore, prepared.runId, "steps");
		const storeMax = maxStoreIteration(
			stepLines,
			prepared.stepName,
			prepared.phase,
		);
		const iteration =
			prepared.iteration ??
			(storeMax !== null
				? storeMax + 1
				: nextIteration(
						ctx.db,
						prepared.runId,
						prepared.stepName,
						prepared.phase,
					));
		const finalized: FinalizedRecordStep = { ...prepared, iteration };

		let patchId: string | null = null;
		let diffSummary: StepRecordPayload["diff_summary"] = null;
		const previousHead = lastHeadCommit(stepLines);
		if (previousHead && prepared.headCommit && prepared.effectiveWorkdir) {
			try {
				patchId = await computePatchId(
					prepared.effectiveWorkdir,
					previousHead,
					prepared.headCommit,
				);
			} catch {
				patchId = null;
			}
			try {
				diffSummary = await computeDiffSummary(
					prepared.effectiveWorkdir,
					previousHead,
					prepared.headCommit,
				);
			} catch {
				diffSummary = null;
			}
		}
		const payload = redactStepPayload(
			{
				step_name: prepared.stepName,
				phase: prepared.phase ?? null,
				iteration,
				result_json: JSON.parse(prepared.resultJson) as unknown,
				head_commit: prepared.headCommit ?? null,
				patch_id: patchId,
				diff_summary: diffSummary,
				duration_ms: prepared.durationMs ?? null,
				tokens_in: prepared.tokensIn ?? null,
				tokens_out: prepared.tokensOut ?? null,
				cost_usd: prepared.costUsd ?? null,
				model: prepared.model ?? null,
			},
			ctx.config.records.redact,
		);
		const envelope = recordedEnvelope(ctx.originFor(prepared.performer));
		const stepKey = stepIdempotencyKey({
			runId: prepared.runId,
			stepName: prepared.stepName,
			phase: prepared.phase ?? null,
			iteration,
		});
		const stepOp: AppendOp = {
			runId: prepared.runId,
			stream: "steps",
			idempotencyKey: stepKey,
			payload,
			...envelope,
		};
		const ops = [stepOp, ...(opts.extraOps?.(finalized, envelope) ?? [])];
		ensureRunRecord(ctx.recordStore, ctx.run, ctx.originFor);

		let created: boolean;
		let stepLine: RecordLine | null;
		if (opts.mode === "generic") {
			const result = ctx.recordStore.atomicAppend(ops)[0];
			created = Boolean(result?.created);
			stepLine =
				result?.line ??
				storeGetLine(ctx.recordStore, prepared.runId, "steps", stepKey);
		} else {
			const result = ctx.recordStore.atomicAppendIfAllNew(
				ops,
				opts.expectedKeys,
			);
			created = result.created;
			stepLine = result.created
				? (result.results[0]?.line ?? null)
				: storeGetLine(ctx.recordStore, prepared.runId, "steps", stepKey);
			if (!result.created && !stepLine) {
				const coupled = result.duplicates.find(
					(duplicate) => duplicate.index > 0,
				);
				if (coupled) {
					return {
						outcome: "coupled-key-exists",
						finalized,
						key:
							ops[coupled.index]?.idempotencyKey ?? coupled.line.idempotencyKey,
						line: coupled.line,
					};
				}
				throw new RecordError(
					"RECORD_PAIR_CORRUPT",
					"Budget snapshot identity exists without its coupled step",
				);
			}
		}

		if (!created && callerOmittedIteration) {
			if (attempts >= maxAttempts) {
				throw new RecordError(
					"RECORD_ITERATION_RETRY_EXHAUSTED",
					`Could not allocate a unique iteration after ${attempts} attempts`,
				);
			}
			retry = true;
			continue;
		}
		if (!stepLine) {
			throw new RecordError(
				"RECORD_WRITE_FAILED",
				"Step append returned no durable record line",
			);
		}
		const durablePayload = parseStepPayload(stepLine.payload) ?? payload;
		const dbResult = projectStepToSqlite(
			ctx.db,
			prepared,
			durablePayload,
			iteration,
		);
		return {
			outcome: "written",
			finalized,
			recorded: created,
			stepLine,
			dbResult,
		};
	}
}

export interface ImplementationActivityStep {
	stepName: string;
	phase: string | null;
	iteration: number | null;
	headCommit: string | null;
}

function activityPhaseKey(phase: string | null): string | null {
	if (!phase) return null;
	return canonicalPhaseId(phase);
}

/**
 * Review, fix, and quality counts for one implementation phase. Identities are
 * the durable step tuples already on the record stream. The pending reviewer
 * is counted once when that tuple is not already present.
 */
export function deriveImplementationActivityTelemetry(input: {
	steps: readonly ImplementationActivityStep[];
	phase: string;
	pendingReviewer?: { stepName: string; iteration: number | null };
}): {
	reviewCycles: number;
	fixCycles: number;
	reviewOriginatedCommits: number;
	qualityReruns: number;
} {
	const phase = activityPhaseKey(input.phase);
	const samePhase = (step: ImplementationActivityStep) =>
		activityPhaseKey(step.phase) === phase;
	const reviewerKeys = new Set<string>();
	const authorCommits = new Set<string>();
	const reviewCommits = new Set<string>();
	let seenReview = false;
	let fixCycles = 0;
	let qualityChecks = 0;
	for (const step of input.steps) {
		if (!samePhase(step)) continue;
		if (step.stepName.startsWith("reviewer:")) {
			seenReview = true;
			reviewerKeys.add(
				`${step.stepName}:${activityPhaseKey(step.phase) ?? ""}:${step.iteration ?? ""}`,
			);
			if (step.headCommit && !authorCommits.has(step.headCommit)) {
				reviewCommits.add(step.headCommit);
			}
		} else if (step.stepName.startsWith("author:")) {
			if (step.headCommit) {
				authorCommits.add(step.headCommit);
				reviewCommits.delete(step.headCommit);
			}
			if (seenReview) fixCycles += 1;
		} else if (step.stepName.startsWith("quality:")) {
			qualityChecks += 1;
		}
	}
	const pending = input.pendingReviewer;
	if (pending) {
		const key = `${pending.stepName}:${phase ?? ""}:${pending.iteration ?? ""}`;
		if (!reviewerKeys.has(key)) reviewerKeys.add(key);
	}
	return {
		reviewCycles: reviewerKeys.size,
		fixCycles,
		reviewOriginatedCommits: reviewCommits.size,
		qualityReruns: Math.max(0, qualityChecks - 1),
	};
}

/**
 * Record a step in the database. Pure persistence — no stdout, no CliError.
 * Throws RecordError on validation failures (caller decides how to surface).
 *
 * When `dbContext` is provided, the caller's already-resolved DB/control-plane
 * is used instead of re-resolving via `resolveDbContext()`. This ensures the
 * step is recorded against the same database that the caller used for run
 * context resolution — critical for `5x commit` where re-discovery from cwd
 * could target the wrong control-plane.
 */
function isNumericImplementationPhase(
	phase: string | null | undefined,
): boolean {
	if (!phase) return false;
	const id = canonicalPhaseId(phase);
	return id !== null && id !== "plan";
}

function implementationHistoryPresent(
	db: Database,
	recordStore: RecordStore,
	runId: string,
): boolean {
	if (
		getSteps(db, runId).some((step) => isNumericImplementationPhase(step.phase))
	) {
		return true;
	}
	try {
		return recordStore.listLines(runId, "steps").some((line) => {
			const payload = line.payload as { phase?: unknown };
			return (
				typeof payload.phase === "string" &&
				isNumericImplementationPhase(payload.phase)
			);
		});
	} catch {
		return false;
	}
}

function hasImplementationBinding(
	recordStore: RecordStore,
	runId: string,
): boolean {
	try {
		return (
			createReviewBudgetStore(recordStore).getImplementationBinding(runId) !==
			null
		);
	} catch {
		return false;
	}
}

/**
 * Reject an implementation author result whose `commit` would break the
 * phase's admission walk (for example a commit made in another worktree or
 * branch). Runs before append so the journal never admits it. Applies in
 * every governance mode: a broken walk blocks review rendering regardless.
 */
async function enforceAdmissibleAuthorCommit(input: {
	params: RunRecordParams & { run: string; stepName: string; result: string };
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	recordStore: RecordStore;
}): Promise<void> {
	const { params } = input;
	if (!params.phase || !input.controlPlane) return;
	if (!hasImplementationBinding(input.recordStore, params.run)) return;
	let commit: unknown;
	try {
		const parsed = JSON.parse(params.result) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		commit = (parsed as { commit?: unknown }).commit;
	} catch {
		return; // prepareRecordStepAppend reports invalid JSON.
	}
	if (typeof commit !== "string" || commit.length === 0) return;
	const ctxResult = resolveRunExecutionContext(input.db, params.run, {
		controlPlaneRoot: input.controlPlane.controlPlaneRoot,
	});
	if (!ctxResult.ok) return;
	const ctx = ctxResult.context;
	const git = workdirCodeDiffGit(ctx.effectiveWorkingDirectory);
	const root = await git.exec(["rev-parse", "--show-toplevel"]);
	if (root.exitCode !== 0) return;
	const checked = await checkImplementationAdmissionCandidate({
		recordStore: input.recordStore,
		executionRunId: params.run,
		phase: params.phase,
		stepName: params.stepName,
		...(params.iteration !== undefined ? { iteration: params.iteration } : {}),
		commit,
		git,
		excludedPaths: implementationExcludedPaths({
			repoRoot: root.stdout.trim(),
			controlPlaneRoot: ctx.controlPlaneRoot,
			planPath: ctx.effectivePlanPath,
			paths: input.config.paths,
		}),
	});
	if (checked.status === "error") {
		throw new RecordError(checked.code, checked.message, {
			step: params.stepName,
			phase: params.phase,
			commit,
		});
	}
}

/**
 * Reviewed commits that differ from HEAD only by excluded workflow paths.
 * A git failure leaves the commit unmatched so enforced freshness still denies.
 */
async function equivalentReviewedCommits(input: {
	store: ReviewBudgetStore;
	runId: string;
	headCommit: string;
	workdir: string;
	intent: "phase_complete" | "run_complete" | "advance";
	phase?: string;
}): Promise<string[]> {
	if (input.intent === "advance") return [];
	let binding: ReturnType<ReviewBudgetStore["getImplementationBinding"]>;
	try {
		binding = input.store.getImplementationBinding(input.runId);
	} catch {
		return [];
	}
	if (!binding) return [];
	const phaseId =
		input.intent === "run_complete"
			? binding.phaseMap.at(-1)?.id
			: (canonicalPhaseId(input.phase ?? "") ?? input.phase);
	if (!phaseId) return [];
	const reviewedCommits: string[] = [];
	let excludedPaths: string[] = [];
	try {
		const observation = [...input.store.listImplementationReviews(input.runId)]
			.reverse()
			.find((row) => row.bindingId === binding?.id && row.phase === phaseId);
		if (observation) {
			const context = input.store.getImplementationReviewContext(
				input.runId,
				observation.contextId,
			);
			if (context?.reviewedCommit) {
				reviewedCommits.push(context.reviewedCommit);
				excludedPaths = context.excludedPaths;
			}
		}
		const reconciliation = [
			...input.store.listImplementationCreditReconciliations(input.runId),
		]
			.reverse()
			.find((row) => row.bindingId === binding?.id && row.phase === phaseId);
		if (
			reconciliation?.reviewedCommit &&
			!reviewedCommits.includes(reconciliation.reviewedCommit)
		) {
			reviewedCommits.push(reconciliation.reviewedCommit);
		}
	} catch {
		return [];
	}
	const git = workdirCodeDiffGit(input.workdir);
	const equivalent: string[] = [];
	for (const commit of reviewedCommits) {
		if (commit === input.headCommit) continue;
		try {
			if (!(await isCodeAncestor(git, commit, input.headCommit))) continue;
			const paths = await changedCodePaths(
				git,
				commit,
				input.headCommit,
				excludedPaths,
			);
			if (paths.length === 0) equivalent.push(commit);
		} catch {
			// Unresolved ancestry is not a freshness match.
		}
	}
	return equivalent;
}

async function enforceImplementationBoundary(input: {
	intent: "phase_complete" | "run_complete" | "advance";
	phase?: string;
	runId: string;
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	recordStore: RecordStore;
}): Promise<ImplementationGovernanceReadiness | null> {
	const run = getRunV1(input.db, input.runId);
	if (!run) return null;
	let planMarkdown: string | null = null;
	let headCommit: string | null = null;
	let workdir: string | undefined;
	if (input.controlPlane) {
		const ctxResult = resolveRunExecutionContext(input.db, input.runId, {
			controlPlaneRoot: input.controlPlane.controlPlaneRoot,
		});
		if (ctxResult.ok) {
			workdir = ctxResult.context.effectiveWorkingDirectory;
			const readPath =
				ctxResult.context.planPathInWorktreeExists &&
				existsSync(ctxResult.context.effectivePlanPath)
					? ctxResult.context.effectivePlanPath
					: run.plan_path;
			if (existsSync(readPath)) {
				try {
					planMarkdown = readFileSync(readPath, "utf8");
				} catch {
					planMarkdown = null;
				}
			}
			try {
				headCommit = await getLatestCommit(
					ctxResult.context.effectiveWorkingDirectory,
				);
			} catch {
				headCommit = null;
			}
		}
	} else if (existsSync(run.plan_path)) {
		try {
			planMarkdown = readFileSync(run.plan_path, "utf8");
		} catch {
			planMarkdown = null;
		}
	}
	const store = createReviewBudgetStore(input.recordStore);
	const parsed = planMarkdown
		? readBoundaryBudget(planMarkdown, store, input.runId)
		: null;
	const codeEquivalentCommits =
		headCommit && workdir
			? await equivalentReviewedCommits({
					store,
					runId: input.runId,
					headCommit,
					workdir,
					intent: input.intent,
					phase: input.phase,
				})
			: [];
	const boundary = evaluateStoredImplementationBoundary({
		store,
		recordStore: input.recordStore,
		runId: input.runId,
		intent: input.intent,
		...(input.phase
			? { phase: canonicalPhaseId(input.phase) ?? input.phase }
			: {}),
		mode: input.config.reviewBudget?.mode ?? "advisory",
		currentPlanBytes: planMarkdown,
		headCommit,
		...(codeEquivalentCommits.length > 0 ? { codeEquivalentCommits } : {}),
		hasImplementationHistory: implementationHistoryPresent(
			input.db,
			input.recordStore,
			input.runId,
		),
		hasDeliveryBudget: parsed?.ok === true,
	});
	if (boundary.status === "deny") {
		throw new RecordError(
			boundary.code ?? "IMPLEMENTATION_BOUNDARY_BLOCKED",
			boundary.message ?? "Implementation boundary denied this transition.",
			{ diagnostics: boundary.diagnostics, readiness: boundary.readiness },
		);
	}
	return boundary.readiness;
}

async function enforceFirstImplementationAdmission(input: {
	params: RunRecordParams & { run: string; stepName: string; result?: string };
	db: Database;
	config: FiveXConfig;
	controlPlane?: ControlPlaneResult;
	recordStore: RecordStore;
	originFor: (performer: RecordPerformer) => RecordOrigin;
	/** Seal path. Does not attribute admission to a fabricated phase. */
	force?: boolean;
}): Promise<void> {
	const admitsGovernance =
		input.force === true ||
		isImplementationAuthorAdmission(
			input.params.stepName,
			input.params.phase,
		) ||
		input.params.stepName === "phase:complete";
	if (!admitsGovernance) {
		return;
	}
	const run = getRunV1(input.db, input.params.run);
	if (!run) return;
	let planMarkdown: string | null = null;
	let workdir: string | undefined;
	let controlPlaneRoot: string | undefined;
	if (input.controlPlane) {
		controlPlaneRoot = input.controlPlane.controlPlaneRoot;
		const ctxResult = resolveRunExecutionContext(input.db, input.params.run, {
			controlPlaneRoot,
		});
		if (!ctxResult.ok) {
			throw new RecordError(
				ctxResult.error.code,
				ctxResult.error.message,
				ctxResult.error.detail,
			);
		}
		const ctx = ctxResult.context;
		workdir = ctx.effectiveWorkingDirectory;
		// Identity stays the canonical plan path. Current bytes come from the
		// mapped worktree copy when that file exists, so drift follows the
		// checkout the author edits. A mapping that only relocates execution
		// (for example quality cwd) may not contain the plan; fall back to
		// the canonical file, the same rule as plan-phases reads.
		const readPath =
			ctx.planPathInWorktreeExists && existsSync(ctx.effectivePlanPath)
				? ctx.effectivePlanPath
				: run.plan_path;
		if (existsSync(readPath)) {
			try {
				planMarkdown = readFileSync(readPath, "utf8");
			} catch {
				planMarkdown = null;
			}
		}
	} else if (existsSync(run.plan_path)) {
		try {
			planMarkdown = readFileSync(run.plan_path, "utf8");
		} catch {
			planMarkdown = null;
		}
	}
	const store = createReviewBudgetStore(input.recordStore);
	const admission = await ensureImplementationAdmission({
		store,
		recordStore: input.recordStore,
		executionRunId: input.params.run,
		planPath: run.plan_path,
		planMarkdown,
		configuredMode: input.config.reviewBudget?.mode ?? "advisory",
		origin: input.originFor({ kind: "system", role: "cli" }),
		...(workdir ? { workdir } : {}),
		...(controlPlaneRoot ? { controlPlaneRoot } : {}),
	});
	if (
		admission.status === "approval_required" ||
		admission.status === "error"
	) {
		throw new RecordError(admission.code, admission.message, admission.detail);
	}
}

export async function recordStepInternal(
	params: RunRecordParams & { run: string; stepName: string; result: string },
	dbContext?: RecordStepContext,
): Promise<RecordStepResult & { max_steps: number }> {
	const writer = await resolveRecordWriter(params, dbContext);
	const { db, config, controlPlane, recordStore, originFor } = writer;
	if (
		params.stepName === "phase:complete" &&
		params.phase &&
		hasImplementationBinding(recordStore, params.run)
	) {
		const phaseId = canonicalPhaseId(params.phase) ?? params.phase;
		const steps = getSteps(db, params.run);
		const existing = [...steps]
			.reverse()
			.find(
				(step) =>
					step.step_name === "phase:complete" &&
					(canonicalPhaseId(step.phase ?? "") ?? step.phase) === phaseId,
			);
		const reopened =
			existing !== undefined &&
			steps.some(
				(step) =>
					step.id > existing.id &&
					(step.step_name === "run:reopen" ||
						((step.step_name.startsWith("author:") ||
							step.step_name.startsWith("reviewer:")) &&
							(canonicalPhaseId(step.phase ?? "") ?? step.phase) === phaseId)),
			);
		const folded = foldEffectiveExecution({
			recordStore,
			runId: params.run,
		});
		const binding = createReviewBudgetStore(
			recordStore,
		).getImplementationBinding(params.run);
		const revisionReopened =
			!folded.ok ||
			(binding !== null &&
				phaseReopenedByRevision({
					phaseMap: binding.phaseMap,
					execution: folded,
					phaseId,
					steps: recordStore.listLines(params.run, "steps"),
				}));
		if (existing && !reopened && !revisionReopened) {
			const after = computeRunSummary(db, params.run);
			return {
				step_id: existing.id,
				step_name: existing.step_name,
				phase: existing.phase,
				iteration: existing.iteration,
				recorded: false,
				total_steps: after.total_steps,
				max_steps: getMaxStepsPerRun(
					config as unknown as Record<string, unknown>,
				),
			};
		}
	}
	await enforceFirstImplementationAdmission({
		params,
		db,
		config,
		controlPlane,
		recordStore,
		originFor,
	});
	if (params.stepName === "phase:complete") {
		await enforceImplementationBoundary({
			intent: "phase_complete",
			...(params.phase ? { phase: params.phase } : {}),
			runId: params.run,
			db,
			config,
			controlPlane,
			recordStore,
		});
	} else if (isImplementationAuthorAdmission(params.stepName, params.phase)) {
		await enforceImplementationBoundary({
			intent: "advance",
			...(params.phase ? { phase: params.phase } : {}),
			runId: params.run,
			db,
			config,
			controlPlane,
			recordStore,
		});
		await enforceAdmissibleAuthorCommit({
			params,
			db,
			config,
			controlPlane,
			recordStore,
		});
	}

	const preparedOutcome = await prepareRecordStepAppend(params, {
		db,
		config,
		controlPlane,
		recordStore,
	});
	const { prepared } = preparedOutcome;
	const run = getRunV1(db, prepared.runId);
	if (!run) {
		throw new RecordError("RUN_NOT_FOUND", `Run ${prepared.runId} not found`);
	}

	const projectFromLine = (line: RecordLine): ReturnType<typeof recordStep> => {
		const existingPayload = parseStepPayload(line.payload);
		const iteration =
			existingPayload?.iteration ??
			prepared.iteration ??
			nextIteration(db, prepared.runId, prepared.stepName, prepared.phase);
		const payload: StepRecordPayload = existingPayload ?? {
			step_name: prepared.stepName,
			phase: prepared.phase ?? null,
			iteration,
			result_json: JSON.parse(prepared.resultJson) as unknown,
			head_commit: prepared.headCommit ?? null,
			patch_id: null,
			diff_summary: null,
			duration_ms: prepared.durationMs ?? null,
			tokens_in: prepared.tokensIn ?? null,
			tokens_out: prepared.tokensOut ?? null,
			cost_usd: prepared.costUsd ?? null,
			model: prepared.model ?? null,
		};
		return projectStepToSqlite(db, prepared, payload, iteration);
	};

	if (preparedOutcome.outcome === "duplicate") {
		if (prepared.iteration !== undefined) {
			const key = stepIdempotencyKey({
				runId: prepared.runId,
				stepName: prepared.stepName,
				phase: prepared.phase ?? null,
				iteration: prepared.iteration,
			});
			const existingLine = storeGetLine(
				recordStore,
				prepared.runId,
				"steps",
				key,
			);
			if (existingLine) {
				const dbResult = projectFromLine(existingLine);
				const after = computeRunSummary(db, prepared.runId);
				return {
					step_id: dbResult.step_id,
					step_name: dbResult.step_name,
					phase: dbResult.phase,
					iteration: dbResult.iteration,
					recorded: false,
					total_steps: after.total_steps,
					max_steps: prepared.maxSteps,
				};
			}
		}
		const dbResult = recordStep(db, {
			run_id: prepared.runId,
			step_name: prepared.stepName,
			phase: prepared.phase,
			iteration: prepared.iteration,
			result_json: prepared.resultJson,
			session_id: prepared.sessionId,
			model: prepared.model,
			tokens_in: prepared.tokensIn,
			tokens_out: prepared.tokensOut,
			cost_usd: prepared.costUsd,
			duration_ms: prepared.durationMs,
			log_path: prepared.logPath,
			head_commit: prepared.headCommit,
		});
		const after = computeRunSummary(db, prepared.runId);
		return {
			step_id: dbResult.step_id,
			step_name: dbResult.step_name,
			phase: dbResult.phase,
			iteration: dbResult.iteration,
			recorded: false,
			total_steps: after.total_steps,
			max_steps: prepared.maxSteps,
		};
	}

	try {
		const written = await finalizeAndWritePreparedStep(
			prepared,
			{ db, config, recordStore, originFor, run },
			{
				mode: "generic",
				extraOps: dbContext?.extraOps
					? dbContext.extraOps
					: prepared.stepName.startsWith("human:")
						? (finalized, envelope) => {
								const stepKey = stepIdempotencyKey({
									runId: finalized.runId,
									stepName: finalized.stepName,
									phase: finalized.phase ?? null,
									iteration: finalized.iteration,
								});
								return [
									{
										runId: finalized.runId,
										stream: "decisions",
										idempotencyKey: `decision:human:${stepKey}`,
										payload: {
											kind: "human-step",
											step_name: finalized.stepName,
											phase: finalized.phase ?? null,
											iteration: finalized.iteration,
											result_json: JSON.parse(finalized.resultJson),
										},
										...envelope,
									},
								];
							}
						: undefined,
			},
		);
		if (written.outcome === "coupled-key-exists") {
			throw new RecordError(
				"RECORD_PAIR_CORRUPT",
				`Coupled record identity ${written.key} exists without its step`,
			);
		}
		const dbResult = written.dbResult;
		const after = computeRunSummary(db, prepared.runId);
		return {
			step_id: dbResult.step_id,
			step_name: dbResult.step_name,
			phase: dbResult.phase,
			iteration: dbResult.iteration,
			recorded: written.recorded && dbResult.recorded,
			total_steps: after.total_steps,
			max_steps: prepared.maxSteps,
		};
	} catch (err) {
		rethrowAsRecordError(err);
	}
}

export async function runV1Record(params: RunRecordParams): Promise<void> {
	// Track whether --result - was specified (consumes stdin for raw result)
	const rawResult = params.result;
	const stdinConsumedByResult = rawResult === "-";

	// Resolve raw --result first (existing behavior: "-" for stdin, "@path" for file)
	if (params.result) {
		params.result = await readResultJson(params.result);
	}

	// If stdin is piped and not consumed by --result -, parse upstream envelope
	let pipeRunId: string | undefined;
	if (!stdinConsumedByResult && isStdinPiped()) {
		const upstream = await readUpstreamEnvelope();
		if (upstream) {
			const ctx = extractPipeContext(upstream.data);
			const invoke = extractInvokeMetadata(upstream.data);

			// Pipe run_id is rank 5 — do not assign onto params.run so FIVEX_RUN wins.
			pipeRunId = ctx.runId;
			params.stepName ??= ctx.stepName;
			params.phase ??= ctx.phase;

			if (invoke) {
				// Invoke envelope: extract result + all metadata
				params.result ??= JSON.stringify(invoke.result);
				params.sessionId ??= invoke.sessionId;
				params.model ??= invoke.model;
				params.durationMs ??= invoke.durationMs;
				params.tokensIn ??= invoke.tokensIn;
				params.tokensOut ??= invoke.tokensOut;
				params.costUsd ??= invoke.costUsd;
				params.logPath ??= invoke.logPath;
			} else {
				// Non-invoke envelope: use full data as result JSON
				params.result ??= JSON.stringify(upstream.data);
			}
		}
	}

	const dbContext = await resolveDbContext({ startDir: params.startDir });
	if (!dbContext.controlPlane) {
		outputError(
			"NO_CONTROL_PLANE",
			`No 5x control-plane DB found. Initialize with "5x init" first.`,
		);
	}
	const runId = requireAmbientRunId({
		explicitRun: params.run,
		pipeRunId,
		startDir: params.startDir,
		env: params.env,
		db: dbContext.db,
		controlPlane: dbContext.controlPlane,
	});
	validateRunId(runId);
	params.run = runId;

	// Validate remaining required params (after pipe merge + ambient identity)
	if (!params.stepName) {
		outputError(
			"INVALID_ARGS",
			"Step name is required (provide it as a positional arg or pipe from invoke)",
		);
	}
	if (!params.result) {
		outputError(
			"INVALID_ARGS",
			"--result is required (provide it or pipe from an upstream command)",
		);
	}

	try {
		const result = await recordStepInternal(
			{
				...params,
				run: runId,
				stepName: params.stepName,
				result: params.result,
			},
			dbContext,
		);
		const { max_steps: maxSteps, ...payload } = result;
		const budget = computeStepBudget(payload.total_steps, maxSteps);
		const warning = stepBudgetWarning(budget);
		if (warning && getOutputFormat() === "text") {
			console.error(warning);
		}
		outputSuccess(
			{
				...payload,
				...(warning ? { step_budget: budget, warnings: [warning] } : {}),
			},
			formatRecordText,
		);
	} catch (err) {
		if (err instanceof RecordError) {
			outputError(
				err.code,
				err.message,
				err.detail,
				exitCodeForError(err.code),
			);
		}
		throw err;
	}
}

export async function runV1Complete(params: RunCompleteParams): Promise<void> {
	const { projectRoot, db, config, controlPlane } = await resolveDbContext({
		startDir: params.startDir,
	});
	const lockOpts: LockDirOpts = { stateDir: controlPlane?.stateDir };

	if (!controlPlane) {
		outputError(
			"NO_CONTROL_PLANE",
			`No 5x control-plane DB found. Initialize with "5x init" first.`,
		);
	}
	const runId = requireAmbientRunId({
		explicitRun: params.run,
		startDir: params.startDir,
		env: params.env,
		db,
		controlPlane,
	});
	validateRunId(runId);
	params.run = runId;

	const run = getRunV1(db, runId);
	if (!run) {
		outputError("RUN_NOT_FOUND", `Run ${runId} not found`);
	}

	// Phase 3 fix: validate run-scoped context via shared resolver to honor
	// the fail-closed worktree contract. Completing a run with a missing
	// worktree means the run's state may be inconsistent.
	const controlPlaneRoot = controlPlane?.controlPlaneRoot;
	if (controlPlaneRoot) {
		const ctxResult = resolveRunExecutionContext(db, params.run, {
			controlPlaneRoot,
		});
		if (!ctxResult.ok) {
			outputError(ctxResult.error.code, ctxResult.error.message, {
				detail: ctxResult.error.detail,
			});
		}
	}

	const status = params.status ?? "completed";
	if (status !== "completed" && status !== "aborted") {
		outputError("INVALID_STATUS", '--status must be "completed" or "aborted"');
	}

	// Enforce lock ownership: the plan must either be unlocked, locked by us,
	// or locked by a dead process. If another live PID holds the lock, refuse.
	// Phase 3b: pass stateDir to isLocked for correct lock directory resolution
	if (run.plan_path) {
		const lockStatus = isLocked(projectRoot, run.plan_path, lockOpts);
		if (
			lockStatus.locked &&
			!lockStatus.stale &&
			lockStatus.info?.pid !== process.pid
		) {
			const info = lockStatus.info;
			if (!info) {
				outputError(
					"PLAN_LOCKED",
					"Plan is locked by another process; cannot complete run owned by another process",
				);
			}
			outputError(
				"PLAN_LOCKED",
				`Plan is locked by PID ${info.pid}; cannot complete run owned by another process`,
				planLockedDetail(run.plan_path, info),
			);
		}
	}

	let recordCtx: Awaited<ReturnType<typeof createRecordContext>>;
	try {
		recordCtx = await createRecordContext({
			runId,
			dbContext: { projectRoot, db, config, controlPlane },
		});
	} catch (err) {
		if (err instanceof RecordContextError) {
			outputError(err.code, err.message, err.detail);
		}
		throw err;
	}

	const summary = recordCtx.recordStore.getRun(runId);
	if (summary && summary.format_version > RUN_RECORD_FORMAT_VERSION) {
		outputError(
			"UNSUPPORTED_FORMAT_VERSION",
			`This CLI writes run.json format_version ${RUN_RECORD_FORMAT_VERSION} and cannot complete a run whose summary is format_version ${summary.format_version}. Use a CLI that understands that format, or do not complete this run with this binary.`,
		);
	}

	let planExecutability: Record<string, unknown> | null = null;
	let finalization: SourceApprovalFinalization = { status: "not_applicable" };
	let uncommittedPlanChanges = false;
	if (status === "completed") {
		try {
			const budgetStore = createReviewBudgetStore(recordCtx.recordStore);
			let hasBinding = false;
			try {
				hasBinding =
					budgetStore.getImplementationBinding(runId) !== null ||
					budgetStore.getImplementationCompatibility(runId) !== null;
			} catch {
				hasBinding = true;
			}
			const hasHistory = implementationHistoryPresent(
				db,
				recordCtx.recordStore,
				runId,
			);
			if (!hasBinding && hasHistory) {
				await enforceFirstImplementationAdmission({
					params: { run: runId, stepName: "run:complete" },
					db,
					config,
					controlPlane,
					recordStore: recordCtx.recordStore,
					originFor: recordCtx.originFor,
					force: true,
				});
			}
			let boundAfterAdmission = false;
			try {
				boundAfterAdmission =
					budgetStore.getImplementationBinding(runId) !== null;
			} catch {
				boundAfterAdmission = true;
			}
			if (hasHistory || boundAfterAdmission) {
				await enforceImplementationBoundary({
					intent: "run_complete",
					runId,
					db,
					config,
					controlPlane,
					recordStore: recordCtx.recordStore,
				});
			} else if (!hasBinding) {
				planExecutability = planRunExecutability(
					recordCtx.executionContext.effectivePlanPath,
					runId,
				);
				const prepared = await prepareRunCompleteFinalization({
					recordCtx,
					budgetStore,
					runId,
					planPath: run.plan_path,
				});
				finalization = prepared.finalization;
				uncommittedPlanChanges = prepared.uncommittedPlanChanges;
				if (finalization.status === "error") {
					// Leave the run active: sealing would publish an approval
					// that admission rejects for this known mismatch.
					outputError(
						finalization.code,
						finalization.message,
						finalization.detail,
					);
				}
			}
		} catch (err) {
			if (err instanceof RecordError) {
				outputError(err.code, err.message, err.detail);
			}
			throw err;
		}
	}

	const stepName = status === "completed" ? "run:complete" : "run:abort";
	try {
		await recordStepInternal(
			{
				run: runId,
				stepName,
				result: JSON.stringify({
					status,
					reason: params.reason ?? null,
				}),
				performer: { kind: "system", role: "cli" },
			},
			{
				db,
				config,
				controlPlane,
				recordStore: recordCtx.recordStore,
				originFor: recordCtx.originFor,
				redactedRecorder: recordCtx.redactedRecorder,
				...(finalization.status === "ready" && !finalization.existing
					? {
							extraOps: (finalized, envelope) => {
								const ready = finalization as Extract<
									SourceApprovalFinalization,
									{ status: "ready" }
								>;
								return [
									{
										runId,
										...planApprovalFinalizationOp({
											payload: ready.payload,
											completionIteration: finalized.iteration,
											completionHead: finalized.headCommit ?? null,
										}),
										...envelope,
									},
								];
							},
						}
					: {}),
			},
		);
	} catch (err) {
		if (err instanceof RecordError) {
			outputError(err.code, err.message, err.detail);
		}
		throw err;
	}

	let finalHead: string | null = null;
	try {
		finalHead = await getLatestCommit(
			recordCtx.executionContext.effectiveWorkingDirectory,
		);
	} catch {
		finalHead = null;
	}

	recordCtx.recordStore.putRun({
		id: runId,
		plan_path: run.plan_path,
		config_json: summary?.config_json ?? parseConfigJson(run.config_json),
		created_at: summary?.created_at ?? run.created_at,
		sealed_at: new Date().toISOString(),
		status,
		final_head_commit: finalHead,
		cli_version: summary?.cli_version ?? version,
		format_version: summary?.format_version ?? RUN_RECORD_FORMAT_VERSION,
		creator: summary ? summary.creator : null,
		sealer: recordCtx.redactedRecorder(),
		...(summary?.materializer ? { materializer: summary.materializer } : {}),
	});

	const workdir = recordCtx.executionContext.effectiveWorkingDirectory;
	try {
		const changed = await listChangedFiles(workdir);
		const recordChanges = changed.filter((file) =>
			isPathUnder(resolve(workdir, file), recordCtx.recordsAbsPath),
		);
		if (recordChanges.length > 0) {
			await commitFiles(
				workdir,
				[recordCtx.recordsRelPath],
				`5x: seal run ${runId}`,
			);
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		outputError("COMMIT_FAILED", message);
	}

	completeRun(db, runId, status);

	if (run.plan_path) {
		releaseLock(projectRoot, run.plan_path, lockOpts);
	}

	clearPointerIfMatch(
		currentRunPath(projectRoot, controlPlane?.stateDir ?? ".5x"),
		runId,
	);

	const binding =
		status === "completed"
			? createReviewBudgetStore(recordCtx.recordStore).getImplementationBinding(
					runId,
				)
			: null;
	const restrictions = binding
		? listOperatingRestrictions({
				recordStore: recordCtx.recordStore,
				runId,
				bindingId: binding.id,
			})
		: [];
	outputSuccess({
		run_id: runId,
		status,
		reason: params.reason ?? null,
		// The run completed under these operator conditions. Carry them
		// into release notes; completion does not lift them.
		...(restrictions.length > 0
			? { operating_restrictions: restrictions }
			: {}),
		// Nonblocking: a completed approval source is repaired on this run
		// before binding, without reopening it or a new review.
		...(planExecutability ? { plan_executability: planExecutability } : {}),
		...(finalization.status === "ready"
			? {
					plan_approval_finalization: {
						id: finalization.payload.id,
						route: finalization.payload.route,
						final_commit: finalization.payload.finalCommit,
						final_blob_hash: finalization.payload.finalBlobHash,
						address_additions: finalization.payload.addressAdditions,
						recorded: !finalization.existing,
						// Nonblocking: the committed blob's checklist has a
						// deterministic repair, applied on this completed
						// source before binding.
						...(finalization.executability
							? { committed_plan_executability: finalization.executability }
							: {}),
						// The committed blob is the anchor; working-tree edits
						// are not part of this approval.
						...(uncommittedPlanChanges
							? { uncommitted_plan_changes: true }
							: {}),
					},
				}
			: {}),
	});
}

/**
 * Final committed approval for a plan-review run. Reads the committed blob
 * at HEAD, never the working tree. Not applicable to unapproved runs.
 */
async function prepareRunCompleteFinalization(input: {
	recordCtx: Awaited<ReturnType<typeof createRecordContext>>;
	budgetStore: ReturnType<typeof createReviewBudgetStore>;
	runId: string;
	planPath: string;
}): Promise<{
	finalization: SourceApprovalFinalization;
	uncommittedPlanChanges: boolean;
}> {
	const execution = input.recordCtx.executionContext;
	const workdir = execution.effectiveWorkingDirectory;
	let head: string | null = null;
	try {
		head = await getLatestCommit(workdir);
	} catch {
		head = null;
	}
	const readPlanAtCommit = (commit: string) =>
		showPlanAtCommit(workdir, commit, input.planPath, {
			repoRoot: execution.controlPlaneRoot,
		});
	const finalization = await prepareSourceApprovalFinalization({
		store: input.budgetStore,
		recordStore: input.recordCtx.recordStore,
		runId: input.runId,
		finalCommit: head,
		readPlanAtCommit,
	});
	let uncommittedPlanChanges = false;
	if (finalization.status === "ready" && head) {
		const committed = await readPlanAtCommit(head);
		let working: string | null = null;
		try {
			working = readFileSync(execution.effectivePlanPath, "utf-8");
		} catch {
			working = null;
		}
		uncommittedPlanChanges = committed !== working;
	}
	return { finalization, uncommittedPlanChanges };
}

/**
 * Finalization check for a plan run with no implementation binding. Never
 * blocks completion: the completed source is repairable with the run form.
 */
function planRunExecutability(
	planPath: string,
	runId: string,
): Record<string, unknown> | null {
	let markdown: string;
	try {
		markdown = readFileSync(planPath, "utf-8");
	} catch {
		return null;
	}
	const diagnosed = diagnosePlanExecutability(markdown, "file");
	if (!diagnosed.ok || diagnosed.result.executable) return null;
	const errors = diagnosed.result.diagnostics.filter(
		(entry) => entry.severity === "error",
	);
	return {
		executable: false,
		diagnostics: errors,
		next: executabilityRepairCommands(errors, { kind: "run", runId }),
	};
}

export async function runV1Reopen(params: RunReopenParams): Promise<void> {
	const { projectRoot, db, controlPlane } = await resolveDbContext({
		startDir: params.startDir,
	});
	const lockOpts: LockDirOpts = { stateDir: controlPlane?.stateDir };

	if (!controlPlane) {
		outputError(
			"NO_CONTROL_PLANE",
			`No 5x control-plane DB found. Initialize with "5x init" first.`,
		);
	}
	const runId = requireAmbientRunId({
		explicitRun: params.run,
		startDir: params.startDir,
		env: params.env,
		db,
		controlPlane,
	});
	validateRunId(runId);
	params.run = runId;

	const run = getRunV1(db, runId);
	if (!run) {
		outputError("RUN_NOT_FOUND", `Run ${runId} not found`);
	}

	// Phase 3 fix: validate run-scoped context via shared resolver to honor
	// the fail-closed worktree contract. Reopening a run with a missing
	// worktree should fail rather than allow drift.
	const controlPlaneRoot = controlPlane?.controlPlaneRoot;
	if (controlPlaneRoot) {
		const ctxResult = resolveRunExecutionContext(db, runId, {
			controlPlaneRoot,
		});
		if (!ctxResult.ok) {
			outputError(ctxResult.error.code, ctxResult.error.message, {
				detail: ctxResult.error.detail,
			});
		}
	}

	if (run.status === "active") {
		outputError("RUN_ALREADY_ACTIVE", `Run ${runId} is already active`);
	}

	// Enforce lock ownership: if the plan is locked by another live PID, refuse.
	// Phase 3b: pass stateDir to isLocked for correct lock directory resolution
	if (run.plan_path) {
		const lockStatus = isLocked(projectRoot, run.plan_path, lockOpts);
		if (
			lockStatus.locked &&
			!lockStatus.stale &&
			lockStatus.info?.pid !== process.pid
		) {
			const info = lockStatus.info;
			if (!info) {
				outputError(
					"PLAN_LOCKED",
					"Plan is locked by another process; cannot reopen run",
				);
			}
			outputError(
				"PLAN_LOCKED",
				`Plan is locked by PID ${info.pid}; cannot reopen run`,
				planLockedDetail(run.plan_path, info),
			);
		}
	}

	// Record reopen step with previous status
	recordStep(db, {
		run_id: runId,
		step_name: "run:reopen",
		result_json: JSON.stringify({
			previous_status: run.status,
		}),
	});

	// Set run back to active
	reopenRun(db, runId);

	outputSuccess({
		run_id: runId,
		status: "active",
		previous_status: run.status,
	});
}

export async function runV1List(params: RunListParams): Promise<void> {
	const { config, db, controlPlane } = await resolveDbContext({
		startDir: params.startDir,
	});

	const runs = listRuns(db, {
		planPath: params.plan
			? canonicalizePlanPath(resolvePlanArg(params.plan, config.paths.plans))
			: undefined,
		status: params.status,
		limit: params.limit,
	});

	const listed: ListRunRow[] = runs.map((r) => ({
		id: r.id,
		plan_path: r.plan_path,
		status: r.status,
		created_at: r.created_at,
		updated_at: r.updated_at,
		step_count: r.step_count,
	}));

	if (controlPlane) {
		const ambient = resolveAmbientRunId({
			required: false,
			db,
			controlPlane,
			startDir: params.startDir,
			env: params.env,
		});
		applyAmbientListMarker(listed, ambient);
	}

	outputSuccess({ runs: listed }, formatListText);
}

// ---------------------------------------------------------------------------
// Relink
// ---------------------------------------------------------------------------

function formatRelinkText(data: Record<string, unknown>): void {
	const changes = data.changes as Record<
		string,
		{ old: string | null; new: string | null }
	>;
	console.log(`Run ${data.run_id}:`);
	if (changes.plan) {
		console.log(
			`  plan:     ${changes.plan.old ?? "(none)"} → ${changes.plan.new}`,
		);
	}
	if (changes.worktree) {
		console.log(
			`  worktree: ${changes.worktree.old ?? "(none)"} → ${changes.worktree.new}`,
		);
	}
}

export async function runV1Relink(params: RunRelinkParams): Promise<void> {
	if (params.plan === undefined && params.worktree === undefined) {
		outputError(
			"RELINK_NO_OPTIONS",
			"At least one of --plan or --worktree must be provided",
		);
	}

	const { db, config, controlPlane } = await resolveDbContext({
		startDir: params.startDir,
	});

	if (!controlPlane) {
		outputError(
			"NO_CONTROL_PLANE",
			`No 5x control-plane DB found. Initialize with "5x init" first.`,
		);
	}
	const runId = requireAmbientRunId({
		explicitRun: params.run,
		startDir: params.startDir,
		env: params.env,
		db,
		controlPlane,
	});
	validateRunId(runId);
	params.run = runId;

	const run = getRunV1(db, runId);
	if (!run) {
		outputError("RUN_NOT_FOUND", `Run ${runId} not found`);
	}

	const changes: Record<string, { old: string | null; new: string | null }> =
		{};
	let effectivePlanPath = run.plan_path;

	// ── Plan relink ──────────────────────────────────────────────────
	if (params.plan !== undefined) {
		let newPlanPath: string;

		if (params.plan === true) {
			// Auto-search: find file with same basename in config.paths.plans
			const filename = basename(run.plan_path);
			const candidate = join(config.paths.plans, filename);
			if (!existsSync(candidate)) {
				outputError(
					"PLAN_NOT_FOUND",
					`Could not find ${filename} in ${config.paths.plans}`,
					{ searched: candidate },
				);
			}
			newPlanPath = candidate;
		} else {
			newPlanPath = resolvePlanArg(params.plan, config.paths.plans);
		}

		if (!existsSync(newPlanPath)) {
			outputError("PLAN_NOT_FOUND", `Plan file not found: ${newPlanPath}`, {
				plan_path: newPlanPath,
			});
		}

		// Validate plan parses correctly. A bound run uses its recorded schema.
		try {
			const markdown = readFileSync(newPlanPath, "utf-8");
			let expected: "file" | 0 | 1 = "file";
			try {
				const budgetContext = await createReviewBudgetContext(
					{ runId, startDir: params.startDir },
					() => {},
				);
				expected = expectedSchemaForStore(budgetContext.store, runId);
			} catch (error) {
				if (error instanceof RecordContextError) {
					outputError(error.code, error.message, error.detail);
				}
				const described = describeBindingReadError(error);
				outputError(described.code, described.message);
			}
			const read = readAuthoritativePlan(markdown, expected);
			if (!read.ok) {
				outputError(read.code, planSchemaCommandMessage(read), {
					plan_path: newPlanPath,
				});
			}
		} catch (err) {
			if (err instanceof CliError) throw err;
			outputError(
				"INVALID_PLAN",
				`File does not parse as a valid plan: ${newPlanPath}`,
				{
					plan_path: newPlanPath,
					detail: err instanceof Error ? err.message : String(err),
				},
			);
		}

		const canonical = canonicalizePlanPath(newPlanPath);
		const oldPlanPath = run.plan_path;
		updateRunPlanPath(db, runId, canonical);
		upsertPlan(db, { planPath: canonical });
		effectivePlanPath = canonical;

		changes.plan = { old: oldPlanPath, new: canonical };
	}

	// ── Worktree relink ──────────────────────────────────────────────
	if (params.worktree !== undefined) {
		const newWorktreePath = realpathExisting(params.worktree);
		if (!existsSync(newWorktreePath)) {
			outputError(
				"WORKTREE_NOT_FOUND",
				`Worktree path not found: ${newWorktreePath}`,
				{ path: newWorktreePath },
			);
		}

		const plan = getPlan(db, effectivePlanPath);
		const oldWorktreePath = plan?.worktree_path ?? null;
		upsertPlan(db, {
			planPath: effectivePlanPath,
			worktreePath: newWorktreePath,
		});

		changes.worktree = { old: oldWorktreePath, new: newWorktreePath };
	}

	// Fetch final state for output
	const updatedRun = getRunV1(db, runId) as NonNullable<
		ReturnType<typeof getRunV1>
	>;
	const updatedPlan = getPlan(db, effectivePlanPath);

	outputSuccess(
		{
			run_id: runId,
			plan_path: updatedRun.plan_path,
			worktree_path: updatedPlan?.worktree_path ?? null,
			changes,
		},
		formatRelinkText,
	);
}

// ---------------------------------------------------------------------------
// Watch
// ---------------------------------------------------------------------------

export interface RunWatchParams {
	run?: string;
	humanReadable?: boolean;
	showReasoning?: boolean;
	noReplay?: boolean;
	workdir?: string;
	pollInterval?: number;
	env?: NodeJS.Dict<string>;
}

export async function runV1Watch(params: RunWatchParams): Promise<void> {
	// Preserve INVALID_ARGS for an explicit malformed --run (path traversal, etc.).
	if (params.run) validateRunId(params.run);

	// Validate run exists — try DB first, fall back to log dir existence
	const { projectRoot, db, controlPlane } = await resolveDbContext({
		startDir: params.workdir,
	});
	if (!controlPlane) {
		outputError(
			"NO_CONTROL_PLANE",
			`No 5x control-plane DB found. Initialize with "5x init" first.`,
		);
	}
	const runId = requireAmbientRunId({
		explicitRun: params.run,
		startDir: params.workdir,
		env: params.env,
		db,
		controlPlane,
	});
	validateRunId(runId);
	params.run = runId;

	const run = getRunV1(db, runId);
	// Phase 3b: re-anchor log path to controlPlaneRoot/stateDir
	const stateDir = controlPlane?.stateDir ?? ".5x";
	const logDir = controlPlaneStatePath(
		projectRoot,
		stateDir,
		join("logs", runId),
	);

	if (!run) {
		if (existsSync(logDir)) {
			process.stderr.write(
				`[watch] Warning: run '${runId}' not found in DB, but log directory exists. Proceeding.\n`,
			);
		} else {
			outputError(
				"RUN_NOT_FOUND",
				`Run '${runId}' not found (no DB entry and no log directory)`,
			);
		}
	}

	// Phase 3 fix: validate run-scoped context via shared resolver to honor
	// the fail-closed worktree contract. Watching logs from a run with a
	// missing worktree is misleading — fail with WORKTREE_MISSING.
	if (run) {
		const controlPlaneRoot = controlPlane?.controlPlaneRoot;
		if (controlPlaneRoot) {
			const ctxResult = resolveRunExecutionContext(db, runId, {
				controlPlaneRoot,
				explicitWorkdir: params.workdir ? resolve(params.workdir) : undefined,
			});
			if (!ctxResult.ok) {
				outputError(ctxResult.error.code, ctxResult.error.message, {
					detail: ctxResult.error.detail,
				});
			}
		}
	}

	// Ensure log dir exists with restricted permissions (run may have been init'd but no invoke yet)
	mkdirSync(logDir, { recursive: true, mode: 0o700 });

	// Warn if an existing log dir has overly-permissive mode (e.g., manually created without 0o700).
	// Unix stat bits are not meaningful for this check on Windows.
	if (process.platform !== "win32") {
		try {
			const dirMode = statSync(logDir).mode & 0o777;
			if (dirMode & 0o077) {
				process.stderr.write(
					`[watch] Warning: log directory has mode ${dirMode.toString(8).padStart(3, "0")} (group/other access); expected 700\n`,
				);
			}
		} catch {
			// stat failure is non-fatal — proceed
		}
	}

	// Set up abort on SIGINT
	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.on("SIGINT", onSigint);

	const tailer = new NdjsonTailer({
		dir: logDir,
		signal: controller.signal,
		startAtEnd: params.noReplay,
		pollInterval: params.pollInterval,
	});

	const humanReadable = params.humanReadable ?? false;
	const showReasoning = params.showReasoning ?? false;

	try {
		if (humanReadable) {
			await watchHumanReadable(tailer, showReasoning);
		} else {
			await watchNdjson(tailer);
		}
	} catch (err) {
		// Unexpected streaming error — emit to stderr (not stdout) and abort cleanly.
		// This prevents bin.ts from writing a JSON error envelope into the middle of
		// a NDJSON or human-readable stdout stream.
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(`[watch] Error: ${msg}\n`);
		process.exitCode = 1;
		controller.abort();
	} finally {
		process.off("SIGINT", onSigint);
		tailer.destroy();
	}
}

/**
 * Default mode: output raw NDJSON lines with a `source` field to stdout.
 */
async function watchNdjson(tailer: NdjsonTailer): Promise<void> {
	for await (const { file, entry } of tailer) {
		const line = JSON.stringify({ source: file, ...entry });
		process.stdout.write(`${line}\n`);
	}
}

/**
 * Human-readable mode: render events through StreamWriter with label headers.
 */
async function watchHumanReadable(
	tailer: NdjsonTailer,
	showReasoning: boolean,
): Promise<void> {
	const writer = new StreamWriter({
		writer: (s) => process.stdout.write(s),
	});
	const labels = new Map<string, string>();
	let currentFile: string | null = null;

	try {
		for await (const { file, entry } of tailer) {
			const type = entry.type as string;

			// session_start: update label, render header, don't pass to StreamWriter
			if (type === "session_start") {
				const role = entry.role as string;
				const phase = entry.phase_number as string | undefined;
				const label = phase ? `[${role}-phase-${phase}]` : `[${role}]`;
				labels.set(file, label);

				// Print label header immediately
				writer.endBlock();
				writer.writeLine(label);
				currentFile = file;
				continue;
			}

			// On file switch, flush and print label header
			if (file !== currentFile) {
				writer.endBlock();
				const label = labels.get(file) ?? `[${file.replace(".ndjson", "")}]`;
				writer.writeLine(label);
				currentFile = file;
			}

			// Route to StreamWriter — reconstruct AgentEvent from entry
			const event = entryToAgentEvent(entry);
			if (event) {
				writer.writeEvent(event, { showReasoning });
			}
		}
	} finally {
		writer.destroy();
	}
}

/**
 * Best-effort conversion from a parsed log entry to AgentEvent.
 * Returns null for unrecognized types, malformed entries, or legacy log shapes.
 * Never throws — treats bad data as skip-worthy.
 */
function entryToAgentEvent(entry: Record<string, unknown>): AgentEvent | null {
	try {
		const type = entry.type;
		if (typeof type !== "string") return null;

		switch (type) {
			case "text":
				return typeof entry.delta === "string"
					? { type: "text", delta: entry.delta }
					: null;
			case "reasoning":
				return typeof entry.delta === "string"
					? { type: "reasoning", delta: entry.delta }
					: null;
			case "tool_start":
				return typeof entry.tool === "string"
					? {
							type: "tool_start",
							tool: entry.tool,
							input_summary:
								typeof entry.input_summary === "string"
									? entry.input_summary
									: "",
						}
					: null;
			case "tool_end":
				return typeof entry.tool === "string"
					? {
							type: "tool_end",
							tool: entry.tool,
							output: typeof entry.output === "string" ? entry.output : "",
							...(typeof entry.error === "boolean"
								? { error: entry.error }
								: {}),
						}
					: null;
			case "error":
				return typeof entry.message === "string"
					? { type: "error", message: entry.message }
					: null;
			case "usage": {
				const tokens = entry.tokens;
				if (
					typeof tokens !== "object" ||
					tokens === null ||
					typeof (tokens as Record<string, unknown>).in !== "number" ||
					typeof (tokens as Record<string, unknown>).out !== "number"
				) {
					return null;
				}
				return {
					type: "usage",
					tokens: tokens as { in: number; out: number },
					...(typeof entry.costUsd === "number"
						? { costUsd: entry.costUsd }
						: {}),
				};
			}
			case "done":
				return null;
			default:
				return null;
		}
	} catch {
		// Defensive: if any property access throws (e.g., proxy objects), skip
		return null;
	}
}
