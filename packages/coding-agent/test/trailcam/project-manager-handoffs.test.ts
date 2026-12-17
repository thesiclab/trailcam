import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	crewFreeSlots,
	encodeObservationRef,
	type HandoffPorts,
	type MainSessionRequest,
	type Observation,
	ProjectHandoffs,
} from "../../src/trailcam/project-manager/handoffs";
import { NativeHandoffObservations } from "../../src/trailcam/project-manager/native-observations";
import { ProjectStore, type ProjectSession, type ProjectStepInput } from "../../src/trailcam/project-manager/store";
import {
	inflightArgs,
	InflightWorkBoard,
	type InflightCommand,
	type WorkBoardRow,
} from "../../src/trailcam/project-manager/work-board";

const dirs: string[] = [];
const sessions: ProjectSession[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2027-01-02T12:15:00Z");
const PR = "https://github.com/example/project/pull/7";
const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "trailcam-handoffs-"));
	dirs.push(dir);
	const store = new ProjectStore(dir);
	const session = store.openSession();
	sessions.push(session);
	return { store, session };
}

async function request(session: ProjectSession, id: string): Promise<void> {
	await session.apply({
		type: "create",
		request: {
			id,
			title: `Review ${id}`,
			outcome: "Deliver the reviewed change",
			exclusions: ["No release"],
			decisionMaker: "operator",
			dependencies: [],
			criteria: [
				{
					id: "artifact",
					description: "Reviewed artifact",
					proof: { description: "Exact artifact", source: "manual", target: { resource: id } },
				},
			],
			owner: "main",
			trigger: { event: "Verified build exit" },
			allowedKinds: ["build", "push", "helper", "merge", "check"],
		},
	});
}

async function plan(
	session: ProjectSession,
	requestId: string,
	options: Partial<ProjectStepInput> & Pick<ProjectStepInput, "kind" | "id">,
): Promise<void> {
	await session.apply({
		type: "plan",
		requestId,
		step: {
			target: { resource: `${requestId}/${options.id}` },
			owner: "main",
			proof: "Original execution's verified result",
			failure: "Investigate the first failure with the assigned owner",
			trigger: { event: "Native completion", checkAt: new Date(NOW).toISOString() },
			...options,
		},
	});
	await session.operator({ type: "grant", requestId, stepId: options.id });
}

function bossCapacity() {
	return {
		boss: { version: 1, mode: "status", checked_at: new Date().toISOString(), unreadable_builds: [], builds: [] },
		slots: [
			{ id: "crew-b1", free: true },
			{ id: "crew-b2", free: true },
		],
	};
}

function verified(ref: Observation["ref"], overrides: Partial<Observation> = {}): Observation {
	return {
		id: "settled",
		ref,
		observedAt: Date.now(),
		state: "succeeded",
		detail: "Verified original source result",
		...overrides,
	};
}

test("reopen reconciles simultaneous original exits and offers both independent next steps once", async () => {
	const { store, session } = fixture();
	for (const id of ["first", "second"]) {
		await request(session, id);
		await plan(session, id, { id: "build", kind: "build" });
		await plan(session, id, { id: "push", kind: "push", requires: ["build"] });
	}
	const launches: MainSessionRequest[] = [];
	let active = true;
	const ports: HandoffPorts = {
		isInteractive: () => active,
		crewCapacity: async () => bossCapacity(),
		observe: async ref => verified(ref),
		dispatch: async action => {
			launches.push(action);
			return { status: "accepted", ref: { source: "crew", id: action.requestId } };
		},
	};
	const handoffs = new ProjectHandoffs(store, session, ports);
	for (const id of ["first", "second"]) expect((await handoffs.request(id, "build")).status).toBe("accepted");
	active = false;
	session.close();
	for (const id of ["first", "second"]) {
		const event = {
			id: `${id}-finished`,
			requestId: id,
			stepId: "build",
			source: "crew",
			reference: `crew:${id}`,
			summary: "worker exited",
		};
		await store.recordEvent(event);
		await store.recordEvent(event);
	}
	expect((await handoffs.reconcile()).notices).toEqual([]);
	expect(launches.map(item => item.kind)).toEqual(["build", "build"]);
	const reopened = store.openSession();
	sessions.push(reopened);
	active = true;
	const resumed = new ProjectHandoffs(store, reopened, ports);
	const result = await resumed.reconcile({ reopen: true });
	expect(result.notices.map(item => item.requestId)).toEqual(["first", "second"]);
	expect(result.ready).toEqual([{ requestId: "first", stepId: "push" }]);
	expect((await resumed.reconcile()).notices).toEqual([]);
	expect((await resumed.request("first", "push")).status).toBe("accepted");
	expect((await resumed.reconcile()).ready).toEqual([{ requestId: "second", stepId: "push" }]);
	expect((await resumed.request("second", "push")).status).toBe("accepted");
	await resumed.request("first", "push");
	expect(launches.map(item => `${item.requestId}:${item.kind}`)).toEqual([
		"first:build",
		"second:build",
		"first:push",
		"second:push",
	]);
});

