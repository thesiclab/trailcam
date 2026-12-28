import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getProjectAgentDir, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("createAgentSession cwd after /move", () => {
	let kit: LeanSessionKit;
	let cwdA: string;
	let cwdB: string;
	let agentDir: string;
	beforeEach(() => {
		kit = new LeanSessionKit("pi-sdk-move-cwd-", { keys: ["openai"] });
		[cwdA, cwdB, agentDir] = ["cwd-a", "cwd-b", "agent"].map(name => kit.dir.join(name));
	});
	afterEach(async () => {
		await kit.disposeSessions();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	/** Writes each cwd's project config, then loads cwd-a's settings the way a real launch does. */
	async function loadProjectSettings(config: (cwd: string) => Record<string, unknown>) {
		for (const cwd of [cwdA, cwdB]) {
			await Bun.write(path.join(getProjectAgentDir(cwd), "config.yml"), Bun.YAML.stringify(config(cwd)));
		}
		return Settings.loadIsolated({ cwd: cwdA, agentDir });
	}

	/** Starts a persisted session in cwd-a, with its session dir under the agent dir. */
	async function startInA(options: Partial<CreateAgentSessionOptions>) {
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		const session = await kit.start({
			cwd: cwdA,
			agentDir,
			sessionManager,
			toolNames: ["read"],
			rules: [],
			...options,
		});
		return { session, sessionManager };
	}

	it("runs tools from the moved session directory", async () => {
		fs.mkdirSync(cwdA);
		await Bun.write(path.join(cwdB, "moved.txt"), "moved cwd");
		const { session, sessionManager } = await startInA({ settings: Settings.isolated() });
		await sessionManager.moveTo(cwdB);
		expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
		// A relative read proves cwd rebinding without creating the process-scoped shell snapshot cache.
		const result = await session.getToolByName("read")!.execute("read-after-move", { path: "moved.txt" });
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("moved cwd");
	});

	/** Runs headless `/move` to cwd-b and returns its output. */
	async function moveToB(
		session: Awaited<ReturnType<typeof startInA>>["session"],
		sessionManager: SessionManager,
		settings: Settings,
	) {
		const output: string[] = [];
		const originalProjectDir = getProjectDir();
		try {
			await executeAcpBuiltinSlashCommand(`/move ${cwdB}`, {
				session,
				sessionManager,
				settings,
				cwd: cwdA,
				output: text => void output.push(text),
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
		} finally {
			setProjectDir(originalProjectDir);
		}
		return output.join("\n");
	}

	it("replaces the source project's memory with the destination's on /move", async () => {
		const settings = await loadProjectSettings(() => ({ memory: { backend: "sharpshooter" } }));
		for (const [cwd, decision] of [
			[cwdA, "SOURCE-DECISION"],
			[cwdB, "DESTINATION-DECISION"],
		] as const) {
			await Bun.write(sharpshooterMemoryFilePath(agentDir, cwd, "architecture.md"), `- ${decision}\n`);
		}
		const { session, sessionManager } = await startInA({ settings });
		expect(session.systemPrompt.join("\n")).toContain("SOURCE-DECISION");

		expect(await moveToB(session, sessionManager, settings)).toContain("Moved to ");
		const moved = session.systemPrompt.join("\n");
		expect(moved).toContain("DESTINATION-DECISION");
		expect(moved).not.toContain("SOURCE-DECISION");
	});

	it("keeps memory off in restricted sessions after /move", async () => {
		const settings = await loadProjectSettings(() => ({ memory: { backend: "sharpshooter" } }));
		const start = spyOn(sharpshooterBackend, "start");
		try {
			const { session, sessionManager } = await startInA({ settings, restrictToolNames: true });
			expect(await moveToB(session, sessionManager, settings)).toContain("Moved to ");
			// Explicit backend reapplication must preserve the same startup policy.
			await session.applyMemoryBackend();
			expect(start).not.toHaveBeenCalled();
			expect(session.getActiveToolNames()).toEqual(["read"]);
		} finally {
			start.mockRestore();
		}
	});
});
