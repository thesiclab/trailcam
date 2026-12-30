import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	crewFreeSlots,
	encodeObservationRef,
	type HandoffPorts,
	type MainSessionRequest,
	type Observation,
	ProjectHandoffs,
} from "../../src/trailcam/project-manager/handoffs";
import {
	NativeHandoffObservations,
	type NativeHandoffRunner,
} from "../../src/trailcam/project-manager/native-observations";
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
const THIRD_HEAD = "c".repeat(40);
const GITHUB = { source: "github", id: PR } as const;
const INTERVAL = 15 * 60_000;

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "trailcam-handoffs-"));
	dirs.push(dir);
	const store = new ProjectStore(dir);
	const session = store.openSession();
	sessions.push(session);
	return { dir, store, session };
}

const CREW_INTENT = {
	role: "crew-builder",
	model: "another-provider/team/example",
	effort: "inherit",
	args: ["--model-id", "another-provider/team/example"],
} as const;
const CREW_PATCH = "diff --git a/change b/change\n--- a/change\n+++ b/change\n@@ -1 +1 @@\n-before\n+after\n";

function crewFixture(dir: string) {
	const root = join(dir, "builds");
	const source = join(dir, "repo with spaces");
	mkdirSync(root, { mode: 0o700 });
	mkdirSync(source, { mode: 0o700 });
	return { root, target: { resource: source, revision: HEAD } };
}

function writePipeline(root: string, argv: readonly string[], status = "reviewed", nonce = "w7_4kz0g") {
	const label = argv[argv.indexOf("--name") + 1];
	const name = `${label}-20270102-120000-${nonce}`;
	const directory = join(root, name);
	const output = join(root, `${name}-20270102-120001-crew-b1-1234`);
	const receipt = join(directory, "pipeline.md");
	const patch = join(directory, "patch.diff");
	const log = join(directory, "build.log");
	const file = join(directory, "pipeline.json");
	const source = argv[argv.indexOf("--src") + 1];
	const ref = argv[argv.indexOf("--ref") + 1];
	const run = "76ec64ab-fda0-4cff-8fbf-b0df5f715b6e";
	const state = {
		schema: 1,
		receipt: directory,
		lane: "fixture-lane",
		models: {
			build: CREW_INTENT.model,
			codex: CREW_INTENT.model,
			"codex-security": CREW_INTENT.model,
			judge: CREW_INTENT.model,
		},
		run,
		source,
		ref,
		base: ref,
		project: `local:${source}`,
		branch: `crew/${run}`,
		status,
		build: NEW_HEAD,
		final: status === "fixed" ? THIRD_HEAD : NEW_HEAD,
		fix: status === "fixed" ? THIRD_HEAD : undefined,
		patch: createHash("sha256").update(CREW_PATCH).digest("hex"),
		review: status === "skipped" ? "skipped" : "reviewed",
		rounds: status === "skipped" ? {} : { C: 1, S: 1 },
		blocking: status === "fixed" ? ["C:F1"] : [],
		undecided: [],
		issues: [],
		build_output: output,
	};
	mkdirSync(directory, { mode: 0o700 });
	mkdirSync(output, { mode: 0o700 });
	writeFileSync(receipt, "Private pipeline report; not a proof parser input", { mode: 0o600 });
	writeFileSync(patch, CREW_PATCH, { mode: 0o600 });
	const buildLine = `exit=0 model=${CREW_INTENT.model} commit=${ref} patch=${join(output, "patch.diff")} files=1 applies=yes summary=${join(output, "summary.md")} dir=${output}`;
	writeFileSync(log, `builder output\n${buildLine}\n`, { mode: 0o600 });
	const writeState = (overrides?: Record<string, unknown>) => {
		writeFileSync(`${file}.tmp`, JSON.stringify({ ...state, ...overrides }), { mode: 0o600 });
		renameSync(`${file}.tmp`, file);
	};
	writeState();
	return { directory, output, receipt, patch, log, file, buildLine, writeState };
}

function pipelineResult(receipt: string | null, status = "reviewed", exit = 0) {
	return { status: exit, stdout: `pipeline output\n${JSON.stringify({ status, exit, receipt })}\n` };
}

async function planCrew(session: ProjectSession, id: string, target: MainSessionRequest["target"], dir: string) {
	await request(session, id);
	const spec = join(dir, "spec.md");
	writeFileSync(spec, "Approved task", { mode: 0o400 });
	await plan(session, id, { id: "build", kind: "build", target, crewSpec: spec }, spec);
	await plan(session, id, { id: "next", kind: "push", requires: ["build"] });
}

function crewPorts(session: ProjectSession, root: string, run: NativeHandoffRunner): HandoffPorts {
	const adapter = new NativeHandoffObservations(run, undefined, root);
	return {
		isInteractive: () => true,
		crewCapacity: async () => bossCapacity(),
		resolveModel: () => CREW_INTENT,
		observe: (ref, context) => adapter.observe(ref, context),
		deferredDispatch: true,
		dispatch: async (action, reservation) => {
			const ref = adapter.launchReference(action);
			if (!reservation) throw new Error("Missing Crew reservation");
			const protectedAdapter = new NativeHandoffObservations(
				(tool, argv) =>
					session.confirmDispatch(reservation, () => run(tool, argv), {
						reference: ref && encodeObservationRef(ref),
						audit: true,
					}),
				undefined,
				root,
			);
			return protectedAdapter.dispatch(action);
		},
	};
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
			allowedKinds: ["build", "push", "helper", "merge", "check", "review"],
		},
	});
}

