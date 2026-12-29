import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@thesiclab/trailcam-agent-core";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import {
	ExtensionRuntime,
	loadExtensionFromFactory,
} from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import type {
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionCompactEvent,
} from "@thesiclab/trailcam-coding-agent/extensibility/shared-events";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import { AuthStorage } from "@thesiclab/trailcam-coding-agent/session/auth-storage";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@thesiclab/trailcam-utils";
import { e2eApiKey } from "./utilities";

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("Compaction hooks", () => {
	let session: AgentSession;
	let tempDir: string;
	let capturedEvents: (SessionBeforeCompactEvent | SessionCompactEvent)[];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `omp-compaction-hooks-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		capturedEvents = [];
	});

	afterEach(async () => {
		await session?.dispose();
		removeSyncWithRetries(tempDir);
	});

	function createHook(
		onBeforeCompact: (event: SessionBeforeCompactEvent) => SessionBeforeCompactResult | undefined = () => undefined,
		onCompact: (event: SessionCompactEvent) => void = () => {},
	): ExtensionFactory {
		return pi => {
			pi.on("session_before_compact", async event => {
				capturedEvents.push(event);
				return onBeforeCompact(event);
			});
			pi.on("session_compact", async event => {
				capturedEvents.push(event);
				onCompact(event);
			});
		};
	}

	async function createSession(hooks: ExtensionFactory[], prompts = 1) {
		const settings = Settings.isolated();
		const agent = new Agent({
			getApiKey: () => e2eApiKey("ANTHROPIC_API_KEY"),
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["You are a helpful assistant. Be concise."],
				tools: [],
			},
		});
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const modelRegistry = new ModelRegistry(await AuthStorage.create(path.join(tempDir, "testauth.db")));
		const runtime = new ExtensionRuntime();
		const eventBus = new EventBus();
		const extensions = await Promise.all(
			hooks.map((hook, i) => loadExtensionFromFactory(hook, tempDir, eventBus, runtime, `hook-${i}`)),
		);
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			extensionRunner: new ExtensionRunner(extensions, runtime, tempDir, sessionManager, modelRegistry),
			modelRegistry,
		});
		for (let i = 1; i <= prompts; i++) {
			await session.prompt(`What is ${i}+${i}? Reply with just the number.`);
			await session.agent.waitForIdle();
		}
	}

	const compactEvents = () => capturedEvents.filter((e): e is SessionCompactEvent => e.type === "session_compact");

	it("emits before_compact then compact events to every hook in order", async () => {
		const callOrder: string[] = [];
		const ordered = (name: string) =>
			createHook(
				() => void callOrder.push(`${name}-before`),
				() => callOrder.push(`${name}-after`),
			);
		await createSession([ordered("hook1"), ordered("hook2")], 2);
		await session.compact();

		expect(callOrder).toEqual(["hook1-before", "hook2-before", "hook1-after", "hook2-after"]);
		const before = capturedEvents.find((e): e is SessionBeforeCompactEvent => e.type === "session_before_compact");
		expect(Array.isArray(before?.preparation.messagesToSummarize)).toBe(true);
		expect(typeof before?.preparation.isSplitTurn).toBe("boolean");
		expect(compactEvents().map(e => e.fromExtension)).toEqual([false, false]);
	}, 120000);

	it("lets hooks cancel compaction", async () => {
		await createSession([createHook(() => ({ cancel: true }))]);
		await expect(session.compact()).rejects.toThrow("Compaction cancelled");
		expect(compactEvents()).toHaveLength(0);
	}, 120000);

	it("uses hook-provided compaction values verbatim", async () => {
		const summary = "Custom summary from hook";
		const hook = createHook(event => ({
			compaction: { summary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 999 },
		}));
		await createSession([hook], 2);

		const result = await session.compact();

		expect(result.summary).toBe(summary);
		expect(result.tokensBefore).toBe(999);
		expect(compactEvents()).toHaveLength(1);
		expect(compactEvents()[0].compactionEntry.summary).toBe(summary);
		expect(compactEvents()[0].fromExtension).toBe(true);
	}, 120000);

	it("falls back to default compaction if a hook throws", async () => {
		const hook = createHook(() => {
			throw new Error("Hook intentionally throws");
		});
		await createSession([hook]);

		const result = await session.compact();

		expect(typeof result.summary).toBe("string");
		expect(compactEvents()).toHaveLength(1);
		expect(compactEvents()[0].fromExtension).toBe(false);
	}, 120000);
});