test("quiet runs stay tied to their exact reference, then route a verified failure to its fix owner", async () => {
	const { store, session } = fixture();
	await request(session, "quiet");
	await plan(session, "quiet", { id: "build", kind: "build" });
	await plan(session, "quiet", { id: "push", kind: "push", requires: ["build"] });
	const ref = { source: "crew", id: "exact-run" } as const;
	const checks: string[] = [];
	let result: Observation | undefined = undefined;
	let starts = 0;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		crewCapacity: async () => bossCapacity(),
		dispatch: async () => {
			starts++;
			return { status: "accepted", ref };
		},
		observe: async observed => {
			checks.push(observed.id);
			return result;
		},
	});
	await handoffs.request("quiet", "build");
	await handoffs.reconcile({ now: NOW - 1 });
	expect(checks).toEqual([]);
	const quiet = await handoffs.reconcile({ now: NOW });
	expect(quiet.notices[0]).toMatchObject({ state: "unknown" });
	expect(quiet.ready).toEqual([]);
	await handoffs.request("quiet", "build");
	expect(starts).toBe(1);
	result = verified(ref, { state: "failed", failureOwner: "dependency reviewer", detail: "Dependency check failed" });
	await store.recordEvent({
		id: "failure",
		requestId: "quiet",
		stepId: "build",
		source: "crew",
		reference: encodeObservationRef(ref),
		summary: "exit",
	});
	const failed = await handoffs.reconcile({ now: NOW + 1 });
	expect(checks).toEqual([ref.id, ref.id]);
	expect(failed.notices[0]).toMatchObject({
		state: "failed",
		owner: "dependency reviewer",
		next: "Investigate the first failure with the assigned owner",
	});
	expect(failed.ready).toEqual([]);
});

test("new PR head or revoked scoped authorization prevents merge even after green evidence", async () => {
	const { store, session } = fixture();
	await request(session, "land");
	await plan(session, "land", {
		id: "merge",
		kind: "merge",
		target: { resource: PR, revision: HEAD },
		mergeBase: "main",
	});
	let head = NEW_HEAD;
	let starts = 0;
	let revoke = false;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		observe: async ref => {
			if (revoke) await session.operator({ type: "revoke", requestId: "land", stepId: "new-merge" });
			return verified(ref, {
				pr: {
					head,
					base: "main",
					checks: "passed",
					review: "approved",
					mergeable: true,
					draft: false,
					approval: { head, valid: true },
				},
			});
		},
		dispatch: async () => {
			starts++;
			return { status: "accepted", ref: { source: "github", id: PR } };
		},
	});
	expect((await handoffs.request("land", "merge")).status).toBe("rejected");
	expect((await handoffs.reconcile()).ready).toEqual([]);
	await plan(session, "land", {
		id: "new-merge",
		kind: "merge",
		target: { resource: PR, revision: NEW_HEAD },
		mergeBase: "main",
		supersedes: "merge",
	});
	head = NEW_HEAD;
	revoke = true;
	expect((await handoffs.request("land", "new-merge")).status).toBe("rejected");
	expect(starts).toBe(0);
});

