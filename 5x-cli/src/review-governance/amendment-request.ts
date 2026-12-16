/**
 * Operator-requested plan amendments.
 *
 * A reviewer opens the amendment path by returning a `plan_defect`. An operator
 * can reach the same conclusion about a finding the reviewer kept as an
 * implementation or scope finding: the right correction is to the plan, not
 * the code. This module records that request and overlays it on the source
 * observation as a `plan_amendment` gate cause. The observation itself is the
 * reviewer's record and is never rewritten.
 *
 * Only the entry changes. The gate still offers `authorize_amendment` with a
 * structured scope, the plan reviewer still assesses the exact amended hash,
 * and registration still requires the coupled human and approval steps.
 */

import { createReviewBudgetId } from "../control-plane/ids.js";
import type { RecordStore } from "../control-plane/record-store.js";
import type { VerdictItem } from "../protocol.js";
import type {
	ImplementationObservationGateCause,
	ImplementationReviewObservationPayload,
} from "../review-budget/record-lines.js";
import { fingerprintImplementationVerdictItem } from "./fingerprint.js";

export const AMENDMENT_REQUEST_VERSION = 1 as const;

export interface ImplementationAmendmentRequestPayload {
	kind: "implementation-amendment-request";
	version: typeof AMENDMENT_REQUEST_VERSION;
	requestId: string;
	bindingId: string;
	phase: string;
	observationId: string;
	findingId: string;
	fingerprint: string;
	rationale: string;
	createdAt: string;
}

/** One request per finding on one observation. A retry returns the stored line. */
export function amendmentRequestKey(
	observationId: string,
	findingId: string,
): string {
	return `decision:amendment-request:${observationId}:${findingId}`;
}

const REQUESTABLE_SCOPE_CLASSES = new Set([
	"implementation_defect",
	"plan_defect",
	"scope_expansion",
]);

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function decodeAmendmentRequestPayload(
	value: unknown,
): ImplementationAmendmentRequestPayload {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new TypeError("amendment request must be an object");
	const raw = value as Record<string, unknown>;
	if (raw.kind !== "implementation-amendment-request")
		throw new TypeError("not an amendment request");
	if (raw.version !== AMENDMENT_REQUEST_VERSION)
		throw new TypeError("unsupported amendment request version");
	for (const field of [
		"requestId",
		"bindingId",
		"phase",
		"observationId",
		"findingId",
		"fingerprint",
		"rationale",
		"createdAt",
	] as const) {
		if (!nonEmptyString(raw[field]))
			throw new TypeError(
				`amendment request ${field} must be a nonempty string`,
			);
	}
	return {
		kind: "implementation-amendment-request",
		version: AMENDMENT_REQUEST_VERSION,
		requestId: raw.requestId as string,
		bindingId: raw.bindingId as string,
		phase: raw.phase as string,
		observationId: raw.observationId as string,
		findingId: raw.findingId as string,
		fingerprint: raw.fingerprint as string,
		rationale: raw.rationale as string,
		createdAt: raw.createdAt as string,
	};
}

/** Recorded requests in insertion order. Malformed lines are skipped. */
export function listAmendmentRequests(
	recordStore: RecordStore,
	runId: string,
): ImplementationAmendmentRequestPayload[] {
	const requests: ImplementationAmendmentRequestPayload[] = [];
	for (const line of recordStore.listLines(runId, "decisions")) {
		const raw = line.payload as { kind?: unknown } | null;
		if (raw?.kind !== "implementation-amendment-request") continue;
		try {
			const request = decodeAmendmentRequestPayload(raw);
			if (
				line.idempotencyKey !==
				amendmentRequestKey(request.observationId, request.findingId)
			)
				continue;
			requests.push(request);
		} catch {
			// A malformed request opens nothing.
		}
	}
	return requests;
}

/**
 * The observation's gate causes with recorded requests applied. A requested
 * finding becomes a `plan_amendment` cause: an existing `semantic_human` cause
 * for it is replaced, and a finding without a cause gains one. A request whose
 * fingerprint no longer matches the observation's finding is ignored.
 */
export function applyAmendmentRequests(
	observation: ImplementationReviewObservationPayload,
	requests: readonly ImplementationAmendmentRequestPayload[],
): ImplementationObservationGateCause[] {
	const applicable = requests.filter(
		(request) =>
			request.observationId === observation.id &&
			request.bindingId === observation.bindingId &&
			request.phase === observation.phase &&
			findingFingerprint(observation, request.findingId) ===
				request.fingerprint,
	);
	if (applicable.length === 0) return observation.gateCauses;
	const requested = new Map(
		applicable.map((request) => [request.findingId, request.fingerprint]),
	);
	const causes: ImplementationObservationGateCause[] = [];
	const covered = new Set<string>();
	for (const cause of observation.gateCauses) {
		if (
			cause.kind === "semantic_human" &&
			requested.get(cause.findingId) === cause.fingerprint
		) {
			causes.push({
				kind: "plan_amendment",
				findingId: cause.findingId,
				fingerprint: cause.fingerprint,
			});
			covered.add(cause.findingId);
			continue;
		}
		if ("findingId" in cause && requested.has(cause.findingId))
			covered.add(cause.findingId);
		causes.push(cause);
	}
	for (const request of applicable) {
		if (covered.has(request.findingId)) continue;
		covered.add(request.findingId);
		causes.push({
			kind: "plan_amendment",
			findingId: request.findingId,
			fingerprint: request.fingerprint,
		});
	}
	return causes;
}

