import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@thesiclab/trailcam-coding-agent/irc/bus";
import type { IrcMessage } from "@thesiclab/trailcam-coding-agent/irc/irc-types";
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
let answer: string | undefined;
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
	answer = undefined;
	screen = new Map();
	bindMainScreen({ on: (name: string, handler: Handler) => screen.set(name, handler) } as unknown as ExtensionAPI);
	const ui = {
		select: async (title: string) => {
			asked.push(title);
			return answer;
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
function bind(id: string, over: object = {}, tools = ["bash", "edit"]) {
	let handler: Handler;
	const pi = { on: (_name: string, added: Handler) => (handler = added), getActiveTools: () => tools };
	builderTimeLimit(pi as unknown as ExtensionAPI, dir.path(), pollMs);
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
	["the extra minutes when the main agent decided alone", false],
	["the full time when the person answered", true],
])("a released builder gets %s", async (_name, personAnswered) => {
	await settings("minutes: 10", "extra-minutes: 0.0001");
	const main = agent("Main");
	agent("Builder", "Main", 11);
	const call = bind("Builder");
	const first = call();
	await until(() => main.received.length > 0);
	main.session.messages.push(says("Builder is at the tests."), ...(personAnswered ? [types("Go on.")] : []));
	await someRounds();
	await write("Builder");
	await first.result;

	await someRounds();
	const next = call();
	await someRounds();
	expect(next.done).toBe(personAnswered);
	expect(main.received).toHaveLength(personAnswered ? 1 : 2);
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