test("deferred native launch rechecks the scoped grant at the final policy boundary", async () => {
	const { store, session } = fixture();
	await request(session, "approval");
	await plan(session, "approval", { id: "helper", kind: "helper" });
	let starts = 0;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		deferredDispatch: true,
		observe: async () => undefined,
		dispatch: async (_action, reservation) => {
			if (!reservation) throw new Error("The native guard has no reservation");
			await session.operator({ type: "revoke", requestId: "approval", stepId: "helper" });
			return session.confirmDispatch(reservation, () => {
				starts++;
				return { status: "accepted" as const, ref: { source: "native" as const, id: "helper-id" } };
			});
		},
	});
	await handoffs.request("approval", "helper");
	expect(starts).toBe(0);
	expect((await store.snapshot()).requests[0].steps[0].state).toBe("planned");
});

test("a helper's exit is not receipt, and repeating a verified receipt does not report twice", async () => {
	const { store, session } = fixture();
	await request(session, "interview");
	await plan(session, "interview", { id: "deliver", kind: "helper", helperKind: "interview" });
	await plan(session, "interview", { id: "next", kind: "push", requires: ["deliver"] });
	const ref = { source: "native", id: "secretary-run" } as const;
	let receipt: Observation["receipt"] = undefined;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async () => ({ status: "accepted", ref }),
		observe: async observed => verified(observed, { receipt }),
	});
	await handoffs.request("interview", "deliver");
	const base = {
		requestId: "interview",
		stepId: "deliver",
		source: "native",
		reference: encodeObservationRef(ref),
		summary: "worker exited",
	};
	await store.recordEvent({ ...base, id: "exit" });
	expect((await handoffs.reconcile()).ready).toEqual([]);
	receipt = { requestId: "interview", stepId: "deliver", deliveredTo: "main", acknowledged: true };
	await store.recordEvent({ ...base, id: "receipt" });
	const accepted = await handoffs.reconcile();
	expect(accepted.notices.map(notice => notice.state)).toEqual(["succeeded"]);
	expect(accepted.ready).toEqual([{ requestId: "interview", stepId: "next" }]);
	await store.recordEvent({ ...base, id: "duplicate-receipt" });
	expect((await handoffs.reconcile()).notices).toEqual([]);
});

test("Crew status does not treat unreadable or occupied slots as free; launch pins verified model", async () => {
	const capacity = bossCapacity();
	expect(crewFreeSlots(capacity, Date.now())).toBe(2);
	expect(
		crewFreeSlots({ ...capacity, boss: { ...capacity.boss, unreadable_builds: ["unreadable"] } }, Date.now()),
	).toBe(0);
	expect(
		crewFreeSlots(
			{ ...capacity, boss: { ...capacity.boss, builds: [{ state: "stalled", slot: "crew-b1" }] } },
			Date.now(),
		),
	).toBe(1);
	const launches: string[][] = [];
	const intent = {
		role: "crew-builder",
		model: "openai-codex/example",
		effort: "inherit",
		args: ["--model-id", "openai-codex/example"],
	} as const;
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		launches.push([...argv]);
		const label = argv[argv.indexOf("--name") + 1];
		const effort = argv.includes("--effort") ? ` effort=${argv[argv.indexOf("--effort") + 1]}` : "";
		return {
			status: 0,
			stdout: `exit=0 model=${intent.model}${effort} commit=${HEAD} patch=/fixture/patch.diff files=1 applies=yes summary=/fixture/summary.md dir=/fixture/${label}-run\n`,
		};
	});
	const build: MainSessionRequest = {
		requestId: "test",
		stepId: "build",
		reservationId: "one",
		kind: "build",
		target: { resource: "/fixture/repo", revision: HEAD },
		crewSpec: "/fixture/spec.md",
		owner: "main",
		trigger: { event: "Crew tracker" },
		proof: "Patch",
		failure: "Inspect logs",
	};
	expect((await adapter.dispatch({ ...build, modelIntent: { ...intent, effort: "xhigh" } })).status).toBe("rejected");
	expect(launches).toEqual([]);
	expect(await adapter.dispatch({ ...build, modelIntent: intent })).toMatchObject({
		status: "accepted",
		model: intent.model,
	});
	expect(launches[0].slice(-2)).toEqual(["--model-id", intent.model]);
	const pinned = { ...intent, effort: "xhigh", args: [...intent.args, "--effort", "xhigh"] };
	expect(await adapter.dispatch({ ...build, modelIntent: pinned })).toMatchObject({
		status: "accepted",
		effort: "xhigh",
	});
	expect(launches[1].slice(-4)).toEqual(["--model-id", intent.model, "--effort", "xhigh"]);
});

