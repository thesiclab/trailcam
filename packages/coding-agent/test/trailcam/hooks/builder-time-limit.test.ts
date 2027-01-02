import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@thesiclab/trailcam-coding-agent/irc/bus";
import type { IrcMessage } from "@thesiclab/trailcam-coding-agent/irc/irc-types";
import { USER_AWAIT_ID } from "@thesiclab/trailcam-coding-agent/registry/agent-awaits";
import { AgentLifecycleManager } from "@thesiclab/trailcam-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@thesiclab/trailcam-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@thesiclab/trailcam-coding-agent/session/agent-session-handle";
import { TempDir } from "@thesiclab/trailcam-utils";
import { bindMainScreen } from "../../../src/trailcam/hooks/ask";
import { builderTimeLimit } from "../../../src/trailcam/hooks/builder-time-limit";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";

type Handler = (event: object, ctx: object) => unknown;
type Result = { block: boolean; reason: string } | undefined;

/** The hook looks for the release this often here. A few rounds of real time show that it keeps waiting. */
const pollMs = 5;
const someRounds = () => Bun.sleep(10 * pollMs);

let dir: TempDir;
let asked: string[];
/** The choices of the last popup. */
let offered: string[];
/** The choice the person makes. "Enter" takes the one that is selected when the popup opens. */
let answer: string | undefined;
/** Whether the popup stays open until the hook closes it. */
let unanswered: boolean;
let closed: number;
let screen: Map<string, Handler>;

const settings = (...lines: string[]) =>
	Bun.write(
		hooksFilePath(dir.path()),
		["trailcam:", "  builder-time-limit:", ...lines.map(line => `    ${line}`)].join("\n"),
	);
function resetAgents() {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
}

beforeEach(async () => {
	dir = TempDir.createSync("trailcam-builder-time-limit-");
	resetAgents();
	asked = [];
	offered = [];
	answer = undefined;
	unanswered = false;
	closed = 0;
	screen = new Map();
	bindMainScreen({ on: (name: string, handler: Handler) => screen.set(name, handler) } as unknown as ExtensionAPI);
	const ui = {
		select: async (
			title: string,
			options: string[],
			{ signal, initialIndex = 0 }: { signal?: AbortSignal; initialIndex?: number },
		) => {
			asked.push(title);
			offered = options;
			if (!unanswered) return answer === "Enter" ? options[initialIndex] : answer;
			const { promise, resolve } = Promise.withResolvers<undefined>();
			signal?.addEventListener("abort", () => {
				closed++;
				resolve(undefined);
			});
			return promise;
		},
	};
	screen.get("session_start")!({}, { hasUI: true, mode: "tui", agent: { kind: "main" }, ui });
	await settings("minutes: 10", "extra-minutes: 5");
});
afterEach(() => {
	screen.get("session_shutdown")!({}, {});
	resetAgents();
	dir.remove();
});

/** An agent in the registry, with what the hook reads of its session. */
function agent(id: string, parentId?: string, workedMinutes = 0) {
	const received: string[] = [];
	const session = {
		runStartedAt: Date.now() - workedMinutes * 60_000,
		messages: [] as object[],
		deliverIrcMessage: async (message: IrcMessage) => {
			received.push(message.body);
			return "injected" as const;
		},
		emitIrcRelayObservation() {},
	};
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: parentId ? "sub" : "main",
		parentId,
		session: session as unknown as AgentSessionHandle,
	});
	return { session, received };
}

/** The hook in the session of `id`; returns what makes a tool call there. */
function bind(id: string, over: object = {}, tools = ["bash", "edit"], silentMs?: number) {
	let handler: Handler;
	const pi = { on: (_name: string, added: Handler) => (handler = added), getActiveTools: () => tools };
	builderTimeLimit(pi as unknown as ExtensionAPI, dir.path(), { pollMs, silentMs });
	return (toolName = "bash") => {
		const result = handler(
			{ toolName },
			{ agent: { kind: "sub", id, name: "task", depth: 1, parentId: "Main", ...over } },
		) as Promise<Result>;
		const call = { done: false, result };
		void result.then(() => (call.done = true));
		return call;
	};
}

const says = (text: string) => ({ role: "assistant", timestamp: Date.now(), content: [{ type: "text", text }] });
const types = (text: string) => ({ role: "user", attribution: "user", timestamp: Date.now(), content: text });
let forms = 0;
function form(html: string, details: object, error?: string) {
	const id = `form-${++forms}`;
	const timestamp = Date.now();
	return [
		{ role: "assistant", timestamp, content: [{ type: "toolCall", id, name: "ask", arguments: { html } }] },
		{
			role: "toolResult",
			toolName: "ask",
			toolCallId: id,
			timestamp,
			isError: error !== undefined,
			details,
			content: [{ type: "text", text: error ?? "" }],
		},
	];
}
const chosen = { answers: [{ question: "Go on?", answer: "Yes" }] };
const commentary = (text: string) => ({
	role: "assistant",
	timestamp: Date.now(),
	content: [{ type: "text", text, textSignature: JSON.stringify({ v: 1, id: "m", phase: "commentary" }) }],
});
const write = (to: string) => IrcBus.global().send({ from: "Main", to, body: "Go on." });
async function until(ok: () => boolean) {
	const deadline = Date.now() + 5_000;
	while (!ok()) {
		if (Date.now() > deadline) throw new Error("Not reached");
		await Bun.sleep(1);
	}
}

