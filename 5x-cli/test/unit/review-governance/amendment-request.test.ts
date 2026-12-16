import { describe, expect, test } from "bun:test";
import { requestImplementationAmendment } from "../../../src/commands/review-decision.handler.js";
import type { VerdictItem } from "../../../src/protocol.js";
import type { ImplementationReviewObservationPayload } from "../../../src/review-budget/record-lines.js";
import {
	applyAmendmentRequests,
	type ImplementationAmendmentRequestPayload,
	prepareAmendmentRequest,
} from "../../../src/review-governance/amendment-request.js";
import { fingerprintImplementationVerdictItem } from "../../../src/review-governance/fingerprint.js";
import {
	allowedImplementationChoices,
	deriveOpenImplementationGate,
} from "../../../src/review-governance/store.js";
import { seedImplementationAmendmentObservation } from "../commands/amendment-test-helpers.js";
import { makeBudgetContext } from "../commands/review-budget-test-helpers.js";

function item(id: string, overrides: Partial<VerdictItem> = {}): VerdictItem {
	return {
		id,
		title: id,
		action: "auto_fix",
		reason: "reason",
		priority: "P1",
		scopeClass: "implementation_defect",
		planWorkItemIds: ["W1"],
		effortDelta: 1,
		architectureDelta: 0,
		estimateConfidence: "high",
		failure: "failure",
		lowestCostCorrection: "correction",
		...overrides,
	};
}

function observation(
	items: VerdictItem[],
	gateCauses: ImplementationReviewObservationPayload["gateCauses"] = [],
): ImplementationReviewObservationPayload {
	return {
		kind: "implementation-review",
		version: 1,
		id: "obs-1",
		runId: "run1",
		stepKey: { stepName: "reviewer:impl", phase: "2", iteration: 0 },
		bindingId: "binding-1",
		contextId: "ctx-1",
		domain: "implementation",
		phase: "2",
		originalVerdict: { readiness: "not_ready", items },
		outcomes: [],
		route: "author_revision",
		nextAction: "author_revision",
		diagnostics: [],
		claimObservations: [],
		gateCauses,
		telemetry: {
			reviewCycles: 1,
			fixCycles: 0,
			reviewOriginatedCommits: 0,
			qualityReruns: 0,
			classCounts: {
				implementation_defect: items.length,
				plan_defect: 0,
				scope_expansion: 0,
				pre_existing: 0,
			},
			planAmendments: 0,
			addedPaths: [],
			boundaryInventory: [],
			effortVariance: 0,
			architectureVariance: 0,
		},
		budgetInvariant: { W: 2, R: 0, B: 4, D: 0 },
		completionAuthorized: false,
		createdAt: "2026-12-16T00:00:00.000Z",
	};
}

function request(
	findingId: string,
	fingerprint: string,
	overrides: Partial<ImplementationAmendmentRequestPayload> = {},
): ImplementationAmendmentRequestPayload {
	return {
		kind: "implementation-amendment-request",
		version: 1,
		requestId: `req-${findingId}`,
		bindingId: "binding-1",
		phase: "2",
		observationId: "obs-1",
		findingId,
		fingerprint,
		rationale: "Operator decision",
		createdAt: "2026-12-16T00:00:01.000Z",
		...overrides,
	};
}

describe("applyAmendmentRequests", () => {
	const a = item("A");
	const b = item("B", { action: "human_required" });
	const fa = fingerprintImplementationVerdictItem(a, "2");
	const fb = fingerprintImplementationVerdictItem(b, "2");

	test("adds a plan_amendment cause for a finding without one", () => {
		const obs = observation([a]);
		expect(applyAmendmentRequests(obs, [request("A", fa)])).toEqual([
			{ kind: "plan_amendment", findingId: "A", fingerprint: fa },
		]);
		expect(obs.gateCauses).toEqual([]);
	});

	test("replaces a semantic_human cause and keeps unrelated causes", () => {
		const obs = observation(
			[a, b],
			[
				{ kind: "semantic_human", findingId: "B", fingerprint: fb },
				{ kind: "credit_unreconciled", claimIds: ["C1"] },
			],
		);
		const causes = applyAmendmentRequests(obs, [request("B", fb)]);
		expect(causes).toEqual([
			{ kind: "plan_amendment", findingId: "B", fingerprint: fb },
			{ kind: "credit_unreconciled", claimIds: ["C1"] },
		]);
		expect(allowedImplementationChoices(causes)).toContain(
			"authorize_amendment",
		);
	});

	test("ignores requests for another review or a changed finding", () => {
		const obs = observation([a]);
		expect(
			applyAmendmentRequests(obs, [
				request("A", fa, { observationId: "obs-other" }),
				request("A", "sha256:stale"),
				request("A", fa, { bindingId: "binding-other" }),
			]),
		).toBe(obs.gateCauses);
	});
});

