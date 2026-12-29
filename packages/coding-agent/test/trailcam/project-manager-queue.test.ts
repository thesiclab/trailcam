import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import {
	type ProjectRequestInput,
	type ProjectSession,
	type ProjectStepInput,
	ProjectStore,
} from "../../src/trailcam/project-manager/store";

const trigger = { event: "Read the original result", checkAt: "2030-01-01T00:00:00.000Z" };
const proofTarget = { resource: "desktop/specialists", revision: "head-a" };
const request = (id: string, overrides: Partial<ProjectRequestInput> = {}): ProjectRequestInput => ({
	id,
	title: `Request ${id}`,
	outcome: "Verify the requested behavior",
	exclusions: ["No unrelated rollout"],
	decisionMaker: "Operator",
	dependencies: [],
	criteria: [
		{
			id: "works",
			description: "Works in the desktop app",
			proof: { description: "App observation", source: "desktop", target: proofTarget },
		},
	],
	owner: "Coordinator",
	trigger,
	...overrides,
});
const step = (id: string, fields: Partial<ProjectStepInput> = {}): ProjectStepInput => ({
	id,
	kind: "verify",
	target: proofTarget,
	owner: "Verifier",
	trigger,
	proof: "Check the exact surface or original run",
	failure: "Diagnose the failure on the original run",
	...fields,
});

async function plan(session: ProjectSession, requestId: string, input: ProjectStepInput, grant = false): Promise<void> {
	await session.apply({ type: "plan", requestId, step: input });
	if (grant) await session.operator({ type: "grant", requestId, stepId: input.id });
}

async function proveDesktop(session: ProjectSession, requestId: string, stepId: string, revision = "head-a") {
	await session.observe({
		id: `desktop-${revision}`,
		requestId,
		stepId,
		source: "desktop",
		target: { resource: proofTarget.resource, revision },
		reference: `native-log-${revision}`,
		summary: "Verified all specialists in the desktop app",
		outcome: "succeeded",
		criteria: ["works"],
	});
}

let temp: TempDir;
let profile: string;
let store: ProjectStore;
let sessions: ProjectSession[];

function open(storeInstance = store): ProjectSession {
	const session = storeInstance.openSession();
	sessions.push(session);
	return session;
}

beforeEach(() => {
	temp = TempDir.createSync("project-manager-queue-");
	profile = fs.realpathSync(temp.path());
	store = new ProjectStore(profile);
	sessions = [];
});

afterEach(() => {
	for (const session of sessions) session.close();
	temp.removeSync();
});