test("a builder is paused at the limit until the main agent told the person about it and wrote to it", async () => {
	const main = agent("Main");
	const builder = agent("Builder", "Main", 9);
	const call = bind("Builder");
	expect(await call().result).toBeUndefined();

	builder.session.runStartedAt -= 2 * 60_000;
	const held = [call(), call()];
	await until(() => main.received.length > 0);
	expect(main.received[0]).toContain("Builder has worked for 11 minutes and is paused");

	// A reply about another agent does not count, and neither does a message to the builder alone.
	main.session.messages.push(says("Builder-2 is fine."));
	await someRounds();
	await write("Builder");
	await until(() => main.received.length > 1);
	expect(main.received[1]).toContain("have not told the user");

	// A report without a message does not let it go on either.
	main.session.messages.push(says("Builder is almost finished, 2 minutes left."));
	await someRounds();
	expect(held.map(({ done }) => done)).toEqual([false, false]);
	await write("Builder");
	expect(await Promise.all(held.map(({ result }) => result))).toEqual([undefined, undefined]);
	expect(main.received).toHaveLength(2);
	expect(asked).toEqual([]);
});

test.each([
	["the extra minutes when the main agent decided alone", false, () => [says("Builder is at the tests.")]],
	["the full time when the person wrote after it", true, () => [says("Builder is at the tests."), types("Go on.")]],
	[
		"the extra minutes when the person wrote before it",
		false,
		() => [types("Weather?"), { ...says("Builder is at the tests."), completedAt: Date.now() + 1 }],
	],
	["the full time after an answered form", true, () => form("<p>Builder is at the tests.</p>", chosen)],
	[
		"the full time after a reply and a form",
		true,
		() => [says("Builder is at the tests."), ...form("Go on?", chosen)],
	],
	[
		"the extra minutes after a form that ran out of time",
		false,
		() => form("Builder?", { ...chosen, timedOut: true }),
	],
	["the extra minutes after a report marked as commentary", false, () => [commentary("Builder is at the tests.")]],
	[
		"the full time when the person wrote instead of filling in the form",
		true,
		() => [...form("Builder?", {}, "Ask interrupted by message"), types("Go on.")],
	],
	[
		"the extra minutes when the person wrote while the report was being written",
		false,
		() => [{ ...says("Builder is at the tests."), completedAt: Date.now() + 1_000 }, types("Weather?")],
	],
])("a released builder gets %s", async (_name, personAnswered, chat) => {
	await settings("minutes: 10", "extra-minutes: 0.0001");
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const call = bind("Builder");
	const first = call();
	await until(() => main.received.length > 0);
	main.session.messages.push(...chat());
	await someRounds();
	await write("Builder");
	await first.result;

	await someRounds();
	const next = call();
	await someRounds();
	expect(next.done).toBe(personAnswered);
	expect(main.received).toHaveLength(personAnswered ? 1 : 2);
});

test("a form that was refused, or that is about something else, is no report", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const call = bind("Builder")();
	await until(() => main.received.length > 0);
	main.session.messages.push(
		...form("Builder?", { answers: [] }),
		...form("Builder?", {}, "Ask input was cancelled"),
		...form("Which color?", chosen),
	);
	await someRounds();
	await write("Builder");
	await until(() => main.received.length > 1);
	expect(call.done).toBe(false);
});

test("the person is asked when the main agent does not report, but not while a form of it is open", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const close = AgentRegistry.global().awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false });
	answer = "Let it go on";
	const call = bind("Builder", {}, undefined, 1)();
	await until(() => main.received.length > 0);
	await someRounds();
	expect(asked).toEqual([]);
	close();
	expect(await call.result).toBeUndefined();
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("has not told you how it stands");
});

test("a report prevents the popup, and a release closes one that is open", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	agent("Quiet", "Main", 11);
	unanswered = true;
	main.session.messages.push({ ...says("Quiet waits for your answer."), timestamp: Date.now() + 1_000 });
	const quiet = bind("Quiet", {}, undefined, 1)();
	const call = bind("Builder", {}, undefined, 1)();
	await until(() => asked.length > 0);
	main.session.messages.push(says("Builder is at the tests."));
	await write("Builder");
	expect(await call.result).toBeUndefined();
	expect(closed).toBe(1);
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("Builder has worked");
	expect(quiet.done).toBe(false);
	await settings("switch: off");
	await quiet.result;
});