async function plan(
	session: ProjectSession,
	requestId: string,
	options: Partial<ProjectStepInput> & Pick<ProjectStepInput, "kind" | "id">,
	crewSpecSnapshot?: string,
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
	await session.operator({ type: "grant", requestId, stepId: options.id, crewSpecSnapshot });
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

function prRow(head = HEAD, base = "main", state = "OPEN", review = "APPROVED") {
	return {
		status: 0,
		stdout: JSON.stringify({
			headRefOid: head,
			baseRefName: base,
			state,
			mergeCommit: state === "MERGED" ? { oid: THIRD_HEAD } : null,
			mergeable: "MERGEABLE",
			isDraft: false,
			reviewDecision: review,
			reviews: [
				{
					author: { login: "reviewer" },
					state: review,
					commit: { oid: head },
					submittedAt: "2026-12-01T01:00:00Z",
				},
			],
		}),
	};
}

function checkResult(head = HEAD, base = "main", state: Observation["state"] = "succeeded"): Observation {
	return verified(GITHUB, {
		id: "GitHub check result",
		state,
		proof: state === "succeeded" ? { kind: "required-ci" } : undefined,
		pr: {
			head,
			base,
			checks: state === "succeeded" ? "passed" : "pending",
			review: "approved",
			mergeable: true,
			draft: false,
			approval: { head, valid: true },
		},
	});
}

async function checkRequest(session: ProjectSession, id: string) {
	const target = { resource: PR, revision: HEAD };
	await session.apply({
		type: "create",
		request: {
			id,
			title: "Verify PR",
			outcome: "Confirm required checks",
			exclusions: [],
			decisionMaker: "operator",
			dependencies: [],
			criteria: [
				{
					id: "ci",
					description: "Required checks pass",
					proof: { description: "Exact PR checks", source: "github", kind: "required-ci", target },
				},
			],
			owner: "main",
			trigger: { event: "GitHub proof" },
			allowedKinds: ["check", "review"],
		},
	});
	await plan(session, id, { id: "check", kind: "check", target });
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
	expect(quiet.nextCheckAt).toBe(NOW + INTERVAL);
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
	expect(failed.nextCheckAt).toBeUndefined();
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
	expect((await store.snapshot()).requests[0].steps[0]).toMatchObject({ state: "running", reportReady: true });
	receipt = { requestId: "interview", stepId: "deliver", deliveredTo: "main", acknowledged: true };
	await store.recordEvent({ ...base, id: "receipt" });
	const accepted = await handoffs.reconcile();
	expect(accepted.notices.map(notice => notice.state)).toEqual(["succeeded"]);
	expect(accepted.ready).toEqual([{ requestId: "interview", stepId: "next" }]);
	await store.recordEvent({ ...base, id: "duplicate-receipt" });
	expect((await handoffs.reconcile()).notices).toEqual([]);
});

test("five finished reports do not occupy helper slots or satisfy receipt prerequisites", async () => {
	const { store, session } = fixture();
	await request(session, "helpers");
	for (const id of ["one", "two", "three", "four", "five", "six"]) {
		await plan(session, "helpers", { id, kind: "helper" });
	}
	await plan(session, "helpers", { id: "next", kind: "push", requires: ["one"] });
	const assigned = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async action => ({ status: "accepted", ref: { source: "native", id: action.stepId } }),
		observe: async ref => verified(ref, { state: "running", reportReady: true }),
	});
	for (const id of ["one", "two", "three", "four", "five"]) {
		expect((await assigned.request("helpers", id)).status).toBe("accepted");
	}
	const observed = await assigned.reconcile({ now: NOW });
	expect(observed.nextCheckAt).toBeUndefined();
	expect(observed.ready).toEqual([{ requestId: "helpers", stepId: "six" }]);
	expect((await assigned.request("helpers", "six")).status).toBe("accepted");
});

test("Crew status does not treat unreadable or occupied slots as free", () => {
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
});

test.each(["", " (legacy lane)"])(
	"Crew capacity reads the broker status header%s and still requires every builder lock",
	async suffix => {
		let rows = "crew-b1 free\ncrew-b2 busy build\n";
		const adapter = new NativeHandoffObservations(async (_tool, argv) => ({
			status: 0,
			stdout:
				argv[0] === "boss" ? JSON.stringify(bossCapacity().boss) : `builders: 2; reviewers: 1${suffix}\n${rows}`,
		}));
		expect(crewFreeSlots(await adapter.crewCapacity(), Date.now())).toBe(1);
		rows = "crew-b1 free\n";
		await expect(adapter.crewCapacity()).rejects.toThrow("incomplete");
	},
);

test("builder-only --model-id help is not authority to send the spec to reviewers", async () => {
	let help = "options:\n  --model-id MODEL_ID\n  --help  show help";
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		expect(argv).toEqual(["build", "--help"]);
		return { status: 0, stdout: help };
	});
	await expect(adapter.requireCrewPipelinePin()).rejects.toThrow("full-pipeline");
	help = "options:\n  --model-id MODEL_ID  pin builder, reviewers\n                       and judge";
	await adapter.requireCrewPipelinePin();
});

