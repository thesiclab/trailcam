import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryRuntimeContext, resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { takeRemovedMemoryEngineNotice } from "@oh-my-pi/pi-coding-agent/memory-backend/removed-engine";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getMemoriesDir, TempDir } from "@oh-my-pi/pi-utils";

describe("resolveMemoryBackend", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("exposes inactive status when no session is available", async () => {
		const memory = createMemoryRuntimeContext({ agentDir: "/tmp/agent", cwd: "/tmp/project" });

		await expect(memory.status()).resolves.toMatchObject({
			backend: "off",
			active: false,
			writable: false,
			searchable: false,
		});
	});

	it("reports local backend runtime status as writable (lessons) without structured search", async () => {
		const settings = Settings.isolated({ "memory.backend": "local" });
		const memory = createMemoryRuntimeContext({
			agentDir: "/tmp/agent",
			cwd: "/tmp/project",
			session: { settings } as never,
		});

		await expect(memory.status()).resolves.toMatchObject({
			backend: "local",
			active: true,
			writable: true,
			searchable: false,
		});
		await expect(memory.search("project preference")).resolves.toMatchObject({
			backend: "local",
			count: 0,
		});
	});
});

describe("a config that still selects a removed memory engine", () => {
	it.each([
		["hindsight", "Hindsight"],
		["mnemopi", "Mnemopi"],
		["mnemosyne", "Mnemopi"],
	])("loads %s as off, says so once, and leaves the config and the data alone", async (saved, name) => {
		using dir = TempDir.createSync("removed-memory-engine-");
		const agentDir = dir.join("agent");
		const configPath = path.join(agentDir, "config.yml");
		const config = `memory:\n  backend: ${saved}\n${saved}:\n  bank: work\n`;
		const data = [
			path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db"),
			path.join(agentDir, "hindsight-outbox", "event.json"),
		];
		await Bun.write(configPath, config);
		for (const file of data) await Bun.write(file, "kept");
		const load = () => Settings.loadIsolated({ cwd: dir.join("project"), agentDir });
		try {
			const settings = await load();
			expect((await resolveMemoryBackend(settings)).id).toBe("off");
			const notice = await takeRemovedMemoryEngineNotice(settings);
			expect(notice).toContain(`no longer has the ${name} memory engine`);
			expect(notice).toContain("left where it is");
			expect(await takeRemovedMemoryEngineNotice(await load())).toBeUndefined();
			expect(await Bun.file(configPath).text()).toBe(config);
			for (const file of data) expect(await Bun.file(file).text()).toBe("kept");
		} finally {
			AgentStorage.close();
		}
	});

	it.each(["off", "local", "sharpshooter"])("says nothing for %s", async backend => {
		expect(await takeRemovedMemoryEngineNotice(Settings.isolated({ "memory.backend": backend }))).toBeUndefined();
	});
});
