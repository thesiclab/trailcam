import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession memory backend lifecycle", () => {
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let settings: Settings;
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("memory-backend-lifecycle-");
		authStorage = createInMemoryAuthStorage();
		settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "off" });
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
	});

	function createSession(): AgentSession {
		const model = getBundledModel("openai", "gpt-4o-mini");
		authStorage.keys.setRuntime(model.provider, "test-key");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["initial"], tools: [] },
				streamFn: createMockModel({ responses: [{ content: ["ok"] }, { content: ["ok"] }] }).stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			memoryAgentDir: tempDir.path(),
			memoryTaskDepth: 0,
			rebuildSystemPrompt: async () => ({ systemPrompt: [`backend:${cfgMemoryBackend.get(settings)}`] }),
		});
		return session;
	}

	it("starts the backend a setting change selects before the next prompt", async () => {
		const sharpshooter = spyOn(sharpshooterBackend, "start").mockImplementation(() => {});
		const local = spyOn(localBackend, "start").mockImplementation(() => {});
		const current = createSession();

		cfgMemoryBackend.override(settings, "sharpshooter");
		await current.prompt("first");
		expect([sharpshooter.mock.calls.length, local.mock.calls.length]).toEqual([1, 0]);
		expect(current.systemPrompt).toEqual(["backend:sharpshooter"]);

		cfgMemoryBackend.override(settings, "local");
		await current.settleMemoryBackend();
		expect([sharpshooter.mock.calls.length, local.mock.calls.length]).toEqual([1, 1]);
	});

	it("cancels a displaced local startup generation", async () => {
		const current = createSession();
		const localStartup = current.beginLocalMemoryStartup();
		await current.applyMemoryBackend();
		expect(localStartup.aborted).toBe(true);
	});

	it("serializes concurrent backend applies", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let running = 0;
		let maxRunning = 0;
		const start = spyOn(sharpshooterBackend, "start").mockImplementation(async () => {
			maxRunning = Math.max(maxRunning, ++running);
			firstStarted.resolve();
			await releaseFirst.promise;
			running--;
		});
		cfgMemoryBackend.override(settings, "sharpshooter");
		const current = createSession();

		const first = current.applyMemoryBackend();
		await firstStarted.promise;
		const second = current.applyMemoryBackend();
		await Promise.resolve();
		expect(start).toHaveBeenCalledTimes(1);
		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect({ calls: start.mock.calls.length, maxRunning }).toEqual({ calls: 2, maxRunning: 1 });
	});
});