describe("prepareAmendmentRequest", () => {
	const base = {
		phase: "2",
		rationale: "Operator decision",
		decidedObservationIds: new Set<string>(),
		now: () => "2026-12-16T00:00:02.000Z",
	};

	test("accepts an implementation finding", () => {
		const a = item("A");
		const result = prepareAmendmentRequest({
			...base,
			observation: observation([a]),
			findingId: "A",
		});
		expect(result).toMatchObject({
			ok: true,
			request: {
				observationId: "obs-1",
				bindingId: "binding-1",
				phase: "2",
				findingId: "A",
				fingerprint: fingerprintImplementationVerdictItem(a, "2"),
				rationale: "Operator decision",
				createdAt: "2026-12-16T00:00:02.000Z",
			},
		});
	});

	const rejected: Array<
		[string, Parameters<typeof prepareAmendmentRequest>[0]]
	> = [
		[
			"an empty rationale",
			{
				...base,
				rationale: "  ",
				observation: observation([item("A")]),
				findingId: "A",
			},
		],
		[
			"a phase with no governing review",
			{ ...base, observation: null, findingId: "A" },
		],
		[
			"a review that already has a gate decision",
			{
				...base,
				decidedObservationIds: new Set(["obs-1"]),
				observation: observation([item("A")]),
				findingId: "A",
			},
		],
		[
			"an unknown finding",
			{ ...base, observation: observation([item("A")]), findingId: "Z" },
		],
		[
			"a pre-existing finding",
			{
				...base,
				observation: observation([item("A", { scopeClass: "pre_existing" })]),
				findingId: "A",
			},
		],
		[
			"a critical safety finding",
			{
				...base,
				observation: observation(
					[item("A")],
					[
						{
							kind: "critical_safety",
							findingId: "A",
							fingerprint: fingerprintImplementationVerdictItem(item("A"), "2"),
						},
					],
				),
				findingId: "A",
			},
		],
		[
			"a finding that already opens the amendment gate",
			{
				...base,
				observation: observation(
					[item("A")],
					[
						{
							kind: "plan_amendment",
							findingId: "A",
							fingerprint: fingerprintImplementationVerdictItem(item("A"), "2"),
						},
					],
				),
				findingId: "A",
			},
		],
	];
	for (const [label, input] of rejected) {
		test(`rejects ${label}`, () => {
			expect(prepareAmendmentRequest(input).ok).toBe(false);
		});
	}
});

describe("enforced gate derivation", () => {
	test("a request opens an enforced gate that offers authorize_amendment", async () => {
		const ctx = makeBudgetContext({ mode: "enforced" });
		try {
			const { fingerprint } = seedImplementationAmendmentObservation(ctx, {
				runId: "run1",
				priorCommit: "a".repeat(40),
				authorCommit: "b".repeat(40),
				mode: "enforced",
				planCause: false,
			});
			expect(deriveOpenImplementationGate(ctx.recordStore, "run1", "2")).toBe(
				null,
			);
			const requested = await requestImplementationAmendment(
				{
					runId: "run1",
					phase: "2",
					findingId: "R1",
					rationale: "Operator decision",
				},
				ctx,
			);
			const gate = deriveOpenImplementationGate(ctx.recordStore, "run1", "2");
			expect(gate?.gateId).toBe(requested.gateId as string);
			expect(gate?.causes).toEqual([
				{ kind: "plan_amendment", findingId: "R1", fingerprint },
			]);
			expect(allowedImplementationChoices(gate?.causes ?? [])).toEqual([
				"authorize_amendment",
				"defer_accept_risk",
				"accept_with_restriction",
				"abort",
			]);
		} finally {
			ctx.db.close();
		}
	});
});