test("broker denial never selects a replacement or unblocks dependent work", async () => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "denied", target, dir);
	const models: string[] = [];
	const handoffs = new ProjectHandoffs(
		store,
		session,
		crewPorts(session, root, async (_tool, argv) => {
			models.push(argv[argv.indexOf("--model-id") + 1]);
			return { status: 2, stdout: "Model not permitted by broker policy" };
		}),
	);
	expect(await handoffs.request("denied", "build")).toMatchObject({
		status: "unknown",
		detail: expect.stringContaining(CREW_INTENT.model),
	});
	expect((await handoffs.reconcile({ reopen: true })).ready).toEqual([]);
	expect(await handoffs.request("denied", "build")).toMatchObject({ status: "rejected" });
	expect(models).toEqual([CREW_INTENT.model]);
});

test("Crew pipeline never claims an unaudited effort or changes the approved flags", async () => {
	const { dir } = fixture();
	const { root, target } = crewFixture(dir);
	const launches: string[][] = [];
	const adapter = new NativeHandoffObservations(
		async (_tool, argv) => {
			launches.push([...argv]);
			return pipelineResult(writePipeline(root, argv).receipt);
		},
		undefined,
		root,
	);
	const build: MainSessionRequest = {
		requestId: "test",
		stepId: "build",
		reservationId: "one",
		kind: "build",
		target,
		crewSpec: join(dir, "spec.md"),
		owner: "main",
		trigger: { event: "Crew tracker" },
		proof: "Patch",
		failure: "Inspect logs",
	};
	const pinned = { ...CREW_INTENT, effort: "xhigh", args: [...CREW_INTENT.args, "--effort", "xhigh"] };
	expect((await adapter.dispatch({ ...build, modelIntent: { ...CREW_INTENT, effort: "xhigh" } })).status).toBe(
		"rejected",
	);
	expect(launches).toEqual([]);
	expect(adapter.launchReference({ ...build, modelIntent: pinned })).toBeUndefined();
	expect(await adapter.dispatch({ ...build, modelIntent: pinned })).toMatchObject({ status: "rejected" });
	expect(await adapter.dispatch(build)).toMatchObject({ status: "rejected" });
	expect(
		await adapter.dispatch({ ...build, modelIntent: { ...CREW_INTENT, args: ["--model-id", "other/model"] } }),
	).toMatchObject({ status: "rejected" });
	expect(launches).toEqual([]);
});

test("Crew dispatch uses only the active grant's approved spec snapshot", async () => {
	const { dir, store, session } = fixture();
	const { root } = crewFixture(dir);
	await request(session, "pinned");
	await request(session, "not-approved");
	const original = join(dir, "plan.md");
	const snapshot = join(dir, "approved.md");
	writeFileSync(original, "reviewed assignment");
	writeFileSync(snapshot, readFileSync(original));
	await plan(
		session,
		"pinned",
		{
			id: "build",
			kind: "build",
			target: { resource: dir, revision: HEAD },
			crewSpec: original,
		},
		snapshot,
	);
	await session.apply({
		type: "plan",
		requestId: "not-approved",
		step: {
			id: "build",
			kind: "build",
			target: { resource: dir, revision: HEAD },
			owner: "main",
			trigger: { event: "Crew exits" },
			proof: "Patch",
			failure: "Inspect logs",
			crewSpec: original,
		},
	});
	writeFileSync(original, "unreviewed replacement");
	let launched = "";
	const adapter = new NativeHandoffObservations(
		async (_tool, argv) => {
			launched = readFileSync(argv[argv.indexOf("--spec") + 1], "utf8");
			return pipelineResult(writePipeline(root, argv).receipt);
		},
		undefined,
		root,
	);
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		observe: async () => undefined,
		crewCapacity: async () => bossCapacity(),
		resolveModel: () => CREW_INTENT,
		dispatch: action => adapter.dispatch(action),
	});
	expect(await handoffs.request("not-approved", "build")).toMatchObject({
		status: "rejected",
		detail: expect.stringContaining("spec snapshot"),
	});
	expect(launched).toBe("");
	expect((await handoffs.request("pinned", "build")).status).toBe("accepted");
	expect(launched).toBe("reviewed assignment");
});

test.each(["reviewed", "fixed", "skipped"])("Crew %s completion unlocks the dependent step once", async status => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "pipeline", target, dir);
	let launches = 0;
	const handoffs = new ProjectHandoffs(
		store,
		session,
		crewPorts(session, root, async (tool, argv) => {
			expect(tool).toBe("crew");
			expect(argv.slice(0, 7)).toEqual([
				"build",
				"--src",
				target.resource,
				"--ref",
				HEAD,
				"--spec",
				join(dir, "spec.md"),
			]);
			expect(argv.slice(9)).toEqual([...CREW_INTENT.args]);
			launches++;
			return pipelineResult(writePipeline(root, argv, status).receipt, status);
		}),
	);
	expect(await handoffs.request("pipeline", "build")).toMatchObject({ status: "accepted", model: CREW_INTENT.model });
	const settled = await handoffs.reconcile({ reopen: true });
	expect(settled.notices.map(notice => notice.state)).toEqual(["succeeded"]);
	expect(settled.ready).toEqual([{ requestId: "pipeline", stepId: "next" }]);
	expect((await handoffs.reconcile({ reopen: true })).notices).toEqual([]);
	expect(await handoffs.request("pipeline", "build")).toMatchObject({ status: "rejected" });
	expect(launches).toBe(1);
});