describe("private Project Manager queue", () => {
	it("shares explicit priorities and holds across sessions and respects request dependencies", async () => {
		const session = open();
		const otherStore = new ProjectStore(profile);
		const other = open(otherStore);
		await session.apply({ type: "create", request: request("viewer") });
		await session.apply({ type: "create", request: request("spec") });
		await session.apply({ type: "create", request: request("dependent", { dependencies: ["spec"] }) });
		await expect(plan(session, "spec", step("build", { kind: "build" }))).rejects.toThrow(
			"outside this request's scope",
		);
		await plan(session, "viewer", step("review-viewer", { kind: "spec" }), true);
		await plan(session, "spec", step("write-spec", { kind: "spec" }), true);
		await plan(session, "dependent", step("follow-on", { kind: "spec" }), true);
		await other.operator({ type: "prioritize", requestId: "spec", before: "viewer" });
		expect((await store.snapshot()).requests.map(item => item.id)).toEqual(["spec", "viewer", "dependent"]);
		await expect(session.reserve({ requestId: "viewer", stepId: "review-viewer" })).rejects.toThrow(
			"Higher-priority request spec",
		);
		await expect(other.reserve({ requestId: "dependent", stepId: "follow-on" })).rejects.toThrow(
			"Waiting for request spec",
		);

		await other.operator({ type: "focus", requestIds: ["spec", "dependent"] });
		const spec = await session.reserve({ requestId: "spec", stepId: "write-spec" });
		await session.dispatch(spec, () => ({ reference: "native-log-head-a" }));
		await proveDesktop(other, "spec", "write-spec");
		await session.apply({ type: "complete", requestId: "spec", reason: "Requested spec proof verified" });
		await expect(session.reserve({ requestId: "viewer", stepId: "review-viewer" })).rejects.toThrow("held");
		expect(await other.ready()).toEqual([{ requestId: "dependent", stepId: "follow-on" }]);
		await other.operator({ type: "focus" });
		const viewer = await session.reserve({ requestId: "viewer", stepId: "review-viewer" });
		await other.operator({ type: "hold", requestId: "viewer", reason: "Wait for operator" });
		let launches = 0;
		await expect(session.dispatch(viewer, () => ({ reference: `${++launches}` }))).rejects.toThrow("held");
		await other.operator({ type: "cancel", requestId: "viewer", reason: "No longer requested" });
		await expect(session.dispatch(viewer, () => ({ reference: `${++launches}` }))).rejects.toThrow("reservation");
		expect(launches).toBe(0);
		expect((await otherStore.snapshot()).requests.find(item => item.id === "viewer")?.status).toBe("canceled");
	});

	it("records two independent returns while closed without granting or advancing work", async () => {
		const session = open();
		const feeder = new ProjectStore(profile);
		const head = { resource: "example.invalid/repo/pull/1", revision: "head-a" };
		for (const id of ["first", "second"]) {
			await session.apply({ type: "create", request: request(id, { allowedKinds: ["build", "merge"] }) });
			await plan(session, id, step("build", { kind: "build", target: { resource: `${id}-repo` } }), true);
			await plan(
				session,
				id,
				step("merge", {
					kind: "merge",
					mergeBase: "main",
					target: { ...head, resource: `${head.resource}/${id}` },
					requires: ["build"],
				}),
				id === "first",
			);
			const reservation = await session.reserve({ requestId: id, stepId: "build" });
			await session.dispatch(reservation, () => ({ reference: `${id}-worker` }));
		}
		session.close();
		for (const id of ["first", "second"]) {
			const event = {
				id: `finished-${id}`,
				requestId: id,
				stepId: "build",
				source: "collector",
				reference: `${id}-worker`,
				summary: "Worker reports completion",
			};
			expect(await feeder.recordEvent(event)).toBe(true);
			expect(await feeder.recordEvent(event)).toBe(false);
		}
		const closed = await feeder.snapshot();
		expect(closed.events.map(event => event.id)).toEqual(["finished-first", "finished-second"]);
		expect(closed.requests.map(item => item.steps.map(entry => entry.state))).toEqual([
			["running", "planned"],
			["running", "planned"],
		]);

		const interactive = open(feeder);
		const peer = open();
		for (const event of closed.events) {
			const observation = {
				id: `verified-${event.id}`,
				eventId: event.id,
				requestId: event.requestId,
				stepId: event.stepId,
				target: { resource: `${event.requestId}-repo` },
				source: "crew",
				reference: event.reference,
				summary: "Original worker result independently verified",
				outcome: "succeeded" as const,
			};
			expect(await interactive.observe(observation)).toBe(true);
			expect(await peer.observe(observation)).toBe(false);
			expect(await feeder.recordEvent(event)).toBe(false);
			const stale = { ...event, id: `late-${event.id}`, summary: "An earlier read still shows the worker running" };
			await feeder.recordEvent(stale);
			expect(
				await peer.observe({
					...observation,
					id: `late-${observation.id}`,
					eventId: stale.id,
					outcome: "running",
					summary: stale.summary,
				}),
			).toBe(false);
			expect((await store.snapshot()).requests.find(item => item.id === event.requestId)?.steps[0]?.state).toBe(
				"succeeded",
			);
		}
		expect((await store.snapshot()).events).toEqual([]);
		await expect(peer.reserve({ requestId: "second", stepId: "merge" })).rejects.toThrow("not authorized");
		const attempts = await Promise.allSettled(
			[interactive, peer].map(current => current.reserve({ requestId: "first", stepId: "merge" })),
		);
		expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
	});

	it("records operator-performed actions against an exact grant without launching them", async () => {
		const session = open();
		const target = { resource: "manual/rollout" };
		await session.apply({
			type: "create",
			request: request("manual", {
				allowedKinds: ["live"],
				criteria: [
					{
						id: "rolled-out",
						description: "Works on the requested deployment",
						proof: { description: "Operator-verified deployment", source: "manual", target },
					},
				],
			}),
		});
		await plan(session, "manual", step("rollout", { kind: "live", target }));
		const address = { requestId: "manual", stepId: "rollout" };
		const observation = {
			...address,
			target,
			id: "manual-proof",
			source: "manual",
			reference: "operator-verification",
			summary: "Operator verified the requested live action",
			outcome: "succeeded" as const,
			criteria: ["rolled-out"],
		};
		await expect(session.observe(observation)).rejects.toThrow("not authorized");
		await session.operator({ type: "grant", ...address });
		await expect(session.observe({ ...observation, source: "collector" })).rejects.toThrow(
			"Cannot observe a planned step",
		);
		await session.observe(observation);
		await expect(session.reserve(address)).rejects.toThrow("succeeded");
		await session.apply({ type: "complete", requestId: "manual", reason: "Operator verified live action" });
		expect((await store.snapshot()).requests[0]?.criteria[0]?.evidence?.reference).toBe("operator-verification");
	});

	it("does not equate acceptance, a wrong surface or a stale head with proof of done", async () => {
		const session = open();
		await session.apply({ type: "create", request: request("delivery", { allowedKinds: ["verify", "close"] }) });
		await plan(session, "delivery", step("verify-a"));
		await plan(session, "delivery", step("close-a", { kind: "close" }), true);
		const closeOut = () => session.reserve({ requestId: "delivery", stepId: "close-a" });
		await expect(
			session.observe({
				id: "other-client",
				requestId: "delivery",
				stepId: "verify-a",
				source: "separate-client",
				target: proofTarget,
				reference: "separate-client-log",
				summary: "The separate client can chat",
				outcome: "succeeded",
				criteria: ["works"],
			}),
		).rejects.toThrow("does not satisfy proof");
		await expect(closeOut()).rejects.toThrow("Missing verified proof: works");
		await proveDesktop(session, "delivery", "verify-a");
		const oldClose = await closeOut();
		await session.updateTarget({ requestId: "delivery", target: { ...proofTarget, revision: "head-b" } });
		await expect(
			session.dispatch(oldClose, () => {
				throw new Error("Must not dispatch");
			}),
		).rejects.toThrow("reservation");
		await expect(session.apply({ type: "complete", requestId: "delivery", reason: "Old proof" })).rejects.toThrow(
			"Missing verified proof",
		);
		await plan(
			session,
			"delivery",
			step("verify-b", { target: { ...proofTarget, revision: "head-b" }, supersedes: "verify-a" }),
		);
		await plan(
			session,
			"delivery",
			step("close-b", { kind: "close", target: { ...proofTarget, revision: "head-b" }, supersedes: "close-a" }),
		);
		await proveDesktop(session, "delivery", "verify-b", "head-b");
		const address = { requestId: "delivery", stepId: "close-b" };
		await expect(session.reserve(address)).rejects.toThrow("not authorized");
		await session.operator({ type: "grant", ...address });
		const reservation = await session.reserve(address);
		await session.dispatch(reservation, () => ({ reference: "close-run" }));
		await expect(
			session.apply({ type: "complete", requestId: "delivery", reason: "Launch accepted" }),
		).rejects.toThrow("Unresolved steps");
		await session.observe({
			...address,
			id: "close-finished",
			source: "ticket",
			target: { ...proofTarget, revision: "head-b" },
			reference: "close-run",
			summary: "Requested ticket close confirmed",
			outcome: "succeeded",
		});
		await session.apply({ type: "complete", requestId: "delivery", reason: "Current proof and close verified" });
		expect((await store.snapshot()).requests[0]?.status).toBe("completed");
	});

	it("rejects old target and evidence writes after another terminal verifies a newer head", async () => {
		const session = open();
		const peer = open(new ProjectStore(profile));
		const requestId = "fresh";
		await session.apply({ type: "create", request: request(requestId) });
		const old = (await store.snapshot()).revision;
		const target = { ...proofTarget, revision: "head-c" };
		await peer.updateTarget({ requestId, target }, old);
		await plan(peer, requestId, step("verify-c", { target }), true);
		await proveDesktop(peer, requestId, "verify-c", target.revision);
		await expect(session.updateTarget({ requestId, target: { ...target, revision: "head-b" } }, old)).rejects.toThrow(
			"queue changed",
		);
		await expect(
			session.observe(
				{
					id: "out-of-order-read",
					requestId,
					stepId: "verify-c",
					target,
					source: "desktop",
					reference: "native-log-head-c",
					summary: "An obsolete read of the same target",
					outcome: "succeeded",
					criteria: ["works"],
				},
				old,
			),
		).rejects.toThrow("queue changed");
		const complete = { type: "complete", requestId, reason: "Fresh proof" } as const;
		await expect(session.apply(complete, old)).rejects.toThrow("queue changed");
		const fresh = await store.snapshot();
		expect(fresh.requests[0]).toMatchObject({
			currentTargets: [target],
			criteria: [{ evidence: { target, summary: "Verified all specialists in the desktop app" } }],
		});
		expect(fresh.requests[0].grants[0].revokedAt).toBeUndefined();
		await session.apply(complete, fresh.revision);
	});

	it("does not commit part of an invalid batch of grants or revocations", async () => {
		const session = open();
		const peer = open(new ProjectStore(profile));
		const requestId = "batch";
		await session.apply({ type: "create", request: request(requestId) });
		await plan(session, requestId, step("first"));
		await plan(session, requestId, step("later", { target: { resource: "other-check" } }));
		const first = { type: "grant", requestId, stepId: "first" } as const;
		const later = { type: "grant", requestId, stepId: "later" } as const;
		const revision = (await store.snapshot()).revision;
		await expect(session.operator([first, { ...first, stepId: "missing" }], revision)).rejects.toThrow(
			"Unknown project step",
		);
		expect(await peer.ready()).toEqual([]);
		await session.operator([first, later], revision);
		await expect(
			session.operator([
				{ ...first, type: "revoke" },
				{ ...first, type: "revoke", stepId: "missing" },
				{ ...later, type: "revoke" },
			]),
		).rejects.toThrow("Unknown project step");
		expect(await peer.ready()).toEqual([
			{ requestId, stepId: "first" },
			{ requestId, stepId: "later" },
		]);
	});

	it("guards the start of external work without holding the lock for its result", async () => {
		const session = open();
		const peer = open(new ProjectStore(profile));
		const requestId = "board";
		await session.apply({ type: "create", request: request(requestId) });
		const before = (await store.snapshot()).revision;
		await peer.operator({ type: "board", requestId, workBoard: { ticket: "ticket-one" } });
		let starts = 0;
		const start = async () => {
			starts++;
			await peer.operator({ type: "board", requestId });
			return "external result";
		};
		await expect(session.withRevision(before, start)).rejects.toThrow("queue changed");
		const current = (await store.snapshot()).revision;
		expect(await session.withRevision(current, start)).toBe("external result");
		expect(starts).toBe(1);
		expect((await store.snapshot()).requests[0].workBoard).toBeUndefined();
	});

	it("replaces obsolete check and review trackers but never an uncertain write", async () => {
		const session = open();
		const requestId = "original";
		const target = { resource: "https://example.invalid/owner/repo/pull/1", revision: "head-a" };
		const next = { ...target, revision: "head-b" };
		const allowedKinds = ["check", "review", "merge"] as const;
		await session.apply({ type: "create", request: request(requestId, { allowedKinds: [...allowedKinds] }) });
		for (const kind of allowedKinds) {
			const input = step(kind, { kind, target, ...(kind === "merge" ? { mergeBase: "main" } : {}) });
			await plan(session, requestId, input, true);
			const reservation = await session.reserve({ requestId, stepId: kind });
			await session.dispatch(reservation, () => ({ reference: `original-${kind}`, unknown: true }));
		}
		await session.updateTarget({ requestId, target: next });
		await plan(session, requestId, step("fresh-check", { kind: "check", target: next, supersedes: "check" }), true);
		await session.reserve({ requestId, stepId: "fresh-check" });
		await expect(
			plan(
				session,
				requestId,
				step("new-merge", { kind: "merge", target: next, mergeBase: "main", supersedes: "merge" }),
			),
		).rejects.toThrow("verify its outcome first");

		const another = "independent";
		await session.apply({ type: "create", request: request(another, { allowedKinds: [...allowedKinds] }) });
		await plan(session, another, step("fresh-review", { kind: "review", target: next }), true);
		await session.reserve({ requestId: another, stepId: "fresh-review" });
		await plan(session, another, step("new-merge", { kind: "merge", target: next, mergeBase: "main" }), true);
		await expect(session.reserve({ requestId: another, stepId: "new-merge" })).rejects.toThrow(
			"already covers this action",
		);
		expect(
			await session.observe({
				id: "stale-check-result",
				requestId,
				stepId: "check",
				target,
				source: "github",
				reference: "original-check",
				summary: "Late result from the old head",
				outcome: "succeeded",
			}),
		).toBe(false);
	});

	it("retracts only a GitHub tracker's own criterion credit when its proof disappears", async () => {
		const session = open();
		const requestId = "reverify";
		const input = request(requestId, { allowedKinds: ["check", "verify"] });
		input.criteria.push({
			id: "ci",
			description: "Required checks pass",
			proof: { description: "GitHub-required checks", source: "github", target: proofTarget, kind: "required-ci" },
		});
		await session.apply({ type: "create", request: input });
		await plan(session, requestId, step("desktop"));
		await proveDesktop(session, requestId, "desktop");
		await plan(session, requestId, step("ci", { kind: "check" }), true);
		const address = { requestId, stepId: "ci" };
		const reference = "github:check-pr";
		await session.dispatch(await session.reserve(address), () => ({ reference }));
		const read = { ...address, target: proofTarget, source: "github", reference };
		await session.observe({
			...read,
			id: "first-check",
			summary: "Required CI passed",
			outcome: "succeeded",
			proof: { kind: "required-ci" },
			observedBase: "main",
		});
		const before = await store.snapshot();
		expect(before.requests[0].steps[1].observedBase).toBe("main");
		await session.observe(
			{ ...read, id: "refresh-check", summary: "Required CI no longer verified", outcome: "unknown", refresh: true },
			before.revision,
		);
		const refreshed = (await store.snapshot()).requests[0];
		expect(refreshed.criteria[0].evidence?.source).toBe("desktop");
		expect(refreshed.criteria[1].evidence).toBeUndefined();
		expect(refreshed.steps[1]).toMatchObject({ state: "unknown", observedBase: "main" });
		expect(refreshed.steps[1].lastVerified).toBeUndefined();
		expect(refreshed.lastVerified?.source).toBe("desktop");
		await expect(session.apply({ type: "complete", requestId, reason: "Stale CI" })).rejects.toThrow(
			"Missing verified proof: ci",
		);
	});

	it("credits native merge proof only for the explicitly recorded destination", async () => {
		const session = open();
		const target = { resource: "https://example.invalid/owner/repo/pull/1", revision: "head-verified" };
		await session.apply({
			type: "create",
			request: request("landing", {
				allowedKinds: ["merge"],
				criteria: [
					{
						id: "landed",
						description: "The intended commit reached the destination",
						proof: {
							description: "Authenticated merge",
							source: "github",
							target,
							kind: "merge-to-base",
							base: "main",
						},
					},
				],
			}),
		});
		await expect(plan(session, "landing", step("no-base", { kind: "merge", target }))).rejects.toThrow(
			"Merge base must be nonempty text",
		);
		await expect(plan(session, "landing", step("blank", { kind: "merge", target, mergeBase: "  " }))).rejects.toThrow(
			"Merge base must be nonempty text",
		);
		await plan(session, "landing", step("merge", { kind: "merge", target, mergeBase: "main" }), true);
		const address = { requestId: "landing", stepId: "merge" };
		const reservation = await session.reserve(address);
		await session.dispatch(reservation, () => ({ reference: "exact-merge" }));
		const observation = {
			...address,
			target,
			id: "native-merge",
			source: "github",
			reference: "exact-merge",
			summary: "Merge observed",
			outcome: "succeeded" as const,
			criteria: ["landed"],
		};
		await expect(session.observe(observation)).rejects.toThrow("does not satisfy proof");
		await expect(
			session.observe({ ...observation, proof: { kind: "merge-to-base", base: "staging" } }),
		).rejects.toThrow("does not satisfy proof");
		await expect(
			session.observe({
				...observation,
				id: "different-base",
				criteria: undefined,
				proof: { kind: "merge-to-base", base: "staging" },
			}),
		).rejects.toThrow("does not satisfy proof");
		expect((await store.snapshot()).requests[0]?.criteria[0]?.evidence).toBeUndefined();
		await session.observe({ ...observation, criteria: undefined, proof: { kind: "merge-to-base", base: "main" } });
		await session.apply({ type: "complete", requestId: "landing", reason: "Merged to the requested base" });
		expect((await store.snapshot()).requests[0]?.criteria[0]?.evidence?.proof).toEqual({
			kind: "merge-to-base",
			base: "main",
		});
	});

	it("budgets five running helpers, freeing a slot for a report that still awaits receipt", async () => {
		const session = open();
		const peer = open(new ProjectStore(profile));
		await session.apply({
			type: "create",
			request: request("helpers", { allowedKinds: ["helper", "panel", "build"] }),
		});
		for (let index = 0; index < 6; index++) {
			await plan(
				session,
				"helpers",
				step(`helper-${index}`, { kind: "helper", target: { resource: `helper-task-${index}` } }),
				true,
			);
		}
		await plan(session, "helpers", step("panel", { kind: "panel" }), true);
		await plan(session, "helpers", step("crew", { kind: "build", target: { resource: "synthetic-repo" } }), true);
		const attempts = await Promise.allSettled(
			Array.from({ length: 6 }, (_, index) =>
				(index % 2 === 0 ? session : peer).reserve({ requestId: "helpers", stepId: `helper-${index}` }),
			),
		);
		const occupied = attempts.filter(attempt => attempt.status === "fulfilled");
		expect(occupied).toHaveLength(5);
		const refusedIndex = attempts.findIndex(attempt => attempt.status === "rejected");
		const refused = { requestId: "helpers", stepId: `helper-${refusedIndex}` };
		await expect(peer.reserve(refused)).rejects.toThrow("All five");
		const freeLanes = await peer.ready();
		expect(freeLanes.map(item => item.stepId)).toEqual(["panel", "crew"]);
		await peer.reserve({ requestId: "helpers", stepId: "panel" });
		await peer.reserve({ requestId: "helpers", stepId: "crew" });
		const finished = occupied[0].value;
		const owner = Number(finished.stepId.split("-")[1]) % 2 === 0 ? session : peer;
		const reference = "native:helper-with-report";
		await owner.dispatch(finished, () => ({ reference }));
		const report = {
			requestId: "helpers",
			stepId: finished.stepId,
			source: "native",
			target: { resource: `helper-task-${finished.stepId.split("-")[1]}` },
			reference,
			summary: "Helper report ready for the named recipient",
		};
		await peer.observe({ ...report, id: "report", outcome: "running", reportReady: true });
		expect(await session.observe({ ...report, id: "late", outcome: "unknown" })).toBe(false);
		await peer.reserve(refused);
		const lookup = async () => (await store.snapshot()).requests[0].steps.find(item => item.id === finished.stepId);
		expect(await lookup()).toMatchObject({ state: "running", reportReady: true });
		const dependent = { requestId: "helpers", stepId: "after-report" };
		await plan(
			peer,
			dependent.requestId,
			step(dependent.stepId, { kind: "panel", target: { resource: "follow-up" }, requires: [finished.stepId] }),
			true,
		);
		await expect(peer.reserve(dependent)).rejects.toThrow(`Waiting for step ${finished.stepId}`);
		await session.observe({ ...report, id: "receipt", outcome: "succeeded", proof: { kind: "helper-receipt" } });
		expect((await lookup())?.reportReady).toBeUndefined();
		await peer.reserve(dependent);
	});

	it("preserves quiet and ambiguous launches rather than duplicating them under a new step ID", async () => {
		const session = open();
		const peer = open(new ProjectStore(profile));
		await session.apply({ type: "create", request: request("restore", { allowedKinds: ["live"] }) });
		const original = step("restore-scratch", {
			kind: "live",
			target: { resource: "backup/scratch" },
			trigger: { event: "Restore result" },
		});
		await plan(session, "restore", original, true);
		const reserved = await session.reserve({ requestId: "restore", stepId: original.id });
		await session.dispatch(reserved, () => ({ reference: "exact-restore-run", unknown: true }));
		const running = (await store.snapshot()).requests[0]?.steps[0];
		expect(running).toMatchObject({ state: "unknown", reference: "exact-restore-run" });
		expect(running?.trigger.checkAt).toBeDefined();
		await expect(peer.reserve(reserved)).rejects.toThrow("unknown");
		await expect(plan(peer, "restore", { ...original, id: "rerun", supersedes: original.id })).rejects.toThrow(
			"verify its outcome first",
		);
		await peer.apply({ type: "create", request: request("second-restore", { allowedKinds: ["live"] }) });
		await plan(peer, "second-restore", { ...original, id: "duplicate", dedupeKey: "another-key" }, true);
		await expect(peer.reserve({ requestId: "second-restore", stepId: "duplicate" })).rejects.toThrow(
			"already covers this action",
		);
	});

	it("releases an unlaunched session reservation but keeps a late accepted reference for verification", async () => {
		const session = open();
		const peerStore = new ProjectStore(profile);
		const peer = open(peerStore);
		await session.apply({ type: "create", request: request("late", { allowedKinds: ["helper", "panel"] }) });
		await plan(session, "late", step("helper", { kind: "helper" }), true);
		await plan(session, "late", step("panel", { kind: "panel" }), true);
		const original = await session.reserve({ requestId: "late", stepId: "helper" });
		const undelivered = await session.reserve({ requestId: "late", stepId: "panel" });
		const initialized = Promise.withResolvers<void>();
		const result = Promise.withResolvers<{ reference: string }>();
		const launch = session.dispatch(original, () => {
			initialized.resolve();
			return result.promise;
		});
		await initialized.promise;
		session.close();
		try {
			await expect(
				session.dispatch(undelivered, () => {
					throw new Error("Must not dispatch");
				}),
			).rejects.toThrow("session is closed");
			expect(await peer.ready()).toEqual([{ requestId: "late", stepId: "panel" }]);
			expect((await peerStore.snapshot()).requests[0]?.steps[0]?.state).toBe("unknown");
		} finally {
			result.resolve({ reference: "late-native-reference" });
			await launch;
		}
		const pending = (await peerStore.snapshot()).events[0];
		expect(pending).toMatchObject({ stepId: "helper", reference: "late-native-reference", source: "launch" });
		await expect(peerStore.recordEvent({ ...pending, id: "fake-launch" })).rejects.toThrow("Reserved source");
		const evidence = {
			requestId: "late",
			stepId: "helper",
			source: "native-helper",
			target: proofTarget,
			reference: pending.reference,
		};
		await peer.observe({
			...evidence,
			id: "pending-helper-verification",
			eventId: pending.id,
			summary: "The exact reference is known but the source is unavailable",
			outcome: "unknown",
		});
		const unresolved = await store.snapshot();
		expect(unresolved.events).toEqual([]);
		expect(unresolved.requests[0].steps[0]).toMatchObject({ state: "unknown", reference: pending.reference });
		await peer.observe({
			...evidence,
			id: "exact-helper-completion",
			summary: "The exact helper completed",
			outcome: "succeeded",
		});
		expect((await store.snapshot()).events).toEqual([]);
	});

	it("routes answers and changed failures without giving authority to either", async () => {
		const session = open();
		await session.apply({ type: "create", request: request("runner", { allowedKinds: ["build", "fix"] }) });
		const build = step("runner-build", { kind: "build", target: { resource: "runner/repo" } });
		await plan(session, "runner", build, true);
		await session.apply({
			type: "ask",
			requestId: "runner",
			question: {
				id: "approve-runner",
				prompt: "Approve this runner?",
				owner: "Builder",
				approval: true,
				blocks: [build.id],
			},
		});
		const address = { requestId: "runner", stepId: build.id };
		await expect(session.reserve(address)).rejects.toThrow("Waiting for an answer");
		await session.operator({
			type: "answer",
			requestId: "runner",
			questionId: "approve-runner",
			answer: "Review later",
		});
		await expect(session.reserve(address)).rejects.toThrow("Builder to receive");
		const ack = { type: "receive-answer", requestId: "runner", questionId: "approve-runner" } as const;
		await session.apply({ ...ack, answer: "Review later" });
		await expect(session.reserve(address)).rejects.toThrow("Approval not given");
		await session.operator({ type: "answer", requestId: "runner", questionId: "approve-runner", answer: "Yes" });
		await expect(session.apply({ ...ack, answer: "Review later" })).rejects.toThrow("Answer changed");
		await expect(session.reserve(address)).rejects.toThrow("Builder to receive");
		await session.apply({ ...ack, answer: "Yes" });
		const ticket = await session.reserve(address);
		await session.dispatch(ticket, () => ({ reference: "runner-build-output" }));
		await session.observe({
			...address,
			id: "dependency-broke",
			source: "crew",
			target: build.target,
			reference: "runner-build-output",
			summary: "A different dependency is not available",
			outcome: "failed",
			owner: "Dependency owner",
			trigger: { event: "Compare the pinned dependency source", checkAt: trigger.checkAt },
		});
		const current = (await store.snapshot()).requests[0];
		expect(current).toMatchObject({
			status: "open",
			owner: "Dependency owner",
			trigger: { event: "Compare the pinned dependency source" },
		});
		expect(current.questions.filter(item => !item.answer)).toEqual([]);
		await plan(session, "runner", { ...build, id: "retry-after-fix", supersedes: build.id });
		await expect(session.reserve({ requestId: "runner", stepId: "retry-after-fix" })).rejects.toThrow(
			"not authorized",
		);
	});

	it("rejects deferred approval after Crew authority is revoked and regranted with a different snapshot", async () => {
		const session = open();
		const operator = open(new ProjectStore(profile));
		await session.apply({ type: "create", request: request("guard", { allowedKinds: ["build"] }) });
		await plan(session, "guard", step("build", { kind: "build", crewSpec: "original-spec" }));
		const address = { requestId: "guard", stepId: "build" };
		await expect(operator.operator({ type: "grant", ...address })).rejects.toThrow("private spec snapshot");
		await operator.operator({ type: "grant", ...address, crewSpecSnapshot: "private-old-spec" });
		const prepared = Promise.withResolvers<void>();
		const approved = Promise.withResolvers<void>();
		let starts = 0;
		const first = await session.reserve(address);
		const launch = session.dispatch(
			first,
			async () => {
				prepared.resolve();
				await approved.promise;
				return session.confirmDispatch(first, () => ({ reference: `worker-${++starts}` }));
			},
			{ deferred: true },
		);
		await prepared.promise;
		try {
			await operator.operator({ type: "revoke", ...address });
			await operator.operator({ type: "grant", ...address, crewSpecSnapshot: "private-new-spec" });
		} finally {
			approved.resolve();
			await expect(launch).rejects.toThrow("reservation is no longer active");
		}
		expect((await store.snapshot()).requests[0]?.steps[0]?.state).toBe("planned");
		expect(starts).toBe(0);

		const declined = await session.reserve(address);
		await session.dispatch(declined, () => ({ notStarted: true }), { deferred: true });
		const accepted = await session.reserve(address);
		const started = Promise.withResolvers<void>();
		const receipt = Promise.withResolvers<{ reference: string }>();
		const pending = session.dispatch(
			accepted,
			async request => {
				expect(request.grants.find(grant => !grant.revokedAt)?.crewSpecSnapshot).toBe("private-new-spec");
				const whenReady = () =>
					session.confirmDispatch(
						accepted,
						() => {
							starts++;
							started.resolve();
							return receipt.promise;
						},
						{ reference: "worker-1" },
					);
				const [first, second] = await Promise.allSettled([whenReady(), whenReady()]);
				if (first.status === "rejected" || second.status === "fulfilled")
					throw new Error("Launch guard was not single-use");
				return first.value;
			},
			{ deferred: true },
		);
		await started.promise;
		try {
			expect(starts).toBe(1);
			expect((await store.snapshot()).requests[0]?.steps[0]).toMatchObject({
				state: "launching",
				reference: "worker-1",
			});
		} finally {
			receipt.resolve({ reference: "worker-1" });
			await pending;
		}
		expect((await store.snapshot()).requests[0]?.steps[0]).toMatchObject({ state: "running", reference: "worker-1" });
	});

	it("wakes a separate store for new events and keeps its data private", async () => {
		const session = open();
		await session.apply({ type: "create", request: request("watch") });
		await plan(session, "watch", step("check"));
		const wake = Promise.withResolvers<void>();
		const unsubscribe = store.subscribe(wake.resolve);
		try {
			await new ProjectStore(profile).recordEvent({
				id: "one",
				requestId: "watch",
				stepId: "check",
				source: "feeder",
				reference: "check-run",
				summary: "Check changed",
			});
			await wake.promise;
			expect((await store.snapshot()).events[0]?.id).toBe("one");
			if (process.geteuid) {
				const directory = path.join(profile, "project-manager");
				expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
				expect(fs.statSync(path.join(directory, "queue.json")).mode & 0o777).toBe(0o600);
			}
		} finally {
			unsubscribe();
		}
	});
});