test.each([
	["a report", () => says("Builder is at the tests.")],
	["a form that waits behind it", () => form("Which color?", {})[0]],
])("%s closes the popup about a missing report", async (_name, message) => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	unanswered = true;
	const call = bind("Builder", {}, undefined, 1)();
	await until(() => asked.length > 0);
	main.session.messages.push(message());
	await until(() => closed > 0);
	await someRounds();
	expect(asked).toHaveLength(1);
	expect(call.done).toBe(false);
	await settings("switch: off");
	await call.result;
});

test("the popup still comes after the person closed a form with Esc, which ends the run", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	answer = "Let it go on";
	const call = bind("Builder", {}, undefined, 20 * pollMs)();
	await until(() => main.received.length > 0);
	const [question, cancelled] = form("Which color?", {}, "Ask tool was cancelled by the user");
	main.session.messages.push(question);
	const close = AgentRegistry.global().awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false });
	await someRounds();
	main.session.messages.push(cancelled);
	Object.assign(main.session, { runStartedAt: undefined });
	close();
	expect(await call.result).toBeUndefined();
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("has not told you how it stands");
});

test("a report still counts after the chat was compacted", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const { result } = bind("Builder")();
	await until(() => main.received.length > 0);
	main.session.messages.push(says("Builder is at the tests."));
	await someRounds();
	main.session.messages.length = 0;
	await write("Builder");
	expect(await result).toBeUndefined();
	expect(main.received).toHaveLength(1);
});

test("the person is asked directly when the starter waits for the builder, or is no main agent", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	agent("Nested", "Builder", 11);
	AgentRegistry.global().awaits.hold("Main", ["Builder"], { interruptible: false });
	answer = "Let it go on";
	expect(await bind("Builder")().result).toBeUndefined();
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("Builder has worked for 11 minutes");

	answer = "Stop it";
	const nested = bind("Nested", { parentId: "Builder", depth: 2 });
	expect(await nested().result).toMatchObject({ block: true });
	expect(await nested().result).toMatchObject({ block: true });
	// It can still hand over its result.
	expect(await nested("yield").result).toBeUndefined();
	expect(asked).toHaveLength(2);
	expect(main.received).toEqual([]);
});

test.each([
	["Enter alone", "Enter", 2],
	["Let it go on", "Let it go on", 1],
])("%s in the popup decides how long the builder goes on", async (_name, choice, popups) => {
	await settings("minutes: 10", "extra-minutes: 0.0001");
	agent("Main");
	agent("Builder", "Main", 11);
	AgentRegistry.global().awaits.hold("Main", ["Builder"], { interruptible: false });
	answer = choice;
	const call = bind("Builder");
	expect(await call().result).toBeUndefined();
	await someRounds();
	expect(await call().result).toBeUndefined();
	expect(asked).toHaveLength(popups);
});

test.each([
	[5, "5 more minutes"],
	[1, "1 more minute"],
])("with %d extra minutes the popup offers %s first", async (extra, first) => {
	await settings("minutes: 10", `extra-minutes: ${extra}`);
	agent("Main");
	agent("Builder", "Main", 11);
	AgentRegistry.global().awaits.hold("Main", ["Builder"], { interruptible: false });
	await bind("Builder")().result;
	expect(offered).toEqual([first, "Let it go on", "Stop it"]);
});

test("a new run of a stopped builder starts a new clock", async () => {
	agent("Main");
	const { session } = agent("Builder", "Main", 11);
	AgentRegistry.global().awaits.hold("Main", ["Builder"], { interruptible: false });
	answer = "Stop it";
	const call = bind("Builder");
	expect(await call().result).toMatchObject({ block: true });
	session.runStartedAt = Date.now();
	expect(await call().result).toBeUndefined();
});

test("a paused builder goes on when the hook is switched off", async () => {
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const { result } = bind("Builder")();
	await until(() => main.received.length > 0);
	await settings("switch: off");
	expect(await result).toBeUndefined();
	expect(asked).toEqual([]);
});

test.each([
	["an agent without the edit tool", { name: "reviewer" }, ["bash", "read"]],
	["the pull request helper", { name: "pr-helper" }, undefined],
	["the person's own copy of the chat", { name: "sub", depth: 0 }, undefined],
	["the main session", { kind: "main", depth: 0, parentId: undefined }, undefined],
])("%s is not paused", async (_name, over, tools) => {
	const main = agent("Main");
	agent("Other", "Main", 60);
	expect(await bind("Other", over, tools)().result).toBeUndefined();
	expect(main.received).toEqual([]);
	expect(asked).toEqual([]);
});