test("legacy unpinned references cannot use a receipt from a previously ineligible provider", async () => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "legacy", target, dir);
	const adapter = new NativeHandoffObservations(
		async () => {
			throw new Error("No external command");
		},
		undefined,
		root,
	);
	const request = (await store.snapshot()).requests[0];
	const label = `pm-${"a".repeat(24)}`;
	const ref = { source: "crew", id: `${label}~pipeline~default` } as const;
	const step = { ...request.steps[0], state: "unknown" as const, reference: encodeObservationRef(ref) };
	const written = writePipeline(root, ["--src", target.resource, "--ref", HEAD, "--name", label]);
	written.writeState({ models: undefined });
	expect(await adapter.observe(ref, { step, request })).toBeUndefined();
	writeFileSync(written.log, written.buildLine.replace(CREW_INTENT.model, "openai-codex/legacy"));
	expect(await adapter.observe(ref, { step, request })).toMatchObject({ state: "succeeded" });
});

test("reopening verifies only the original pipeline after the launching process dies", async () => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "interrupted", target, dir);
	const dirUrl = new URL("../../src/trailcam/project-manager/", import.meta.url);
	const script = `
		import { ProjectStore } from ${JSON.stringify(fileURLToPath(new URL("store.ts", dirUrl)))};
		import { NativeHandoffObservations } from ${JSON.stringify(fileURLToPath(new URL("native-observations.ts", dirUrl)))};
		const session = new ProjectStore(${JSON.stringify(dir)}).openSession();
		const reservation = await session.reserve({requestId: "interrupted", stepId: "build"});
		const intent = ${JSON.stringify(CREW_INTENT)};
		const adapter = new NativeHandoffObservations(async () => { throw new Error("No external Crew call"); });
		const ref = adapter.launchReference({ ...reservation, reservationId: reservation.token, kind: "build", modelIntent: intent });
		await session.dispatch(reservation, () => session.confirmDispatch(reservation, async () => {
			console.log(ref.id);
			await Bun.stdin.text();
			return {reference: "crew:" + ref.id};
		}, {reference: "crew:" + ref.id, audit: true}), {deferred: true});
	`;
	const worker = Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
	try {
		const { value } = await worker.stdout.getReader().read();
		if (!value) throw new Error("Fixture host did not start");
		const id = new TextDecoder().decode(value).trim();
		const [label] = id.split("~");
		const argv = ["--src", target.resource, "--ref", HEAD, "--name", label];
		writePipeline(root, ["--src", target.resource, "--ref", HEAD, "--name", `pm-${"f".repeat(24)}`]);
		const pipeline = writePipeline(root, argv, "running");
		let replays = 0;
		const reopened = store.openSession();
		sessions.push(reopened);
		const resumed = new ProjectHandoffs(
			store,
			reopened,
			crewPorts(reopened, root, async () => {
				replays++;
				throw new Error("Cannot launch a replacement");
			}),
		);
		pipeline.writeState({ status: "reviewed" });
		expect((await resumed.reconcile({ reopen: true })).ready).toEqual([]);
		expect((await store.snapshot()).requests[0].steps[0].state).toBe("launching");
		pipeline.writeState({ status: "running" });
		worker.kill(9);
		await worker.exited;
		expect((await resumed.reconcile({ reopen: true })).ready).toEqual([]);
		expect((await store.snapshot()).requests[0].steps[0].state).toBe("unknown");
		pipeline.writeState({ status: "reviewed" });
		expect((await resumed.reconcile({ reopen: true })).notices.map(notice => notice.state)).toEqual(["succeeded"]);
		expect((await store.snapshot()).requests[0].steps[0].reference).toBe(`crew:${id}`);
		expect(await resumed.request("interrupted", "build")).toMatchObject({ status: "rejected" });
		expect(replays).toBe(0);
	} finally {
		worker.kill(9);
		await worker.exited;
	}
});

test("graceful close keeps a still-live Crew stdout audit ineligible for proof", async () => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "closing", target, dir);
	const staged = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const runner: NativeHandoffRunner = async (_tool, argv) => {
		writePipeline(root, argv);
		staged.resolve();
		await finish.promise;
		throw new Error("Native tool rejected the incomplete stdout");
	};
	const running = new ProjectHandoffs(store, session, crewPorts(session, root, runner)).request("closing", "build");
	await Promise.race([
		staged.promise,
		running.then(() => {
			throw new Error("No Crew start");
		}),
	]);
	try {
		session.close();
		const reopened = store.openSession();
		sessions.push(reopened);
		const resumed = new ProjectHandoffs(store, reopened, crewPorts(reopened, root, runner));
		expect((await resumed.reconcile({ reopen: true })).ready).toEqual([]);
		expect((await store.snapshot()).requests[0].steps[0].state).toBe("launching");
		finish.resolve();
		expect(await running).toMatchObject({ status: "unknown" });
		expect((await resumed.reconcile({ reopen: true })).ready).toEqual([]);
		expect((await store.snapshot()).requests[0].steps[0].reference).toStartWith("audit:crew:");
	} finally {
		finish.resolve();
		await running;
	}
});

test("unavailable receipt evidence can later verify only the exact returned pipeline", async () => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "retry-read", target, dir);
	let pendingFile: string | undefined;
	let launches = 0;
	const handoffs = new ProjectHandoffs(
		store,
		session,
		crewPorts(session, root, async (_tool, argv) => {
			launches++;
			const pipeline = writePipeline(root, argv);
			pendingFile = pipeline.log;
			renameSync(pipeline.log, `${pipeline.log}.later`);
			return pipelineResult(pipeline.receipt);
		}),
	);
	expect(await handoffs.request("retry-read", "build")).toMatchObject({ status: "unknown" });
	expect((await handoffs.reconcile({ reopen: true })).ready).toEqual([]);
	if (!pendingFile) throw new Error("Missing fixture log");
	renameSync(`${pendingFile}.later`, pendingFile);
	expect((await handoffs.reconcile({ reopen: true })).ready).toEqual([{ requestId: "retry-read", stepId: "next" }]);
	expect(launches).toBe(1);
});

