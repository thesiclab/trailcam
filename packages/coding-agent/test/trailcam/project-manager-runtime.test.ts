import { expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type } from "@thesiclab/trailcam-omptype";
import type { AgentTool, AgentToolContext } from "@thesiclab/trailcam-agent-core";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolDefinition,
} from "../../src/extensibility/extensions/types";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { noteCall } from "../../src/trailcam/hooks/call-reason";
import type { SingleResult } from "../../src/task/task-details";
import {
	formatProjectManagerStatus,
	projectManagerExtension,
	projectManagerQueue,
	routeProjectManagerInput,
} from "../../src/trailcam/project-manager";
import {
	readNativeProjectHelper,
	stageCrewSpec,
	writeNativeProjectHelper,
} from "../../src/trailcam/project-manager/artifacts";
import type { ProjectRequestInput, ProjectStepInput } from "../../src/trailcam/project-manager/domain";
import { type ProjectManagerHost, projectManagerHosts } from "../../src/trailcam/project-manager/native";
import { parseProjectManagerOperator, projectManagerInput } from "../../src/trailcam/project-manager/routing";
import { projectManagerProfile } from "../../src/trailcam/project-manager/settings";
import { type ProjectSession, ProjectStore } from "../../src/trailcam/project-manager/store";
import { ChangesPage } from "../../src/ui/scene/changes-page";
import { KioskPage } from "../../src/ui/scene/kiosk-page";
import { Places } from "../../src/ui/scene/page";
import { signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { initTheme } from "../../src/ui/theme/service";
import { InflightWorkBoard, type WorkBoardRow } from "../../src/trailcam/project-manager/work-board";

const resource = { resource: "https://github.com/example/repo/pull/2", revision: "a21" };
const trigger = { event: "Required checks arrive", checkAt: "2030-01-01T00:00:00.000Z" };
const sha = "a".repeat(40);
const github = { ...resource, revision: sha };

function runtime(
	dir: string,
	options: {
		workBoard?: boolean;
		command?: ProjectManagerHost["command"];
		confirm?: ExtensionContext["ui"]["confirm"];
		input?: ExtensionContext["ui"]["input"];
		redact?: (text: string) => string;
		helper?: ProjectManagerHost["helper"];
		startHelper?: ProjectManagerHost["startHelper"];
		sessionManager?: SessionManager;
	} = {},
) {
	const handlers = new Map<string, ExtensionHandler<unknown>>();
	const tools = new Map<string, ToolDefinition>();
	const pickups = {
		board: Promise.withResolvers<string>(),
		dispatch: Promise.withResolvers<string>(),
	};
	const listeners = new Set<(message: string) => void>();
	let sessionId = "fixture";
	const ctx = {
		agent: { kind: "main" },
		mode: "tui",
		hasUI: true,
		modelRegistry: { getAll: () => [] },
		redactJobLabel: options.redact,
		sessionManager: options.sessionManager ?? { getSessionId: () => sessionId },
		ui: {
			notify: (message: string) => {
				for (const listener of listeners) listener(message);
			},
			setStatus: () => {},
			confirm: options.confirm ?? (async () => true),
			input: options.input,
		},
	} as unknown as ExtensionContext;
	const host = {
		settings: {
			getAgentDir: () => dir,
			getPersistedGlobalSettings: () => ({ projectManager: { enabled: true, workBoard: options.workBoard } }),
			persistedGlobalView: () => ({ getModelRole: () => undefined }),
		},
		session: { isDisposed: false },
		command:
			options.command ??
			(async () => {
				throw new Error("Unexpected native command");
			}),
		helper: options.helper,
		startHelper: options.startHelper,
	} as unknown as ProjectManagerHost;
	projectManagerHosts.set(ctx.sessionManager, host);
	projectManagerExtension({
		on: (name: string, handler: ExtensionHandler<unknown>) => handlers.set(name, handler),
		registerCommand: () => {},
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		sendMessage: ({ details }: { details?: { type: keyof typeof pickups; handoffId: string } }) => {
			if (details) pickups[details.type].resolve(details.handoffId);
		},
	} as unknown as ExtensionAPI);
	const emit = (type: string) => handlers.get(type)?.({ type }, ctx);
	function notice(part: string) {
		const { resolve, promise } = Promise.withResolvers<string>();
		const listener = (message: string) => {
			if (!message.includes(part)) return;
			listeners.delete(listener);
			resolve(message);
		};
		listeners.add(listener);
		return promise;
	}
	function submit(text: string, expectedNotice: string) {
		const next = notice(expectedNotice);
		routeProjectManagerInput(ctx.sessionManager)!.submit({ kind: "command", text });
		return next;
	}
	return {
		ctx,
		emit,
		notice,
		submit,
		pickups,
		switchSession: () => {
			sessionId = "other";
			emit("session_switch");
		},
		pickup: tools.get("project_manager_handoff")!,
		handoff: (handoffId: string) =>
			tools.get("project_manager_handoff")!.execute("fixture", { handoffId }, undefined, undefined, ctx),
		close: () => {
			emit("session_shutdown");
			projectManagerHosts.delete(ctx.sessionManager);
		},
	};
}

async function createRequest(queue: ProjectSession, overrides: Partial<ProjectRequestInput> = {}) {
	await queue.apply({
		type: "create",
		request: {
			id: "R",
			title: "Private candidate",
			outcome: "Verify candidate",
			exclusions: [],
			decisionMaker: "operator",
			owner: "PM",
			trigger,
			dependencies: [],
			allowedKinds: ["verify", "check", "build", "merge", "helper"],
			criteria: [
				{
					id: "proof",
					description: "Verify exact head",
					proof: { description: "Reviewed artifact", source: "manual", target: resource },
				},
			],
			...overrides,
		},
	});
}

async function plan(queue: ProjectSession, step: Pick<ProjectStepInput, "id" | "kind"> & Partial<ProjectStepInput>) {
	await queue.apply({
		type: "plan",
		requestId: "R",
		step: { target: resource, owner: "operator", trigger, proof: "Exact target", failure: "Investigate", ...step },
	});
}

async function until(condition: () => boolean) {
	for (let count = 0; count < 100 && !condition(); count++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
	expect(condition()).toBe(true);
}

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

test("operator grant and revoke batches leave all authority unchanged if a step is missing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-batch-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const terminal = runtime(dir);
	try {
		await createRequest(queue);
		await plan(queue, { id: "one", kind: "verify" });
		await plan(queue, { id: "three", kind: "verify", dedupeKey: "three" });
		terminal.emit("session_start");
		await terminal.submit("grant R one missing three", "No such step");
		expect((await store.snapshot()).requests[0].grants).toEqual([]);
		await terminal.submit("grant R one three", "Queue updated");
		const before = (await store.snapshot()).requests[0].grants;
		await terminal.submit("revoke R one missing three", "missing");
		expect((await store.snapshot()).requests[0].grants).toEqual(before);
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("cancelled switch, fork and tree guards leave the same private PM instance available", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-transition-"));
	const terminal = runtime(dir);
	try {
		terminal.emit("session_start");
		await terminal.submit("open", "Queue is empty");
		for (const before of ["session_before_switch", "session_before_branch", "session_before_tree"]) {
			// A second guard vetoes the operation after the PM's pre-event has returned.
			terminal.emit(before);
			expect(routeProjectManagerInput(terminal.ctx.sessionManager)?.dedicated).toBe(true);
		}
		terminal.switchSession();
		expect(routeProjectManagerInput(terminal.ctx.sessionManager)?.dedicated).toBe(false);
	} finally {
		terminal.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("manual verification and status use the current proof target after a PR moves", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-verify-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const terminal = runtime(dir);
	try {
		await createRequest(queue);
		await queue.updateTarget({ requestId: "R", target: github });
		await plan(queue, { id: "current", kind: "verify", target: github });
		terminal.emit("session_start");
		const status = await terminal.submit("status", "Verify exact head");
		expect(status).toContain(`manual; ${github.resource} @ ${github.revision}`);
		expect(status).not.toContain(`manual; ${resource.resource} @ ${resource.revision}`);
		await terminal.submit("verify R current proof review-link Verified current head", "Verified operator evidence");
		expect((await store.snapshot()).requests[0].criteria[0].evidence).toMatchObject({
			reference: "review-link",
			target: github,
		});
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("Crew grant keeps the exact locally reviewed bytes even if the source changes during approval", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-grant-"));
	const source = join(dir, "spec.txt");
	const original = Buffer.from("Build only the approved change.\r\n");
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	let shown = "";
	const terminal = runtime(dir, {
		confirm: async (_title, details) => {
			shown = details;
			await writeFile(source, "Unreviewed replacement.");
			return true;
		},
	});
	try {
		await writeFile(source, original);
		await createRequest(queue);
		await plan(queue, { id: "build", kind: "build", target: { resource: dir, revision: sha }, crewSpec: source });
		terminal.emit("session_start");
		await terminal.submit("grant R build", "Queue updated");
		const snapshot = (await store.snapshot()).requests[0].grants[0].crewSpecSnapshot!;
		expect(shown).toContain(`Spec source: ${source}`);
		expect(shown).toContain(`Frozen copy: ${snapshot}`);
		expect(shown).toContain(createHash("sha256").update(original).digest("hex"));
		expect(shown).toContain("Build only the approved change.");
		expect(await readFile(snapshot)).toEqual(original);
		expect((await stat(snapshot)).mode & 0o777).toBe(0o400);
		expect(await readFile(source, "utf8")).toBe("Unreviewed replacement.");
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("Crew spec staging refuses symlinks, directories and oversized files", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-spec-"));
	try {
		const source = join(dir, "large.txt");
		const link = join(dir, "link.txt");
		const folder = join(dir, "folder");
		await mkdir(folder);
		await writeFile(source, "x".repeat(32_001));
		await symlink(source, link);
		await expect(stageCrewSpec(dir, link)).rejects.toMatchObject({ code: "ELOOP" });
		await expect(stageCrewSpec(dir, folder)).rejects.toThrow("regular file");
		await expect(stageCrewSpec(dir, source)).rejects.toThrow("32,000");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("approving a board mutation after another terminal opts out never publishes the old question", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-board-approval-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const attempted: string[] = [];
	const published: string[] = [];
	const terminal = runtime(dir, {
		workBoard: true,
		command: async (_tool, [verb, text], _signal, confirm) => {
			if (verb === "show") return { status: 0, stdout: "In flight (/fixture): newest block now, ok\n" };
			attempted.push(verb);
			// Approval is still open when the other terminal stops sharing this request.
			await queue.operator({ type: "board", requestId: "R" });
			const start = async () => {
				published.push(text);
				return { content: [], details: undefined };
			};
			await (confirm ? confirm(start) : start());
			return { status: 0, stdout: "" };
		},
	});
	try {
		await createRequest(queue);
		await queue.apply({
			type: "ask",
			requestId: "R",
			question: { id: "q", prompt: "Private board question?", owner: "PM" },
		});
		await queue.operator({ type: "board", requestId: "R", workBoard: { ticket: "TEST-1" } });
		terminal.emit("session_start");
		const result = await terminal.handoff(await terminal.pickups.board.promise);
		expect(result.isError).toBe(true);
		expect(attempted).toEqual(["wait"]);
		expect(published).toEqual([]);
		expect((await store.snapshot()).requests[0].workBoard).toBeUndefined();
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("board ticket changes replace both waiting and running labels, not unrelated rows", async () => {
	const lines = ["  W. Independent question", "  R. 12:00 External build  [owner agent:other]"];
	const board = new InflightWorkBoard("test", async command => {
		switch (command.verb) {
			case "show":
				return { status: 0, stdout: `In flight (/fixture): newest block now, ok\n${lines.join("\n")}\n` };
			case "wait":
				lines.push(`  W. ${command.text}`);
				break;
			case "start":
				lines.push(`  R. 12:01 ${command.text}  [owner ${command.owner}]`);
				break;
			case "drop": {
				const at = lines.findIndex(line => line.includes(command.marker));
				if (at < 0) throw new Error("No matching row");
				lines.splice(at, 1);
				break;
			}
			default:
				throw new Error(`Unexpected board command: ${command.verb}`);
		}
		return { status: 0, stdout: "" };
	});
	const live = () => true;
	const rows = (ticket: string): WorkBoardRow[] => [
		{ state: "waiting", key: "question", text: `${ticket}: Select candidate` },
		{ state: "running", key: "build", text: `${ticket}: Build`, owner: "agent:pm" },
	];
	await board.sync(rows("OLD-1"), live, 1);
	await board.sync(rows("NEW-2"), live, 2);
	await board.sync(rows("NEW-2"), live, 2);
	expect(lines.map(line => line.replace(/\[pm:[^\]]+\] /, ""))).toEqual([
		"  W. Independent question",
		"  R. 12:00 External build  [owner agent:other]",
		"  W. NEW-2: Select candidate",
		"  R. 12:01 NEW-2: Build  [owner agent:pm]",
	]);
});

test("idle interactive PM checks a pending PR when due, then removes its next wake on shutdown", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-timer-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	let checks = 0;
	const terminal = runtime(dir, {
		command: async (_tool, args) => {
			if (args[1] === "checks") {
				checks++;
				return { status: 8, stdout: '[{"bucket":"pending"}]' };
			}
			return {
				status: 0,
				stdout: JSON.stringify({ headRefOid: sha, baseRefName: "main", isDraft: false, state: "OPEN" }),
			};
		},
	});
	vi.useFakeTimers({ now: Date.parse("2026-12-16T00:00:00Z") });
	try {
		await createRequest(queue);
		await plan(queue, { id: "check", kind: "check", target: github });
		await queue.operator({ type: "grant", requestId: "R", stepId: "check" });
		await queue.dispatch(await queue.reserve({ requestId: "R", stepId: "check" }), () => ({
			reference: `github:${github.resource}`,
		}));
		terminal.emit("session_start");
		await until(() => checks === 1 && vi.getTimerCount() === 1);
		const due = (await store.snapshot()).requests[0].steps[0].trigger.checkAt!;
		vi.advanceTimersByTime(Date.parse(due) - Date.now() - 1);
		expect(checks).toBe(1);
		vi.advanceTimersByTime(1);
		await until(() => checks === 2 && vi.getTimerCount() === 1);
		terminal.close();
		expect(vi.getTimerCount()).toBe(0);
		vi.runOnlyPendingTimers();
		expect(checks).toBe(2);
	} finally {
		terminal.close();
		queue.close();
		vi.useRealTimers();
		await rm(dir, { force: true, recursive: true });
	}
});

test("merge pickup tells the named owner to land externally and waits for GitHub proof", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-merge-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const actions: string[] = [];
	let merged = false;
	const terminal = runtime(dir, {
		command: async (_tool, [, action]) => {
			actions.push(action);
			if (action === "checks") return { status: 0, stdout: '[{"bucket":"pass"}]' };
			if (action !== "view") throw new Error(`Unexpected GitHub mutation: ${action}`);
			return {
				status: 0,
				stdout: JSON.stringify({
					headRefOid: sha,
					baseRefName: "main",
					isDraft: false,
					state: merged ? "MERGED" : "OPEN",
					mergeable: "MERGEABLE",
					mergeCommit: merged ? { oid: "b".repeat(40) } : null,
					reviewDecision: "APPROVED",
					reviews: [
						{
							author: { login: "reviewer" },
							submittedAt: "2026-12-01T00:00:00Z",
							state: "APPROVED",
							commit: { oid: sha },
						},
					],
				}),
			};
		},
	});
	try {
		await createRequest(queue, {
			criteria: [
				{
					id: "landed",
					description: "Land exact head in main",
					proof: {
						description: "Merged PR",
						source: "github",
						target: github,
						kind: "merge-to-base",
						base: "main",
					},
				},
			],
		});
		await plan(queue, { id: "land", kind: "merge", target: github, owner: "Release owner", mergeBase: "main" });
		terminal.emit("session_start");
		await terminal.submit("grant R land", "Queue updated");
		const waiting = terminal.notice("Project Manager did not start a merge");
		await terminal.handoff(await terminal.pickups.dispatch.promise);
		expect(await waiting).toContain(`Waiting for Release owner to merge ${github.resource} at ${sha} into main`);
		const pending = (await store.snapshot()).requests[0];
		expect(pending.steps[0]).toMatchObject({ state: "running", reference: `github:${github.resource}` });
		expect(pending.criteria[0].evidence).toBeUndefined();
		merged = true;
		await terminal.submit("refresh", "GitHub reports merge");
		expect((await store.snapshot()).requests[0].criteria[0].evidence).toMatchObject({
			proof: { kind: "merge-to-base", base: "main" },
		});
		expect(actions).not.toContain("merge");
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
});

test("a finished native helper shows report ready until its named owner acknowledges receipt", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-helper-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const result = Promise.withResolvers<SingleResult>();
	const terminal = runtime(dir, {
		helper: (_kind, _assignment, _signal, start) => start(),
		startHelper: () => result.promise,
	});
	try {
		await createRequest(queue, {
			criteria: [
				{
					id: "delivered",
					description: "Deliver to the spec owner",
					proof: { description: "Helper receipt", source: "native", target: resource, kind: "helper-receipt" },
				},
			],
		});
		await plan(queue, { id: "helper", kind: "helper", owner: "Spec owner" });
		terminal.emit("session_start");
		await terminal.submit("grant R helper", "Queue updated");
		const tracked = terminal.notice("tracking native:");
		await terminal.handoff(await terminal.pickups.dispatch.promise);
		await tracked;
		const ready = terminal.notice("Native report available");
		result.resolve({
			index: 0,
			id: "helper",
			agent: "task",
			agentSource: "bundled",
			task: "Provide focused notes",
			exitCode: 0,
			output: "Exact private helper report",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
		});
		await ready;
		const pending = (await store.snapshot()).requests[0];
		expect(pending.steps[0]).toMatchObject({ state: "running", reportReady: true });
		expect(pending.criteria[0].evidence).toBeUndefined();
		expect(await terminal.submit("status", "report ready; awaiting receipt")).toContain("Spec owner");
		const delivered = terminal.notice("Native report delivered to Spec owner");
		await terminal.submit("received R helper", "Exact private helper report");
		await delivered;
		const received = (await store.snapshot()).requests[0];
		expect(received.steps[0].state).toBe("succeeded");
		expect(received.steps[0].reportReady).toBeUndefined();
		expect(received.criteria[0].evidence).toMatchObject({ proof: { kind: "helper-receipt" } });
	} finally {
		terminal.close();
		queue.close();
		await rm(dir, { force: true, recursive: true });
	}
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

test("a launch that needs approval says why the agent picked it up, after a short reason went back once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-why-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const manager = SessionManager.inMemory(dir);
	const authStorage = await AuthStorage.create(join(dir, "auth.db"));
	const runner = new ExtensionRunner([], new ExtensionRuntime(), dir, manager, new ModelRegistry(authStorage));
	const titles: string[] = [];
	const launch = Promise.withResolvers<void>();
	const context = {
		sessionManager: manager,
		settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
	} as unknown as AgentToolContext;
	const asking = (name: string, execute: AgentTool["execute"]) =>
		new ExtensionToolWrapper(
			{ name, label: name, description: name, parameters: type({}), approval: "exec", execute } as AgentTool,
			runner,
		);
	const terminal = runtime(dir, {
		sessionManager: manager,
		helper: (_kind, _assignment, signal, start) =>
			asking("task", () => start()).execute("pm-1", {}, signal, undefined, context),
		startHelper: () => new Promise(() => {}),
	});
	const ui = Object.create(runner.getUIContext(), {
		select: {
			value: async (title: string) => {
				titles.push(title);
				if (title.startsWith("Allow tool: task")) launch.resolve();
				return "Approve";
			},
		},
	});
	runner.initialize({} as never, {} as never, undefined, ui, "tui");
	try {
		await createRequest(queue);
		await plan(queue, { id: "helper", kind: "helper", owner: "Spec owner" });
		terminal.emit("session_start");
		await terminal.submit("grant R helper", "Queue updated");
		const handoffId = await terminal.pickups.dispatch.promise;
		const { name: toolName } = terminal.pickup;
		const pickup = asking(toolName, (id, _params, signal) =>
			terminal.pickup.execute(id, { handoffId }, signal, undefined, terminal.ctx),
		);
		const call = (toolCallId: string) => {
			const input = { handoffId };
			noteCall(
				{ type: "tool_call", toolName, toolCallId, input, intent: "Picking up" } as ToolCallEvent,
				terminal.ctx,
			);
			return pickup.execute(toolCallId, input, undefined, undefined, context);
		};
		await expect(call("first")).rejects.toThrow("Send the same call again");
		expect(titles).toEqual([]);
		await call("second");
		await launch.promise;
		expect(titles.map(title => title.split("\n").slice(0, 2))).toEqual([
			["Allow tool: project_manager_handoff", "Why: Picking up."],
			["Allow tool: task", "Why: Picking up."],
		]);
	} finally {
		terminal.close();
		queue.close();
		authStorage.close();
		await rm(dir, { force: true, recursive: true });
	}
});

/** The Kiosk page over the real queue of `terminal`, driven by keys. */
function kioskBoard(terminal: { ctx: ExtensionContext }, dialog = () => false) {
	initTheme();
	const changes = new ChangesPage(
		() => [],
		() => "/fixture",
	);
	const page = new KioskPage(
		{
			current: () => "chat",
			changesOwner: () => "chat",
			live: () => [
				{ id: "chat", name: "Samples", questions: dialog() ? [{ id: "d", text: "Paint it?", dialog: true }] : [] },
			],
			projects: () => projectManagerQueue(terminal.ctx.sessionManager),
			board: async () => ({ config: {}, facts: [] }),
			saved: async () => [],
			chat() {},
			link() {},
		},
		changes,
	);
	const places = new Places(
		{ kiosk: page, home: changes, item17: changes, memory: changes, helpers: changes },
		() => true,
		"kiosk",
	);
	places.begin();
	const text = (width = 80) =>
		page
			.body({ width, height: 24, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
			.rows.map(row => Bun.stripANSI(row))
			.join("\n");
	const press = (id: string) => places.key({ kind: "press", id, raw: "" });
	/** Only the rows in view. The pane scrolls to what the page reveals after it drew once. */
	const screen = async (width = 80, height = 22) => {
		const draw = () => places.pane(width)!.rows(width, height, () => ({ rows: [] })).rows;
		draw();
		await Promise.resolve();
		return draw()
			.map(row => Bun.stripANSI(row))
			.join("\n");
	};
	/** Click the row in view that holds `name`, at the pane's own scroll position. */
	const click = (name: string, width = 80, height = 22) => {
		const { rows, actions } = places.pane(width)!.rows(width, height, () => ({ rows: [] }));
		const at = rows.findIndex(row => Bun.stripANSI(row).includes(name));
		const action = actions?.find(item => item.row === at);
		action?.run();
		return !!action;
	};
	const see = async (pattern: RegExp) => {
		// Longer than one refresh of the board.
		for (let n = 0; n < 1000 && !pattern.test(text()); n++) await Bun.sleep(5);
		expect(text()).toMatch(pattern);
	};
	/** Move the marker to a named action of the picked request and run it. */
	const run = async (name: string) => {
		for (let n = 0; n < 10; n++) press("left");
		for (let n = 0; n < 10 && !text().includes(`→ ${name}`); n++) press("right");
		expect(text()).toContain(`→ ${name}`);
		press("enter");
	};
	return { page, text, screen, press, click, scroll: places.scroll, see, run, close: () => places.dispose() };
}

async function boardFixture(options: Parameters<typeof runtime>[1] = {}) {
	const dir = await mkdtemp(join(tmpdir(), "trailcam-pm-board-"));
	const store = new ProjectStore(dir);
	const queue = store.openSession();
	const terminal = runtime(dir, options);
	await createRequest(queue);
	await createRequest(queue, { id: "S", title: "Second candidate" });
	await queue.apply({
		type: "ask",
		requestId: "R",
		question: { id: "color", prompt: "Which color?", owner: "PM" },
	});
	return {
		store,
		queue,
		terminal,
		order: async () => (await store.snapshot()).requests.map(request => request.id),
		async dispose() {
			terminal.close();
			queue.close();
			await rm(dir, { force: true, recursive: true });
		},
	};
}

test("Kiosk board reorders, holds and focuses the same queue as /pm, and offers no way to start work", async () => {
	const { store, queue, terminal, order, dispose } = await boardFixture();
	await plan(queue, { id: "ship", kind: "verify" });
	const board = kioskBoard(terminal);
	try {
		await board.see(/In flight/);
		expect(board.text()).not.toContain("Project Manager");
		board.press("p");
		expect(board.text()).toContain("In flight");
		terminal.emit("session_start");
		board.close();
		const live = kioskBoard(terminal);
		try {
			await live.see(/P · Project Manager \(2 open, 1 needs you\)/);
			live.press("p");
			expect(live.text()).toMatch(
				/1\. Private candidate · needs you[\s\S]*ship \(verify, not authorized\)[\s\S]*2\. Second/,
			);
			expect(live.text()).not.toMatch(/grant|authorize |cancel|start/i);
			await live.run("Move down");
			await live.see(/1\. Second candidate[\s\S]*2\. Private candidate/);
			expect(await order()).toEqual(["S", "R"]);
			await live.run("Hold");
			await live.see(/On hold: Held by operator/);
			await live.run("Resume");
			await live.see(/→ Hold/);
			expect((await store.snapshot()).requests[1]!.hold).toBeUndefined();
			await live.run("Only this request");
			await live.see(/Second candidate · on hold/);
			expect((await store.snapshot()).focus).toEqual(["R"]);
			await live.run("All requests");
			await live.see(/Second candidate\n/);
			expect((await store.snapshot()).focus).toBeUndefined();
			expect((await store.snapshot()).requests.flatMap(request => request.grants)).toEqual([]);
			live.press("escape");
			expect(live.text()).toContain("In flight");
		} finally {
			live.close();
		}
	} finally {
		await dispose();
	}
});

test("Kiosk board refuses a change made on an old copy of the queue, then shows the new one", async () => {
	const { queue, terminal, order, dispose } = await boardFixture();
	terminal.emit("session_start");
	const board = kioskBoard(terminal);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		await createRequest(queue, { id: "T", title: "Third candidate" });
		await board.run("Move down");
		await board.see(/nothing was saved[\s\S]*3\. Third candidate/);
		expect(await order()).toEqual(["R", "S", "T"]);
	} finally {
		board.close();
		await dispose();
	}
});

test("Kiosk board saves an answer only after its confirmation, and only while the question still stands", async () => {
	let confirmed = false;
	let shown = "";
	let typing = async () => {};
	const { store, queue, terminal, dispose } = await boardFixture({
		input: async () => {
			await typing();
			return "Green";
		},
		confirm: async (_title, details) => {
			shown = details;
			return confirmed;
		},
	});
	terminal.emit("session_start");
	const dialog = signal(true);
	const board = kioskBoard(terminal, dialog);
	const answer = async () =>
		(await store.snapshot()).requests.find(request => request.id === "R")!.questions[0]!.answer;
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		await board.run("Answer: Which color?");
		await board.see(/Answer that one first/);
		expect(shown).toBe("");
		dialog.set(false);
		expect(board.text()).not.toContain("Answer that one first");
		dialog.set(true); // Another dialog is not the one the message was about.
		expect(board.text()).not.toContain("Answer that one first");
		dialog.set(false);
		await board.run("Answer: Which color?");
		await board.see(/Nothing changed\./);
		expect(shown).toMatch(/Which color\?\s+Green/);
		expect(await answer()).toBeUndefined();
		confirmed = true;
		// Another window answers first: the typed answer must not replace it.
		typing = () => queue.operator({ type: "answer", requestId: "R", questionId: "color", answer: "Blue" });
		await board.run("Answer: Which color?");
		await board.see(/nothing was saved/);
		expect(await answer()).toBe("Blue");
		await queue.apply({ type: "ask", requestId: "R", question: { id: "size", prompt: "Which size?", owner: "PM" } });
		await board.see(/Answer: Which size\?/);
	} finally {
		board.close();
		await dispose();
	}
}, 10_000);

test("Kiosk board keeps its marker on one request and action while the queue moves", async () => {
	const { store, queue, terminal, order, dispose } = await boardFixture();
	terminal.emit("session_start");
	await createRequest(queue, { id: "T", title: "Third candidate" });
	const board = kioskBoard(terminal);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		// Another window moves S to the top before this one picked anything.
		await queue.operator({ type: "prioritize", requestId: "S" });
		await board.see(/› 2\. Private candidate/);
		await board.run("Hold");
		await board.see(/→ Resume/);
		expect((await store.snapshot()).requests.filter(request => request.hold).map(request => request.id)).toEqual([
			"R",
		]);
		await board.run("Move down");
		await board.see(/› 3\. Private candidate/);
		// Move down is gone at the bottom; Enter again must not turn into Move up.
		board.press("enter");
		await board.see(/Pick an action/);
		expect(await order()).toEqual(["S", "T", "R"]);
	} finally {
		board.close();
		await dispose();
	}
}, 10_000);

test("Kiosk board keeps the chosen action and a refusal in view on long requests and long queues", async () => {
	const { queue, terminal, dispose } = await boardFixture();
	terminal.emit("session_start");
	for (let n = 0; n < 9; n++) await plan(queue, { id: `step${n}`, kind: "verify", dedupeKey: `step${n}` });
	for (let n = 0; n < 24; n++) await createRequest(queue, { id: `N${n}`, title: `Later ${n}` });
	const long = `Which color? ${"Consider the shade. ".repeat(120)}Decide now.`;
	await queue.apply({ type: "ask", requestId: "N23", question: { id: "long", prompt: long, owner: "PM" } });
	const board = kioskBoard(terminal);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		for (const width of [80, 48])
			for (let n = 0; n < 5; n++) {
				expect(await board.screen(width)).toMatch(/› 1\. Private candidate[\s\S]*→ /);
				board.press(width === 80 ? "right" : "left");
			}
		for (let n = 0; n < 30; n++) board.press("down");
		// A question is shown whole, and an action below it can still be seen.
		expect(board.text()).toContain("Decide now.");
		await board.run("Hold");
		await board.see(/→ Resume/);
		expect(await board.screen()).toContain("→ Resume");
		await createRequest(queue, { id: "Z", title: "Last candidate" });
		board.press("enter");
		await board.see(/nothing was saved/);
		expect(await board.screen()).toContain("nothing was saved");
	} finally {
		board.close();
		await dispose();
	}
}, 10_000);

test("Kiosk board says when another dialog holds up an answer, and masks the question in its confirmation", async () => {
	const confirmation = Promise.withResolvers<boolean>();
	let shown = "";
	const { store, terminal, dispose } = await boardFixture({
		redact: text => text.replaceAll("color", "#MASK#"),
		input: async () => "Green",
		confirm: (_title, details) => {
			shown = details;
			return confirmation.promise;
		},
	});
	terminal.emit("session_start");
	const dialog = signal(false);
	const board = kioskBoard(terminal, dialog);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		await board.run("Answer: Which #MASK#?");
		await until(() => shown !== "");
		expect(shown).toBe("Which #MASK#?\n\nGreen");
		expect(board.text()).not.toContain("not saved yet");
		dialog.set(true); // An approval came first; the confirmation waits behind it.
		expect(await board.screen()).toContain("not saved yet");
		await board.run("Hold");
		expect(await board.screen()).toContain("not saved yet");
		expect((await store.snapshot()).requests[0]!.hold).toBeUndefined();
		dialog.set(false);
		confirmation.resolve(true);
		await board.see(/Answer recorded/);
		expect(board.text()).not.toMatch(/not saved yet|not finished/);
		// Only an answer waits for a confirmation, so no other action may say that one is unsaved.
		dialog.set(true);
		await board.run("Hold");
		expect(board.text()).not.toContain("not saved yet");
		await board.see(/→ Resume/);
	} finally {
		confirmation.resolve(false);
		board.close();
		await dispose();
	}
});

test("Kiosk says when the queue cannot be read, keeps facts beside long titles, and Esc closes diffs before the board", async () => {
	const { store, queue, terminal, dispose } = await boardFixture();
	terminal.emit("session_start");
	await createRequest(queue, { id: "L", title: "Long ".repeat(40) });
	await queue.operator({ type: "hold", requestId: "L", reason: "Later" });
	await queue.operator({ type: "hold", requestId: "R", reason: "Later" });
	await queue.apply({ type: "ask", requestId: "L", question: { id: "size", prompt: "Which size?", owner: "PM" } });
	const read = vi.spyOn(ProjectStore.prototype, "snapshot").mockRejectedValue(new Error("broken"));
	const board = kioskBoard(terminal);
	try {
		await board.see(/Could not read the Project Manager queue/);
		read.mockRestore();
		await board.see(/P · Project Manager/);
		expect(board.text()).not.toContain("Could not read");
		// The front page also reports a queue that breaks after it was read once.
		const broken = vi.spyOn(ProjectStore.prototype, "snapshot").mockRejectedValue(new Error("broken"));
		try {
			await board.see(/Could not read the Project Manager queue/);
		} finally {
			broken.mockRestore();
		}
		for (let n = 0; n < 1000 && board.text().includes("Could not read"); n++) await Bun.sleep(5);
		expect(board.text()).not.toContain("Could not read");
		board.press("p");
		for (const picked of [false, true]) {
			if (picked) for (let n = 0; n < 2; n++) board.press("down");
			for (const row of board.text().split("\n")) expect(row.length).toBeLessThanOrEqual(80);
			expect(board.text()).toContain("on hold");
			const narrow = board.text(20);
			for (const fact of ["needs you", "on hold"]) expect(narrow.split(fact)).toHaveLength(3);
		}
		board.page.showDiff();
		expect(board.text()).toContain("Changed files");
		board.press("escape");
		expect(board.text()).toContain("‹ Kiosk   ·   Project Manager");
		board.press("escape");
		expect(board.text()).toContain("In flight");
		expect((await store.snapshot()).requests).toHaveLength(3);
	} finally {
		read.mockRestore();
		board.close();
		await dispose();
	}
}, 10_000);

test("Kiosk board brings the result of a click into view after the wheel scrolled away from it", async () => {
	const { queue, terminal, order, dispose } = await boardFixture();
	terminal.emit("session_start");
	const board = kioskBoard(terminal);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		expect(await board.screen(80, 8)).toContain("› 1. Private candidate");
		board.scroll(4);
		expect(await board.screen(80, 8)).not.toContain("Private candidate");
		await createRequest(queue, { id: "T", title: "Third candidate" });
		expect(board.click("Move down", 80, 8)).toBe(true);
		await board.see(/nothing was saved/);
		expect(await board.screen(80, 8)).toContain("nothing was saved");
		expect(await order()).toEqual(["R", "S", "T"]);
	} finally {
		board.close();
		await dispose();
	}
});

test("Kiosk board keeps the place of a reader who clicks a detail of the picked request", async () => {
	const { queue, terminal, dispose } = await boardFixture();
	terminal.emit("session_start");
	for (let n = 0; n < 9; n++) await plan(queue, { id: `step${n}`, kind: "verify", dedupeKey: `step${n}` });
	const board = kioskBoard(terminal);
	try {
		await board.see(/P · Project Manager/);
		board.press("p");
		for (let n = 0; n < 60 && !(await board.screen(80, 8)).includes("Step step6"); n++) board.scroll(1);
		const before = await board.screen(80, 8);
		expect(before).toContain("Step step6");
		board.click("Step step6", 80, 8);
		expect(await board.screen(80, 8)).toBe(before);
	} finally {
		board.close();
		await dispose();
	}
});
