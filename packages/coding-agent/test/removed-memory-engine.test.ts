import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { removedMemoryEngineNotice } from "@thesiclab/trailcam-coding-agent/config/removed-memory-engine";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { AgentStorage } from "@thesiclab/trailcam-coding-agent/session/agent-storage";
import { TempDir } from "@thesiclab/trailcam-utils";

describe("a config that still names a removed memory engine", () => {
	let dir: TempDir;
	let agentDir: string;
	beforeEach(() => {
		dir = TempDir.createSync("removed-memory-engine-");
		agentDir = dir.join("agent");
	});
	afterEach(() => {
		AgentStorage.close();
		dir.removeSync();
	});

	const load = (configFiles?: string[]) => Settings.loadIsolated({ cwd: dir.join("project"), agentDir, configFiles });
	const noticeFor = async (config: string) => {
		await Bun.write(path.join(agentDir, "config.yml"), config);
		return removedMemoryEngineNotice(await load());
	};

	it.each([
		["memory:\n  backend: hindsight\n", "the Hindsight memory engine."],
		["memory:\n  backend: mnemopi\n", "the Mnemopi memory engine."],
		["memory:\n  backend: mnemosyne\n", "the Mnemopi memory engine."],
		["memory:\n  backend: local\n", "the local memory engine."],
		["memory:\n  backend: sharpshooter\n", "the Sharpshooter memory engine."],
		["memories:\n  enabled: true\n", "the local memory engine."],
		["memory:\n  backend: off\nsharpshooter:\n  intervalMinutes: 9\n", "the Sharpshooter memory engine."],
		["memory:\n  backend: local\nsharpshooter:\n  model: a/b\n", "the local and Sharpshooter memory engines."],
	])("says so for %j until it was shown, and leaves the config and the data alone", async (config, names) => {
		const data = [
			"memories/project/learned.md",
			"memories/sharpshooter/bank/style.md",
			"memories/mnemopi/mnemopi.db",
		];
		for (const file of data) await Bun.write(path.join(agentDir, file), "kept");

		// A start that nobody saw does not use the notice up.
		await noticeFor(config);
		const notice = await removedMemoryEngineNotice(await load());
		expect(notice?.message).toContain(`no longer has ${names}`);
		expect(notice?.message).toContain("left where it is");
		await notice?.markShown();

		expect(await removedMemoryEngineNotice(await load())).toBeUndefined();
		expect(await Bun.file(path.join(agentDir, "config.yml")).text()).toBe(config);
		for (const file of data) expect(await Bun.file(path.join(agentDir, file)).text()).toBe("kept");
	});

	it("tells about each removed engine once", async () => {
		await (await noticeFor("memory:\n  backend: hindsight\n"))?.markShown();
		const second = await noticeFor("memory:\n  backend: local\n");
		expect(second?.message).toContain("the local memory engine");
		await second?.markShown();
		expect(await noticeFor("memory:\n  backend: hindsight\n")).toBeUndefined();
		expect(await noticeFor("memory:\n  backend: local\n")).toBeUndefined();
	});

	it("reads a --config overlay too", async () => {
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, "memory:\n  backend: sharpshooter\n");
		expect((await removedMemoryEngineNotice(await load([overlay])))?.message).toContain("Sharpshooter");
	});

	it.each(["", "memory:\n  backend: off\n"])("says nothing for %j", async config => {
		expect(await noticeFor(config)).toBeUndefined();
	});
});
