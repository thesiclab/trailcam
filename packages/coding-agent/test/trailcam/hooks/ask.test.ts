import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
} from "../../../src/extensibility/extensions/runner";
import type { ExtensionAPI, ExtensionUIDialogOptions } from "../../../src/extensibility/extensions/types";
import { askUser, bindMainScreen, questionsThreadService, tellUserOnce } from "../../../src/trailcam/hooks/ask";
import type { QuestionsProbe } from "../../fixtures/questions-worker";
import { startServiceWorker } from "../../helpers/service-worker";
import { createExtensionSession, disposeTestSessions } from "../../helpers/t-agent-session-7";

let handlers: Map<string, (event: object, ctx: object) => void>;
let notices: string[];
let asked: { title: string; options: ExtensionUIDialogOptions; answer(value: string | undefined): void }[];

const context = (mode = "tui", kind = "main") => ({
	hasUI: true,
	mode,
	agent: { kind },
	ui: {
		notify: (text: string) => notices.push(text),
		select: (title: string, _choices: string[], options: ExtensionUIDialogOptions) => {
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			options.signal?.addEventListener("abort", () => resolve(undefined));
			asked.push({ title, options, answer: resolve });
			return promise;
		},
	},
});
const start = (...as: Parameters<typeof context>) => handlers.get("session_start")!({}, context(...as));
async function question(count = 1) {
	while (asked.length < count) await Bun.sleep(1);
	return asked[count - 1]!;
}

beforeEach(() => {
	asked = [];
	notices = [];
	handlers = new Map();
	bindMainScreen({
		on: (name: string, handler: (event: object, ctx: object) => void) => handlers.set(name, handler),
	} as unknown as ExtensionAPI);
});
afterEach(async () => {
	handlers.get("session_shutdown")!({}, {});
	testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
	await disposeTestSessions();
});

test("only the main session's terminal shows a question; otherwise the answer is undefined at once", async () => {
	expect(await askUser("Sure?", ["Yes"])).toBeUndefined();
	for (const [mode, kind] of [
		["rpc", "main"],
		["acp", "main"],
		["tui", "sub"],
	]) {
		start(mode, kind);
		expect(await askUser("Sure?", ["Yes"])).toBeUndefined();
	}
	start();
	const answer = askUser("Sure?", ["Yes", "No"]);
	const { title, options, answer: give } = await question();
	expect([title, options.hostOnly, options.unprompted]).toEqual(["Sure?", true, true]);
	give("No");
	expect(await answer).toBe("No");
	handlers.get("session_shutdown")!({}, {});
	expect(await askUser("Sure?", ["Yes"])).toBeUndefined();
});

test("a tool call of an agent without a screen waits for a slow answer, past the time a hook gets", async () => {
	start();
	const { session } = await createExtensionSession(pi => {
		pi.on("tool_call", async () => ({ block: true, reason: (await askUser("Sure?", ["Yes"])) ?? "none" }));
	});
	testSetExtensionHandlerTimeoutMs(50);
	const call = session.extensionRunner!.emitToolCall({
		type: "tool_call",
		toolName: "bash",
		toolCallId: "t",
		input: { command: "ls" },
	});
	const { answer } = await question();
	await Bun.sleep(150);
	answer("Yes");
	expect(await call).toMatchObject({ block: true, reason: "Yes" });
});

test("a cancelled tool call closes its question", async () => {
	start();
	const { session } = await createExtensionSession(pi => {
		pi.on("tool_call", async () => void (await askUser("Sure?", ["Yes"])));
	});
	const cancel = new AbortController();
	const call = session.extensionRunner!.emitToolCall(
		{ type: "tool_call", toolName: "bash", toolCallId: "t", input: { command: "ls" } },
		cancel.signal,
	);
	const { options } = await question();
	cancel.abort();
	expect((await call)?.block).toBe(true);
	expect(options.signal?.aborted).toBe(true);
});

test("a worker thread's question shows on the main screen, and closes when the worker exits", async () => {
	start();
	const worker = await startServiceWorker<QuestionsProbe>(
		new URL("../../fixtures/questions-worker.ts", import.meta.url),
		[questionsThreadService],
	);
	let stopped = false;
	try {
		const first = worker.probe.ask("From a worker?", ["Yes"]);
		const { title, options, answer } = await question();
		expect([title, options.hostOnly]).toEqual(["From a worker?", true]);
		answer("Yes");
		expect(await first).toBe("Yes");
		const second = worker.probe.ask("Still there?", ["Yes"]).catch(() => "gone");
		const open = await question(2);
		stopped = true;
		await worker.stop();
		expect(open.options.signal?.aborted).toBe(true);
		await second;
	} finally {
		if (!stopped) await worker.stop();
	}
});

test("a notice shows once in a main session, whichever session it comes from", async () => {
	await tellUserOnce("Not checked.");
	expect(notices).toEqual([]);
	start();
	const worker = await startServiceWorker<QuestionsProbe>(
		new URL("../../fixtures/questions-worker.ts", import.meta.url),
		[questionsThreadService],
	);
	try {
		await worker.probe.tell("Not checked.");
		await tellUserOnce("Not checked.");
		expect(notices).toEqual(["Not checked."]);
		start();
		await tellUserOnce("Not checked.");
		expect(notices).toHaveLength(2);
	} finally {
		await worker.stop();
	}
});