/** Gate causes that govern routing for this observation. */
export function effectiveObservationGateCauses(
	recordStore: RecordStore,
	runId: string,
	observation: ImplementationReviewObservationPayload,
): ImplementationObservationGateCause[] {
	return applyAmendmentRequests(
		observation,
		listAmendmentRequests(recordStore, runId),
	);
}

/** Observations with their effective gate causes, for scope validation. */
export function withEffectiveGateCauses(
	recordStore: RecordStore,
	runId: string,
	observations: readonly ImplementationReviewObservationPayload[],
): ImplementationReviewObservationPayload[] {
	const requests = listAmendmentRequests(recordStore, runId);
	if (requests.length === 0) return [...observations];
	return observations.map((observation) => {
		const gateCauses = applyAmendmentRequests(observation, requests);
		return gateCauses === observation.gateCauses
			? observation
			: { ...observation, gateCauses };
	});
}

function findingFingerprint(
	observation: ImplementationReviewObservationPayload,
	findingId: string,
): string | null {
	for (const cause of observation.gateCauses) {
		if ("findingId" in cause && cause.findingId === findingId)
			return cause.fingerprint;
	}
	const item = observation.originalVerdict.items.find(
		(entry) => entry.id === findingId,
	);
	if (!item) return null;
	try {
		return fingerprintImplementationVerdictItem(
			item as VerdictItem,
			observation.phase,
		);
	} catch {
		return null;
	}
}

export type PrepareAmendmentRequestResult =
	| { ok: true; request: ImplementationAmendmentRequestPayload }
	| { ok: false; code: string; message: string };

/**
 * Validate a request against the phase's governing observation. The caller
 * supplies that observation, so an invalidated or superseded review cannot be
 * targeted.
 */
export function prepareAmendmentRequest(input: {
	observation: ImplementationReviewObservationPayload | null;
	phase: string;
	findingId: string;
	rationale: string;
	decidedObservationIds: ReadonlySet<string>;
	now?: () => string;
}): PrepareAmendmentRequestResult {
	const reject = (code: string, message: string) =>
		({ ok: false, code, message }) as const;
	if (!input.rationale.trim())
		return reject("INVALID_ARGS", "--rationale must not be empty");
	const observation = input.observation;
	if (!observation)
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Phase ${input.phase} has no governing implementation review to amend from.`,
		);
	if (input.decidedObservationIds.has(observation.id))
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Review ${observation.id} already has a recorded gate decision. Record a fresh review before requesting an amendment.`,
		);
	const item = observation.originalVerdict.items.find(
		(entry) => entry.id === input.findingId,
	);
	if (!item)
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Finding ${input.findingId} is not on review ${observation.id}.`,
		);
	if (!REQUESTABLE_SCOPE_CLASSES.has(String(item.scopeClass)))
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Finding ${input.findingId} is ${String(item.scopeClass ?? "unclassified")}. Only implementation, plan, and scope findings can be resolved by a plan amendment.`,
		);
	const existing = observation.gateCauses.find(
		(cause) => "findingId" in cause && cause.findingId === input.findingId,
	);
	if (existing?.kind === "critical_safety")
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Finding ${input.findingId} is a critical safety finding. Resolve it through its gate, not a plan amendment.`,
		);
	if (existing?.kind === "plan_amendment")
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Finding ${input.findingId} already opens the amendment gate. Run 5x review gate show --phase ${observation.phase}.`,
		);
	const fingerprint = findingFingerprint(observation, input.findingId);
	if (!fingerprint)
		return reject(
			"AMENDMENT_REQUEST_REJECTED",
			`Finding ${input.findingId} has no stable fingerprint.`,
		);
	return {
		ok: true,
		request: {
			kind: "implementation-amendment-request",
			version: AMENDMENT_REQUEST_VERSION,
			requestId: createReviewBudgetId(),
			bindingId: observation.bindingId,
			phase: observation.phase,
			observationId: observation.id,
			findingId: input.findingId,
			fingerprint,
			rationale: input.rationale.trim(),
			createdAt: (input.now ?? (() => new Date().toISOString()))(),
		},
	};
}