test.each([
	"wrong source",
	"wrong ref",
	"wrong base",
	"wrong model",
	"wrong reviewer model",
	"missing role receipts",
	"wrong builder base",
	"wrong branch",
	"wrong directory",
	"wrong builder label",
	"running",
	"needs-decision",
	"failed",
	"invalid JSON",
	"incomplete review",
	"wrong digest",
	"replaced patch",
	"empty patch",
	"oversized patch",
	"symlink patch",
	"unsafe state",
	"unsafe directory",
	"multiple matches",
	"stale queued target",
	"replaced pipeline identity",
])("reconciliation leaves %s unknown and never relaunches", async failure => {
	const { dir, store, session } = fixture();
	const { root, target } = crewFixture(dir);
	await planCrew(session, "unverified", target, dir);
	let launches = 0;
	let rewrite: ((overrides: Record<string, unknown>) => void) | undefined;
	const acceptedLaunch = failure === "replaced pipeline identity" || failure === "stale queued target";
	const handoffs = new ProjectHandoffs(
		store,
		session,
		crewPorts(session, root, async (_tool, argv) => {
			launches++;
			const written = writePipeline(root, argv);
			rewrite = written.writeState;
			switch (failure) {
				case "wrong source":
					written.writeState({ source: dir, project: `local:${dir}` });
					break;
				case "wrong ref":
					written.writeState({ ref: NEW_HEAD });
					break;
				case "wrong base":
					written.writeState({ base: NEW_HEAD });
					break;
				case "wrong model":
					writeFileSync(written.log, written.buildLine.replace(CREW_INTENT.model, "other-provider/team/example"));
					break;
				case "wrong reviewer model":
					written.writeState({
						models: {
							build: CREW_INTENT.model,
							codex: CREW_INTENT.model,
							"codex-security": "other-provider/team/example",
							judge: CREW_INTENT.model,
						},
					});
					break;
				case "missing role receipts":
					written.writeState({ models: undefined });
					break;
				case "wrong builder base":
					writeFileSync(written.log, written.buildLine.replace(`commit=${HEAD}`, `commit=${NEW_HEAD}`));
					break;
				case "wrong branch":
					written.writeState({ branch: "crew/wrong" });
					break;
				case "wrong directory":
					written.writeState({ receipt: written.receipt });
					break;
				case "wrong builder label":
					written.writeState({ build_output: join(root, "other-20270102-120001-crew-b1-1234") });
					break;
				case "running":
				case "needs-decision":
				case "failed":
					written.writeState({ status: failure });
					break;
				case "invalid JSON":
					writeFileSync(written.file, '{"schema":1,');
					break;
				case "incomplete review":
					written.writeState({ rounds: { C: 0 } });
					break;
				case "wrong digest":
					written.writeState({ patch: "0".repeat(64) });
					break;
				case "replaced patch":
					writeFileSync(written.patch, CREW_PATCH.replace("after", "other"));
					break;
				case "empty patch":
					truncateSync(written.patch, 0);
					written.writeState({ patch: createHash("sha256").digest("hex") });
					break;
				case "oversized patch":
					truncateSync(written.patch, 64 * 1024 * 1024 + 1);
					break;
				case "symlink patch":
					renameSync(written.patch, `${written.patch}.old`);
					symlinkSync(`${written.patch}.old`, written.patch);
					break;
				case "unsafe state":
					chmodSync(written.file, 0o622);
					break;
				case "unsafe directory":
					chmodSync(written.directory, 0o770);
					break;
				case "multiple matches":
					writePipeline(root, argv, "reviewed", "5678abcd");
					break;
			}
			return pipelineResult(written.receipt);
		}),
	);
	expect((await handoffs.request("unverified", "build")).status).toBe(acceptedLaunch ? "accepted" : "unknown");
	if (failure === "stale queued target") {
		await session.updateTarget({ requestId: "unverified", target: { ...target, revision: NEW_HEAD } });
	}
	if (failure === "replaced pipeline identity") {
		const run = "e4305ffd-aebf-4e72-a1e3-508b5eacf1e5";
		rewrite!({ run, branch: `crew/${run}` });
	}
	expect((await handoffs.reconcile({ reopen: true })).ready).toEqual([]);
	const step = (await store.snapshot()).requests[0].steps[0];
	expect(step.state).toBe("unknown");
	expect(step.lastVerified).toBeUndefined();
	expect(await handoffs.request("unverified", "build")).toMatchObject({ status: "rejected" });
	expect(launches).toBe(1);
});

test.each(["wrong path", "wrong status", "wrong exit", "needs decision", "null receipt", "raw stdout"])(
	"a returned Crew receipt with %s cannot be credited by a later disk-only read",
	async failure => {
		const { dir, store, session } = fixture();
		const { root, target } = crewFixture(dir);
		await planCrew(session, "mismatch", target, dir);
		let launches = 0;
		const handoffs = new ProjectHandoffs(
			store,
			session,
			crewPorts(session, root, async (_tool, argv) => {
				launches++;
				const pipeline = writePipeline(root, argv);
				switch (failure) {
					case "wrong path":
						return pipelineResult(join(dir, "pipeline.md"));
					case "wrong status":
						return pipelineResult(pipeline.receipt, "skipped");
					case "wrong exit":
						return { ...pipelineResult(pipeline.receipt, "reviewed", 8), status: 0 };
					case "needs decision":
						pipeline.writeState({ status: "needs-decision" });
						return pipelineResult(pipeline.receipt, "needs-decision", 8);
					case "null receipt":
						return pipelineResult(null);
					default:
						return { status: 0, stdout: pipeline.buildLine };
				}
			}),
		);
		expect((await handoffs.request("mismatch", "build")).status).toBe("unknown");
		expect((await handoffs.reconcile({ reopen: true })).ready).toEqual([]);
		expect((await store.snapshot()).requests[0].steps[0].state).toBe("unknown");
		expect(await handoffs.request("mismatch", "build")).toMatchObject({ status: "rejected" });
		expect(launches).toBe(1);
	},
);

