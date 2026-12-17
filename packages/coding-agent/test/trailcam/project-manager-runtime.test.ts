import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatProjectManagerStatus } from "../../src/trailcam/project-manager";
import { readNativeProjectHelper, writeNativeProjectHelper } from "../../src/trailcam/project-manager/artifacts";
import { parseProjectManagerOperator, projectManagerInput } from "../../src/trailcam/project-manager/routing";
import { projectManagerProfile } from "../../src/trailcam/project-manager/settings";
import { ProjectStore } from "../../src/trailcam/project-manager/store";

const resource = { resource: "https://github.com/example/repo/pull/2", revision: "a21" };
const trigger = { event: "Required checks arrive", checkAt: "2030-01-01T00:00:00.000Z" };

test("direct PM addresses are bounded and a dedicated conversation leaves other addresses and slash commands alone", () => {
	expect(projectManagerInput("talk about @pm", undefined, false, false)).toBeUndefined();
	expect(projectManagerInput("@pm-bot hi", undefined, false, true)).toBeUndefined();
	expect(projectManagerInput("@hermes hi", undefined, false, true)).toBeUndefined();
	expect(projectManagerInput("/room status", undefined, false, true)).toBeUndefined();
	expect(projectManagerInput("/pms hi", undefined, false, false)).toBeUndefined();
	expect(projectManagerInput("next step?", undefined, false, true)).toEqual({ kind: "message", text: "next step?" });
	expect(projectManagerInput("@PM /pm grant R check", undefined, false, true)).toEqual({
		kind: "message",
		text: "/pm grant R check",
	});
	expect(
		projectManagerInput("/pm grant R check", [{ type: "paste", n: 1, content: "/pm grant R check" }], false, false),
	).toEqual({ kind: "invalid" });
	expect(projectManagerInput("/pm grant R check", undefined, true, false)).toEqual({ kind: "invalid" });
});

test("typed holds and operator answers from different conversations change one queue and its still-waiting list", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-routing-"));
	const store = new ProjectStore(dir);
	const terminal = store.openSession();
	const foreground = new ProjectStore(dir).openSession();
	try {
		await terminal.apply({
			type: "create",
			request: {
				id: "R",
				title: "Candidate",
				outcome: "Review current head",
				exclusions: ["Do not merge"],
				decisionMaker: "operator",
				owner: "PM",
				trigger,
				dependencies: [],
				allowedKinds: ["check"],
				criteria: [
					{
						id: "verified",
						description: "Pass required checks",
						proof: { description: "Green on exact head", source: "manual", target: resource },
					},
				],
			},
		});
		await terminal.apply({
			type: "plan",
			requestId: "R",
			step: {
				id: "check",
				kind: "check",
				target: resource,
				owner: "PM",
				trigger,
				proof: "Exact head",
				failure: "Inspect failed check",
			},
		});
		await terminal.apply({
			type: "ask",
			requestId: "R",
			question: { id: "scope", prompt: "Is this the final target?", owner: "PM", approval: true },
		});
		const waiting = formatProjectManagerStatus(await store.snapshot());
		expect(waiting).toContain("Still waiting on you:");
		expect(waiting).toContain("Green on exact head (manual; https://github.com/example/repo/pull/2 @ a21)");
		expect(waiting).toContain("Exclusions: Do not merge");
		for (const command of parseProjectManagerOperator("answer R scope yes") ?? []) await foreground.operator(command);
		for (const command of parseProjectManagerOperator("hold R Wait for maintenance") ?? [])
			await foreground.operator(command);
		const changed = formatProjectManagerStatus(await store.snapshot());
		expect(changed).not.toContain("Still waiting on you:");
		expect(changed).toContain("answer recorded; waiting for receipt from PM");
		expect(changed).toContain("held: Wait for maintenance");
		expect(changed).toContain("not authorized");
	} finally {
		foreground.close();
		terminal.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("workspace settings alone cannot opt in to an existing private profile", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-profile-"));
	try {
		const settings = {
			getAgentDir: () => dir,
			getPersistedGlobalSettings: () => ({}),
			getProjectSettings: () => ({ projectManager: { enabled: true, workBoard: true } }),
		};
		expect(projectManagerProfile(settings)).toBeUndefined();
		expect(
			projectManagerProfile({
				...settings,
				getPersistedGlobalSettings: () => ({ projectManager: { enabled: true } }),
			}),
		).toEqual({ dir, workBoard: false });
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a native helper result survives reopening, but a duplicate feeder event cannot supply the result", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-receipt-"));
	const id = "3cef7d1c-835d-403c-8df6-b2061050a859";
	const ref = { source: "native" as const, id };
	try {
		const store = new ProjectStore(dir);
		const session = store.openSession();
		try {
			await session.apply({
				type: "create",
				request: {
					id: "R",
					title: "Request",
					outcome: "Prepare draft",
					exclusions: [],
					dependencies: [],
					owner: "PM",
					decisionMaker: "operator",
					trigger,
					criteria: [
						{
							id: "draft",
							description: "Draft a report",
							proof: { description: "Private file", source: "manual", target: resource },
						},
					],
				},
			});
			await session.apply({
				type: "plan",
				requestId: "R",
				step: {
					id: "H",
					kind: "helper",
					helperKind: "interview",
					target: resource,
					owner: "PM",
					trigger,
					proof: "Interview questions",
					failure: "Check the native helper",
				},
			});
		} finally {
			session.close();
		}
		const event = {
			id: "fixture-event",
			requestId: "R",
			stepId: "H",
			source: "native",
			reference: `native:${id}`,
			summary: "Unverified report from feeder",
		};
		await store.recordEvent(event);
		await store.recordEvent(event);
		expect(await readNativeProjectHelper(dir, id)).toBeUndefined();
		await writeNativeProjectHelper(dir, {
			address: { requestId: "R", stepId: "H" },
			owner: "PM",
			output: "Observed draft result",
			observation: {
				id: "observed-fixture",
				ref,
				observedAt: 1,
				state: "running",
				detail: "Waiting for requested receipt",
			},
		});
		expect((await new ProjectStore(dir).snapshot()).events).toHaveLength(1);
		expect(await readNativeProjectHelper(dir, id)).toMatchObject({
			output: "Observed draft result",
			observation: { state: "running" },
		});
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});