test("reopening can verify the original Crew run before the launching shell returns", async () => {
	const { store, session } = fixture();
	await request(session, "before-receipt");
	await plan(session, "before-receipt", {
		id: "build",
		kind: "build",
		target: { resource: "/fixture/repo", revision: HEAD },
	});
	const released = Promise.withResolvers<void>();
	const started = Promise.withResolvers<Observation["ref"]>();
	let trackedModel = "openai-codex/wrong";
	let label = "";
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		const buildId = `${label}-run`;
		if (argv[0] === "boss") {
			return {
				status: 0,
				stdout: JSON.stringify({
					version: 1,
					builds: [
						{
							label,
							build_id: buildId,
							state: "terminal",
							tracker_state: "landed",
							tracker_state_at: new Date(NOW).toISOString(),
						},
					],
				}),
			};
		}
		expect(argv).toEqual(["status", buildId]);
		return {
			status: 0,
			stdout: [
				`folder: /fixture/${buildId}`,
				`label: ${label}`,
				"state: landed",
				"spec title: Fixture",
				`model: ${trackedModel}`,
				"src: /fixture/repo",
				`ref: ${HEAD}`,
				`commit: ${HEAD}`,
				"max-time: (default)",
			].join("\n"),
		};
	});
	const model = "openai-codex/exact";
	let live = true;
	const ports: HandoffPorts = {
		isInteractive: () => live,
		crewCapacity: async () => bossCapacity(),
		resolveModel: () => ({ role: "crew-builder", model, effort: "inherit" }),
		observe: (ref, context) => adapter.observe(ref, context),
		deferredDispatch: true,
		dispatch: async (action, reservation) => {
			const ref = adapter.launchReference(action);
			if (!ref || !reservation) throw new Error("A Crew launch must have a provisional reference");
			return session.confirmDispatch(
				reservation,
				async () => {
					label = ref.id.split("~")[0];
					started.resolve(ref);
					await released.promise;
					return { status: "accepted" as const, ref, model };
				},
				{ reference: encodeObservationRef(ref) },
			);
		},
	};
	const launch = new ProjectHandoffs(store, session, ports).request("before-receipt", "build");
	const first = await Promise.race([started.promise, launch]);
	if (!("source" in first)) throw new Error("Native launch did not start");
	live = false;
	session.close();
	const reopened = store.openSession();
	sessions.push(reopened);
	live = true;
	try {
		const resumed = new ProjectHandoffs(store, reopened, ports);
		expect((await resumed.reconcile({ reopen: true })).notices.every(notice => notice.state !== "succeeded")).toBe(
			true,
		);
		trackedModel = model;
		expect((await resumed.reconcile({ reopen: true })).notices.map(notice => notice.state)).toEqual(["succeeded"]);
		expect((await store.snapshot()).requests[0].steps[0].reference).toBe(encodeObservationRef(first));
	} finally {
		released.resolve();
		await launch;
	}
});