test("an exact raw inner builder reference is not pipeline proof", async () => {
	const adapter = new NativeHandoffObservations(async () => {
		throw new Error("Cannot consult Crew Boss for pipeline proof");
	});
	const id = `pm-${"1".repeat(24)}-20270102-120000-1234abcd-20270102-120001-crew-b1-1234`;
	expect(await adapter.observe({ source: "crew", id })).toBeUndefined();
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

test("merge tracking requires a current exact preflight and names the external owner without merging", async () => {
	const action: MainSessionRequest = {
		requestId: "pr",
		stepId: "merge",
		reservationId: "one",
		kind: "merge",
		target: { resource: PR, revision: HEAD },
		mergeMethod: "squash",
		mergeBase: "main",
		owner: "landing operator",
		trigger: { event: "Verified merge" },
		proof: "Target branch",
		failure: "Read PR",
	};
	let review = "APPROVED";
	let base = "main";
	const runnerCalls: string[][] = [];
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		runnerCalls.push([...argv]);
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		expect(argv[1]).toBe("view");
		return prRow(HEAD, base, "OPEN", review);
	});
	await adapter.revalidateMerge(action);
	review = "CHANGES_REQUESTED";
	await expect(adapter.revalidateMerge(action)).rejects.toThrow("approval changed");
	base = "other";
	review = "APPROVED";
	await expect(adapter.revalidateMerge(action)).rejects.toThrow("destination");
	await expect(adapter.revalidateMerge({ ...action, mergeBase: undefined })).rejects.toThrow("approved destination");
	expect((await adapter.dispatch({ ...action, mergeBase: undefined })).status).toBe("rejected");
	base = "main";
	await adapter.revalidateMerge(action);
	expect(adapter.launchReference(action)).toEqual(GITHUB);
	const outcome = await adapter.dispatch(action);
	expect(outcome).toMatchObject({ status: "waiting", ref: GITHUB });
	if (outcome.status !== "waiting") throw new Error("Expected an external landing tracker");
	expect(outcome.detail).toContain(`landing operator to merge ${PR} at ${HEAD} into main`);
	expect(runnerCalls.every(([, command]) => command === "checks" || command === "view")).toBe(true);
});

test("GitHub never mixes checks with a new base or refreshes an expired first read", async () => {
	let clock = Date.now();
	const startedAt = clock;
	let views = 0;
	let expire = false;
	const adapter = new NativeHandoffObservations(
		async (_tool, argv) => {
			if (argv[1] === "checks") {
				if (expire) clock += 60_001;
				return { status: 0, stdout: '[{"bucket":"pass"}]' };
			}
			return prRow(HEAD, views++ === 0 ? "old" : "main");
		},
		() => clock,
	);
	const retargeted = await adapter.observe(GITHUB);
	expect(retargeted).toMatchObject({ state: "unknown", pr: { base: "main", checks: "pending", review: "pending" } });
	expire = true;
	const expired = await adapter.observe(GITHUB);
	expect(expired).toMatchObject({
		observedAt: startedAt,
		state: "unknown",
		pr: { checks: "pending", review: "pending" },
	});
});

test("reopen invalidates successful checks when the same head is retargeted", async () => {
	const { store, session } = fixture();
	await checkRequest(session, "retargeted");
	let base = "main";
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async () => ({ status: "accepted", ref: GITHUB }),
		observe: async () => checkResult(HEAD, base),
	});
	await handoffs.request("retargeted", "check");
	await handoffs.reconcile({ now: NOW });
	expect((await store.snapshot()).requests[0].criteria[0].evidence?.target.revision).toBe(HEAD);
	base = "release";
	const refreshed = await handoffs.reconcile({ now: NOW + 1, reopen: true });
	expect(refreshed.notices[0]).toMatchObject({
		state: "failed",
		detail: expect.stringContaining("destination changed"),
	});
	expect((await store.snapshot()).requests[0].criteria[0].evidence).toBeUndefined();
	await plan(session, "retargeted", {
		id: "replacement",
		kind: "check",
		supersedes: "check",
		target: { resource: PR, revision: HEAD },
	});
	expect((await handoffs.request("retargeted", "replacement")).status).toBe("accepted");
	await handoffs.reconcile({ reopen: true });
	expect((await store.snapshot()).requests[0].steps[1]).toMatchObject({ state: "succeeded", observedBase: "release" });
});

