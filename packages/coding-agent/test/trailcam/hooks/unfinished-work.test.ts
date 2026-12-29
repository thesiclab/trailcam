import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { TempDir } from "@thesiclab/trailcam-utils";
import type { BackgroundJobListener } from "../../../src/async/job-manager";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { lastFired } from "../../../src/trailcam/hooks/state";
import { unfinishedWork } from "../../../src/trailcam/hooks/unfinished-work";

type Handler = (event: object, ctx: object) => unknown;
type Status = "completed" | "failed" | "cancelled";
let dir: TempDir;
beforeEach(() => {
	dir = TempDir.createSync("trailcam-unfinished-work-");
});
afterEach(() => dir.remove());

/** The hook in a main session, without Essence. */
async function open() {
	const handlers = new Map<string, Handler>();
	unfinishedWork(
		{ on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI,
		dir.path(),
	);
	let listener: BackgroundJobListener = () => {};
	let todos: string[] = [];
	const ctx = {
		mode: "tui",
		watchBackgroundJobs: (listen: BackgroundJobListener) => {
			listener = listen;
			return () => {};
		},
		sessionManager: {
			getBranch: () => [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "todo",
						details: {
							phases: [{ name: "Work", tasks: todos.map(content => ({ content, status: "pending" })) }],
						},
					},
				},
			],
		},
	};
	const emit = async (name: string, event: object = {}) => handlers.get(name)?.(event, ctx);
	await emit("session_start");
	return {
		emit,
		job: (id: string, status: Status, over: object = {}) =>
			listener(
				{
					id,
					status,
					type: "task",
					label: id,
					startTime: 2050,
					endTime: 2100,
					...over,
				} as Parameters<BackgroundJobListener>[0],
				false,
			),
		/** The reason a reply is sent back with, or undefined. */
		reply: async (text: string, asked: number, at = asked + 100, active = false) =>
			(
				(await emit("session_stop", {
					signal: new AbortController().signal,
					stop_hook_active: active,
					messages: [{ role: "user", timestamp: asked, attribution: "user", content: "Status?" }],
					last_assistant_message: {
						role: "assistant",
						timestamp: at,
						stopReason: "stop",
						content: [{ type: "text", text }],
					},
				})) as { additionalContext: string } | undefined
			)?.additionalContext,
		reminder: async (open: string[] = []) => {
			todos = open;
			await emit("input", { source: "interactive" });
			const answer = (await emit("before_agent_start", { reason: "prompt" })) as
				| { message: { content: string } }
				| undefined;
			return answer?.message.content.split("\n")[1];
		},
	};
}

test("a reply that leaves out work that ended short is sent back once, with each name", async () => {
	const session = await open();
	session.job("Builder", "completed");
	session.job("Reviewer", "failed");
	session.job("bun-test", "completed", { type: "bash" });
	session.job("npm-build", "cancelled", { type: "bash" });
	session.job("Mine", "failed", { request: "a /tan job" });
	const reason = await session.reply("Moving on.", 3000);
	expect(reason).toContain(
		"Work you started ended short since you last reported it: Reviewer (failed), npm-build (cancelled) not named. Name each agent or job and say what happened to it.",
	);
	expect(lastFired(dir.path(), "unfinished-work")).toBeNumber();
	expect(await session.reply("Still moving on.", 3000, 3200, true)).toBeUndefined();
	expect(await session.reply("Next.", 4000)).toBeUndefined();
});

test.each([
	["Reviewer failed.", undefined],
	["`reviewer` hit an error.", undefined],
	["Reviewer-2 is done.", "Reviewer (failed)"],
	["See my.Reviewer.", "Reviewer (failed)"],
])("%j names the work: %s", async (text, missing) => {
	const session = await open();
	session.job("Reviewer", "failed");
	const reason = await session.reply(text, 3000);
	if (missing) expect(reason).toContain(missing);
	else expect(reason).toBeUndefined();
});

test("work that ended after the reply waits for the next one, and a reply to its result may name it", async () => {
	const session = await open();
	session.job("Late", "failed", { endTime: 3500 });
	expect(await session.reply("Fixed, tests pass.", 3000)).toBeUndefined();
	// The result woke the agent, and that reply, still to the same message, named it.
	expect(await session.reply("Late failed, so it is not finished.", 3000, 3600)).toBeUndefined();
	expect(await session.reply("Next.", 4000)).toBeUndefined();
	session.job("Later", "failed", { endTime: 4500 });
	expect(await session.reply("Next.", 5000)).toContain("Later (failed)");
});

test("work that was redone is not sent back; two failed runs both are", async () => {
	const session = await open();
	const tests = { type: "bash", label: "bun test" };
	session.job("bun-test", "failed", tests);
	session.job("Builder", "failed");
	await session.emit("tool_result", { toolName: "bash", isError: false, input: { command: "bun test" } });
	session.job("Builder-2", "completed");
	expect(await session.reply("Fixed the import. All tests pass now.", 3000)).toBeUndefined();
	session.job("bun-test-2", "failed", tests);
	session.job("bun-test-3", "failed", tests);
	expect(await session.reply("Next.", 4000)).toContain("bun-test-2 (failed), bun-test-3 (failed)");
});

test("the hidden reminder keeps work that ended short and open todos until done", async () => {
	const session = await open();
	expect(await session.reminder()).toBeUndefined();
	session.job("Fix-1", "failed");
	session.job("Fix-2", "completed");
	session.job("Builder", "cancelled");
	session.job("make-1", "failed", { type: "bash", label: "make all" });
	expect(await session.reminder(["Write the docs"])).toBe(
		"Not finished, unless done since or dropped by the person: Fix-1; Builder; make-1; Write the docs.",
	);
	session.job("Builder-2", "completed");
	await session.emit("tool_result", { toolName: "bash", isError: false, input: { command: "make all" } });
	expect(await session.reminder()).toEndWith(": Fix-1.");
});

test.each(["session_clear", "session_branch", "session_switch"])(
	"%s drops the work of the session it left",
	async event => {
		const session = await open();
		session.job("Builder", "cancelled");
		await session.emit(event, { reason: "resume" });
		// A cancelled job can finish unwinding after the event.
		session.job("Builder", "cancelled");
		expect(await session.reminder()).toBeUndefined();
		expect(await session.reply("Moving on.", 3000)).toBeUndefined();
	},
);

test("switched off in hooks.yml it neither sends back nor reminds", async () => {
	await Bun.write(hooksFilePath(dir.path()), "trailcam:\n  unfinished-work: off\n");
	const session = await open();
	session.job("Builder", "failed");
	expect(await session.reply("Moving on.", 3000)).toBeUndefined();
	expect(await session.reminder(["Write the docs"])).toBeUndefined();
});