test("GitHub adapter rejects head change during CI read and older review on a new head", async () => {
	const ref = { source: "github", id: PR } as const;
	let reads = 0;
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		return {
			status: 0,
			stdout: JSON.stringify({
				headRefOid: reads++ === 0 ? HEAD : NEW_HEAD,
				state: "OPEN",
				baseRefName: "main",
				mergeable: "MERGEABLE",
				isDraft: false,
				reviewDecision: "APPROVED",
				reviews: [
					{
						author: { login: "reviewer" },
						state: "APPROVED",
						commit: { oid: HEAD },
						submittedAt: "2026-12-01T01:00:00Z",
					},
				],
			}),
		};
	});
	expect((await adapter.observe(ref))?.pr).toMatchObject({ head: NEW_HEAD, checks: "pending", review: "pending" });
	expect((await adapter.observe(ref))?.pr).toMatchObject({ head: NEW_HEAD, checks: "passed", review: "pending" });
});

test("late merge recheck requires current review; native merge never drops its exact head", async () => {
	const action: MainSessionRequest = {
		requestId: "pr",
		stepId: "merge",
		reservationId: "one",
		kind: "merge",
		target: { resource: PR, revision: HEAD },
		mergeMethod: "squash",
		mergeBase: "main",
		owner: "main",
		trigger: { event: "Verified merge" },
		proof: "Target branch",
		failure: "Read PR",
	};
	let review = "APPROVED";
	const mutations: string[][] = [];
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		if (argv[1] === "merge") {
			mutations.push([...argv]);
			return { status: 1, stdout: "" };
		}
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		return {
			status: 0,
			stdout: JSON.stringify({
				headRefOid: HEAD,
				state: "OPEN",
				baseRefName: "main",
				mergeable: "MERGEABLE",
				isDraft: false,
				reviewDecision: review,
				reviews: [
					{
						author: { login: "reviewer" },
						state: review,
						commit: { oid: HEAD },
						submittedAt: "2026-12-01T01:00:00Z",
					},
				],
			}),
		};
	});
	await adapter.revalidateMerge(action);
	review = "CHANGES_REQUESTED";
	await expect(adapter.revalidateMerge(action)).rejects.toThrow("approval changed");
	expect(mutations).toEqual([]);
	review = "APPROVED";
	expect(await adapter.dispatch(action)).toMatchObject({ status: "unknown", ref: { source: "github", id: PR } });
	expect(mutations).toEqual([["pr", "merge", PR, "--match-head-commit", HEAD, "--squash"]]);
});

test("verified CI and merge only satisfy the matching head and destination criteria", async () => {
	const { store, session } = fixture();
	const target = { resource: PR, revision: HEAD };
	await session.apply({
		type: "create",
		request: {
			id: "proof",
			title: "Land verified patch",
			outcome: "Land in main",
			decisionMaker: "operator",
			exclusions: [],
			dependencies: [],
			owner: "main",
			trigger: { event: "Observe exact PR" },
			allowedKinds: ["check", "merge"],
			criteria: [
				{
					id: "ci",
					description: "Required checks pass",
					proof: { description: "Required CI", kind: "required-ci", source: "github", target },
				},
				{
					id: "main",
					description: "Merged into main",
					proof: { description: "Exact merge", kind: "merge-to-base", source: "github", target, base: "main" },
				},
				{
					id: "other",
					description: "Other branch verified",
					proof: { description: "Other branch", kind: "merge-to-base", source: "github", target, base: "other" },
				},
				{
					id: "live",
					description: "Production verified",
					proof: { description: "Deployment evidence", source: "github", target },
				},
			],
		},
	});
	await plan(session, "proof", { id: "check", kind: "check", target });
	await plan(session, "proof", {
		id: "merge",
		kind: "merge",
		target,
		mergeBase: "main",
		mergeMethod: "squash",
		requires: ["check"],
	});
	let merged = false;
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		if (argv[1] === "merge") {
			merged = true;
			return { status: 0, stdout: "" };
		}
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		return {
			status: 0,
			stdout: JSON.stringify({
				headRefOid: HEAD,
				state: merged ? "MERGED" : "OPEN",
				mergeCommit: merged ? { oid: NEW_HEAD } : null,
				baseRefName: "main",
				mergeable: "MERGEABLE",
				isDraft: false,
				reviewDecision: "APPROVED",
				reviews: [
					{
						author: { login: "reviewer" },
						state: "APPROVED",
						commit: { oid: HEAD },
						submittedAt: "2026-12-01T01:00:00Z",
					},
				],
			}),
		};
	});
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: action => adapter.dispatch(action),
		observe: (ref, context) => adapter.observe(ref, context),
	});
	await handoffs.request("proof", "check");
	await handoffs.reconcile({ reopen: true });
	expect((await store.snapshot()).requests[0].criteria.filter(item => item.evidence).map(item => item.id)).toEqual([
		"ci",
	]);
	await handoffs.request("proof", "merge");
	await handoffs.reconcile({ reopen: true });
	const updated = (await store.snapshot()).requests[0];
	expect(updated.criteria.filter(item => item.evidence).map(item => item.id)).toEqual(["ci", "main"]);
	expect(updated.status).toBe("open");
});