test("close re-reads evidence, rejects a new head, and permits fresh check and review trackers", async () => {
	const { store, session } = fixture();
	await checkRequest(session, "changed");
	await plan(session, "changed", { id: "review", kind: "review", target: { resource: PR, revision: HEAD } });
	let head = HEAD;
	let reviewPending = true;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async () => ({ status: "accepted", ref: GITHUB }),
		observe: async (_ref, context) =>
			context?.step.kind === "review"
				? { ...checkResult(head, "main", reviewPending ? "running" : "succeeded"), proof: undefined }
				: checkResult(head),
	});
	await handoffs.request("changed", "check");
	await handoffs.request("changed", "review");
	await handoffs.reconcile({ now: NOW });
	expect((await store.snapshot()).requests[0].steps.map(step => step.state)).toEqual(["succeeded", "running"]);
	head = NEW_HEAD;
	await expect(handoffs.verifyForClose("changed")).rejects.toThrow("Fresh GitHub proof");
	const stale = (await store.snapshot()).requests[0];
	expect(stale.currentTargets).toEqual([{ resource: PR, revision: NEW_HEAD }]);
	expect(stale.criteria[0].evidence).toBeUndefined();
	expect((await handoffs.reconcile({ now: NOW + 1 })).nextCheckAt).toBeUndefined();
	for (const kind of ["check", "review"] as const) {
		await plan(session, "changed", {
			id: `${kind}-new`,
			kind,
			supersedes: kind,
			target: { resource: PR, revision: NEW_HEAD },
		});
		expect((await handoffs.request("changed", `${kind}-new`)).status).toBe("accepted");
	}
	reviewPending = false;
	await handoffs.reconcile({ reopen: true });
	const revision = await handoffs.verifyForClose("changed");
	const finish = { type: "complete", requestId: "changed", reason: "Required checks and review verified" } as const;
	await session.operator({ type: "focus", requestIds: ["changed"] });
	await expect(session.apply(finish, revision)).rejects.toThrow("queue changed");
	await session.apply(finish, await handoffs.verifyForClose("changed"));
	expect((await store.snapshot()).requests[0]).toMatchObject({
		status: "completed",
		criteria: [{ evidence: { target: { revision: NEW_HEAD } } }],
	});
});

test("unavailable GitHub proof cannot close and the original tracker can reverify when service returns", async () => {
	const { store, session } = fixture();
	await checkRequest(session, "unavailable");
	let available = true;
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async () => ({ status: "accepted", ref: GITHUB }),
		observe: async () => (available ? checkResult() : undefined),
	});
	await handoffs.request("unavailable", "check");
	await handoffs.reconcile({ now: NOW });
	available = false;
	await expect(handoffs.verifyForClose("unavailable")).rejects.toThrow("Fresh GitHub proof");
	const uncertain = (await store.snapshot()).requests[0];
	expect(uncertain.criteria[0].evidence).toBeUndefined();
	expect(uncertain.steps[0].state).toBe("unknown");
	available = true;
	await handoffs.reconcile({ reopen: true });
	const commitment = await handoffs.verifyForClose("unavailable");
	await session.apply({ type: "complete", requestId: "unavailable", reason: "GitHub proof reverified" }, commitment);
	expect((await store.snapshot()).requests[0].status).toBe("completed");
});

test("a slow read cannot roll back a newer terminal's PR target or grant", async () => {
	const { store, session } = fixture();
	await checkRequest(session, "race");
	const other = store.openSession();
	sessions.push(other);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		dispatch: async () => ({ status: "accepted", ref: GITHUB }),
		observe: async () => {
			started.resolve();
			await release.promise;
			return checkResult(NEW_HEAD);
		},
	});
	await handoffs.request("race", "check");
	const pending = handoffs.reconcile({ now: NOW });
	try {
		await Promise.race([started.promise, pending]);
		await other.updateTarget(
			{ requestId: "race", target: { resource: PR, revision: THIRD_HEAD } },
			(await store.snapshot()).revision,
		);
		await plan(other, "race", {
			id: "third",
			kind: "check",
			supersedes: "check",
			target: { resource: PR, revision: THIRD_HEAD },
		});
	} finally {
		release.resolve();
	}
	expect((await pending).ready).toEqual([{ requestId: "race", stepId: "third" }]);
	const current = (await store.snapshot()).requests[0];
	expect(current.currentTargets).toEqual([{ resource: PR, revision: THIRD_HEAD }]);
	expect(current.grants.find(grant => grant.stepId === "third")?.revokedAt).toBeUndefined();
});

test("an interrupted merge tracker keeps its exact reference and backs off until the named owner lands it", async () => {
	const { store, session } = fixture();
	await request(session, "interrupted");
	await plan(session, "interrupted", {
		id: "merge",
		kind: "merge",
		mergeBase: "main",
		target: { resource: PR, revision: HEAD },
	});
	let available = true;
	let merged = false;
	let reads = 0;
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		reads++;
		if (!available) return { status: 1, stdout: "" };
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		expect(argv[1]).toBe("view");
		return prRow(HEAD, "main", merged ? "MERGED" : "OPEN");
	});
	const confirmed = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const ports: HandoffPorts = {
		isInteractive: () => true,
		observe: (ref, context) => adapter.observe(ref, context),
		deferredDispatch: true,
		dispatch: async (action, reservation) => {
			const ref = adapter.launchReference(action);
			if (!ref || !reservation) throw new Error("Missing original PR launch reference");
			await adapter.revalidateMerge(action);
			return session.confirmDispatch(
				reservation,
				async () => {
					confirmed.resolve();
					await release.promise;
					return adapter.dispatch(action);
				},
				{ reference: encodeObservationRef(ref) },
			);
		},
	};
	const launched = new ProjectHandoffs(store, session, ports).request("interrupted", "merge");
	try {
		const started = await Promise.race([confirmed.promise, launched]);
		if (started !== undefined) throw new Error("Merge tracking did not confirm");
		session.close();
		available = false;
		const reopened = store.openSession();
		sessions.push(reopened);
		const handoffs = new ProjectHandoffs(store, reopened, ports);
		const pending = await handoffs.reconcile({ now: NOW, reopen: true });
		expect(pending.nextCheckAt).toBe(NOW + INTERVAL);
		expect((await store.snapshot()).requests[0].steps[0]).toMatchObject({
			state: "unknown",
			reference: encodeObservationRef(GITHUB),
		});
		const readsAfterRestart = reads;
		await handoffs.reconcile({ now: NOW + 1 });
		expect(reads).toBe(readsAfterRestart);
		available = true;
		merged = true;
		expect((await handoffs.reconcile({ now: NOW + INTERVAL })).nextCheckAt).toBeUndefined();
		expect((await store.snapshot()).requests[0].steps[0]).toMatchObject({
			state: "succeeded",
			lastVerified: { proof: { kind: "merge-to-base", base: "main" } },
		});
	} finally {
		release.resolve();
		await launched;
	}
});

