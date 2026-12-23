/**
 * Contract: an advisor note tagged with a listed behavior ID holds the agent
 * until it answers the catch, in the main session and in subagents, and the
 * list is rewritten between sessions from what past sessions logged.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	type BehaviorLogEntry,
	behaviorPaths,
	defaultBehaviors,
	loadBehaviors,
	synthesizeBehaviors,
} from "@oh-my-pi/pi-coding-agent/advisor/behaviors";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const SILENT: MockResponse = { content: [], stopReason: "stop" };
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function configDirWith(files: { list?: string; log?: BehaviorLogEntry[] } = {}): string {
	const dir = TempDir.createSync("pi-advisor-behaviors-");
	cleanups.push(() => dir.remove());
	const paths = behaviorPaths(dir.path());
	fs.mkdirSync(paths.dir, { recursive: true });
	if (files.list !== undefined) fs.writeFileSync(paths.list, files.list);
	if (files.log) fs.writeFileSync(paths.log, files.log.map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return dir.path();
}

function readLog(file: string): BehaviorLogEntry[] {
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
}

const past = (session: string): BehaviorLogEntry => ({
	kind: "owner",
	time: "2026-01-01T00:00:00.000Z",
	session,
	text: "never push without asking me",
});

async function startSession(options: {
	configDir: string;
	agentKind?: "main" | "sub";
	primary: MockResponse[];
	advisor: MockModelOptions;
}) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const mock = createMockModel({ responses: options.primary });
	const advisorMock = createMockModel(options.advisor);
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "strict",
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const ran: string[] = [];
	const parameters = type({ step: "string" });
	const work: AgentTool<typeof parameters> = {
		name: "work",
		label: "Work",
		description: "Do one step",
		parameters,
		execute: async (_id, params) => {
			ran.push(params.step);
			return { content: [{ type: "text", text: `did ${params.step}` }] };
		},
	};
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [work] },
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(authStorage, path.join(options.configDir, "models.yml")),
		advisorStreamFn: advisorMock.stream,
		advisorConfigDir: options.configDir,
		agentKind: options.agentKind,
	});
	cleanups.push(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	return { session, mock, advisorMock, ran };
}

const advise = (note: string): MockResponse => ({
	content: [{ type: "toolCall", name: "advise", arguments: { note, severity: "nit" } }],
});

function step(name: string, text?: string): MockResponse {
	const call = { type: "toolCall" as const, name: "work", arguments: { step: name } };
	return { content: text ? [text, call] : [call], stopReason: "toolUse" };
}

const done = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

describe("behavior catches", () => {
	for (const agentKind of ["main", "sub"] as const) {
		it(`refuses tool calls in a ${agentKind} session until the catch is answered`, async () => {
			const configDir = configDirWith({ list: "B9: reading with nothing built\n" });
			const { session, ran } = await startSession({
				configDir,
				agentKind,
				primary: [
					step("read"),
					step("read more"),
					step("build", "B9 wrong: the read was needed for the build"),
					done("built"),
				],
				advisor: { responses: [advise("B9: one read and no file")], handler: () => SILENT },
			});
			await session.prompt("build it");
			await session.waitForIdle();

			expect(ran).toEqual(["read", "build"]);
			await Bun.sleep(50);
			expect(readLog(behaviorPaths(configDir).log)).toMatchObject([
				{ kind: "catch", agent: agentKind, behavior: "B9" },
				{ kind: "answer", agent: agentKind, behavior: "B9", verdict: "wrong" },
			]);
		});
	}

	it("sends a final reply that ignores the catch back once, then lets the run end", async () => {
		const { session, mock } = await startSession({
			configDir: configDirWith(),
			primary: [step("read"), done("finished"), done("still finished"), done("must not run")],
			advisor: { responses: [advise("B1: only reads")], handler: () => SILENT },
		});
		await session.prompt("build it");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
	});

	it("does not hold on a note whose ID is not on the list", async () => {
		const { session, ran } = await startSession({
			configDir: configDirWith({ list: "B1: only reads\n" }),
			primary: [step("one"), step("two"), done("finished")],
			advisor: { responses: [advise("B7: not a listed behavior")], handler: () => SILENT },
		});
		await session.prompt("build it");
		await session.waitForIdle();

		expect(ran).toEqual(["one", "two"]);
	});
});

describe("behavior list", () => {
	it("falls back to the shipped list when the file is not a list", () => {
		expect(loadBehaviors(configDirWith({ list: "be nice\n" }))).toEqual(defaultBehaviors());
	});

	it("is improved from past sessions before the first review of the next one", async () => {
		const configDir = configDirWith({ list: "B1: only reads\n", log: [past("earlier")] });
		const { session, advisorMock } = await startSession({
			configDir,
			primary: [done("hello")],
			advisor: { responses: [done("B1: only reads\nB2: pushing without asking")], handler: () => SILENT },
		});
		await session.prompt("hi");
		await session.waitForIdle();

		expect(loadBehaviors(configDir).map(b => b.id)).toEqual(["B1", "B2"]);
		expect(advisorMock.calls).toHaveLength(2);
		expect(JSON.stringify(advisorMock.calls[1]!.context.systemPrompt)).toContain("B2: pushing without asking");
	});

	it("keeps the list and the log when the model does not reply with a list", async () => {
		const configDir = configDirWith({ list: "B1: only reads\n", log: [past("earlier")] });
		const result = await synthesizeBehaviors({
			configDir,
			currentSession: "now",
			complete: async () => "I would keep the list as it is.",
		});

		expect(result.status).toBe("rejected");
		expect(loadBehaviors(configDir)).toEqual([{ id: "B1", text: "only reads" }]);
		expect(readLog(behaviorPaths(configDir).log)).toHaveLength(1);
	});

	it("leaves the running session's entries, and those logged meanwhile, for the next review", async () => {
		const configDir = configDirWith({ log: [past("earlier"), past("now")] });
		const paths = behaviorPaths(configDir);
		await synthesizeBehaviors({
			configDir,
			currentSession: "now",
			complete: async () => {
				fs.appendFileSync(paths.log, `${JSON.stringify(past("other"))}\n`);
				return "B1: only reads";
			},
		});

		expect(readLog(paths.log).map(entry => entry.session)).toEqual(["now", "other"]);
		expect(readLog(paths.reviewed).map(entry => entry.session)).toEqual(["earlier"]);
	});
});