test("board projection excludes private and feed-owned activity while keeping real work questions", async () => {
	const { store, session } = fixture();
	for (const id of ["private", "feed", "manual"]) {
		await request(session, id);
		await plan(session, id, { id: "running", kind: "helper" });
	}
	await session.operator({ type: "board", requestId: "feed", workBoard: { ticket: "TEST-12", feed: "activity" } });
	await session.operator({ type: "board", requestId: "manual", workBoard: {} });
	const rows: WorkBoardRow[][] = [];
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		observe: async () => undefined,
		dispatch: async action => ({ status: "accepted", ref: { source: "native", id: action.requestId } }),
		boardOwner: ref => `agent:${ref.id}`,
		board: {
			sync: async desired => {
				rows.push([...desired]);
			},
		},
	});
	for (const id of ["private", "feed", "manual"]) {
		await handoffs.request(id, "running");
		await session.apply({
			type: "ask",
			requestId: id,
			question: { id: "decision", owner: "main", prompt: `Decide ${id}` },
		});
	}
	await handoffs.reconcile({ now: NOW - 1, syncBoard: true });
	expect(rows[0].map(row => row.key)).toEqual([
		"feed:question:decision",
		"manual:question:decision",
		"manual:step:running",
	]);
	await session.operator({ type: "answer", requestId: "feed", questionId: "decision", answer: "Yes" });
	const second = await handoffs.reconcile({ now: NOW - 1, syncBoard: true });
	expect(second.waiting.map(item => item.requestId)).toEqual(["private", "manual"]);
	expect(rows[1].map(row => row.key)).toEqual(["manual:question:decision", "manual:step:running"]);
});

test("inflight reopens without duplicate rows, touches only owned selectors and rejects ambiguity", async () => {
	const lines = ["  W. Outside question", "  R. 12:00 Feed-owned build"];
	const writes: InflightCommand[] = [];
	const invoke = async (command: InflightCommand) => {
		expect(command.file).toBe("/fixture/board");
		if (command.verb === "show")
			return { status: 0, stdout: `In flight (/fixture/board): newest block now, ok\n${lines.join("\n")}\n` };
		writes.push(command);
		if (command.verb === "wait") lines.push(`  W. ${command.text}`);
		if (command.verb === "drop")
			lines.splice(
				lines.findIndex(line => line.includes(command.marker)),
				1,
			);
		return { status: 0, stdout: "confirmed" };
	};
	const open = () => new InflightWorkBoard("synthetic trusted profile", invoke, "/fixture/board");
	const live = () => true;
	const wanted = [{ key: "one", state: "waiting", text: "Choose the next action" }] as const;
	await open().sync(wanted, live);
	await open().sync(wanted, live);
	expect(writes).toHaveLength(1);
	const command = writes[0];
	const marker = command.verb === "wait" ? command.text.split(" ")[0] : "";
	lines.push(`  W. unrelated copy ${marker}`);
	await expect(open().sync([], live)).rejects.toThrow("Ambiguous");
	expect(writes).toHaveLength(1);
	lines.pop();
	await open().sync([], live);
	expect(inflightArgs(writes[1])).toEqual(["--file", "/fixture/board", "drop", marker]);
	expect(lines).toEqual(["  W. Outside question", "  R. 12:00 Feed-owned build"]);
});