test("a late launch receipt is consumed once even when its original source is unavailable", async () => {
	const { store, session } = fixture();
	await request(session, "late-receipt");
	await plan(session, "late-receipt", { id: "build", kind: "build" });
	const address = { requestId: "late-receipt", stepId: "build" };
	const reservation = await session.reserve(address);
	const ref = { source: "crew", id: "exact-late-run" } as const;
	const reference = encodeObservationRef(ref);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const launch = session.dispatch(reservation, async () => {
		started.resolve();
		await release.promise;
		return { reference };
	});
	await Promise.race([started.promise, launch]);
	session.close();
	release.resolve();
	await launch;
	const reopened = store.openSession();
	sessions.push(reopened);
	let reads = 0;
	const handoffs = new ProjectHandoffs(store, reopened, {
		isInteractive: () => true,
		dispatch: async () => {
			throw new Error("Recovery must not start the original again");
		},
		observe: async observed => {
			expect(observed).toEqual(ref);
			return ++reads === 1 ? undefined : verified(ref);
		},
	});
	expect((await handoffs.reconcile({ now: NOW })).nextCheckAt).toBe(NOW + INTERVAL);
	const uncertain = await store.snapshot();
	expect(uncertain.events).toEqual([]);
	expect(uncertain.requests[0].steps[0]).toMatchObject({ state: "unknown", reference });
	await handoffs.reconcile({ now: NOW + 1 });
	expect(reads).toBe(1);
	expect((await handoffs.reconcile({ now: NOW + INTERVAL })).notices[0]?.state).toBe("succeeded");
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
	let state = "OPEN";
	let base = "main";
	const adapter = new NativeHandoffObservations(async (_tool, argv) => {
		if (argv[1] === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
		expect(argv[1]).toBe("view");
		return prRow(HEAD, base, state);
	});
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		resolveModel: () => CREW_INTENT,
		dispatch: action => adapter.dispatch(action),
		observe: (ref, context) => adapter.observe(ref, context),
	});
	await handoffs.request("proof", "check");
	await handoffs.reconcile({ reopen: true });
	expect((await store.snapshot()).requests[0].criteria.filter(item => item.evidence).map(item => item.id)).toEqual([
		"ci",
	]);
	expect((await handoffs.request("proof", "merge")).status).toBe("waiting");
	await handoffs.reconcile({ reopen: true });
	expect((await store.snapshot()).requests[0].criteria.filter(item => item.evidence).map(item => item.id)).toEqual([
		"ci",
	]);
	state = "MERGED";
	base = "other";
	const pending = (await store.snapshot()).requests[0];
	expect(await adapter.observe(GITHUB, { request: pending, step: pending.steps[1] })).toMatchObject({
		state: "failed",
		detail: expect.stringContaining("not the approved destination main"),
	});
	base = "main";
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
	const rows: { desired: WorkBoardRow[]; revision: number }[] = [];
	const handoffs = new ProjectHandoffs(store, session, {
		isInteractive: () => true,
		observe: async () => undefined,
		dispatch: async action => ({ status: "accepted", ref: { source: "native", id: action.requestId } }),
		boardOwner: ref => `agent:${ref.id}`,
		board: {
			sync: async (desired, _live, revision) => {
				rows.push({ desired: [...desired], revision });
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
	expect(rows[0].revision).toBe((await store.snapshot()).revision);
	expect(rows[0].desired.map(row => row.key)).toEqual([
		"feed:question:decision",
		"manual:question:decision",
		"manual:step:running",
	]);
	await session.operator({ type: "answer", requestId: "feed", questionId: "decision", answer: "Yes" });
	const second = await handoffs.reconcile({ now: NOW - 1, syncBoard: true });
	expect(second.waiting.map(item => item.requestId)).toEqual(["private", "manual"]);
	expect(rows[1].desired.map(row => row.key)).toEqual(["manual:question:decision", "manual:step:running"]);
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
	await open().sync(wanted, live, 1);
	await open().sync(wanted, live, 1);
	expect(writes).toHaveLength(1);
	const command = writes[0];
	const marker = command.verb === "wait" ? command.text.split(" ")[0] : "";
	lines.push(`  W. unrelated copy ${marker}`);
	await expect(open().sync([], live, 2)).rejects.toThrow("Ambiguous");
	expect(writes).toHaveLength(1);
	lines.pop();
	await open().sync([], live, 2);
	expect(inflightArgs(writes[1])).toEqual(["--file", "/fixture/board", "drop", marker]);
	expect(lines).toEqual(["  W. Outside question", "  R. 12:00 Feed-owned build"]);
});
