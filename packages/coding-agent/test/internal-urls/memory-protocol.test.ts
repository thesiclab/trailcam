import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function reset() {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
}

beforeEach(reset);
afterEach(reset);

function registerSession(id: string, session: AgentSession) {
	AgentRegistry.global().register({ id, displayName: id, kind: "main", session, sessionFile: null });
}

function localSettings() {
	return Settings.isolated({ "memory.backend": "local" });
}

function registerLocal(cwd: string, id: string) {
	registerSession(id, {
		sessionManager: { getCwd: () => cwd, getArtifactsDir: () => null, getSessionId: () => id },
		settings: localSettings(),
	} as unknown as AgentSession);
}

async function withAgentDir(fn: (root: string, agentDir: string) => Promise<void>) {
	await using tmp = TempDir.createSync("memory-protocol-");
	const previous = getAgentDir();
	const agentDir = tmp.join("agent");
	setAgentDir(agentDir);
	try {
		await fn(tmp.path(), agentDir);
	} finally {
		setAgentDir(previous);
	}
}

interface MemoryFixture {
	cwd: string;
	memoryRoot: string;
	agentDir: string;
	cleanupRoot: string;
}

async function withMemoryFixture(fn: (fixture: MemoryFixture) => Promise<void>): Promise<void> {
	await withAgentDir(async (cleanupRoot, agentDir) => {
		const cwd = path.join(cleanupRoot, "project");
		await fs.mkdir(cwd, { recursive: true });
		const memoryRoot = getMemoryRoot(agentDir, cwd);
		await fs.mkdir(memoryRoot, { recursive: true });
		registerLocal(cwd, "test-main");
		await fn({ cwd, memoryRoot, agentDir, cleanupRoot });
	});
}

function createGlobTool(cwd: string): GlobTool {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: localSettings(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
	return new GlobTool(session);
}

describe("MemoryProtocolHandler", () => {
	it("rejects memory URLs when the calling session disables memory", async () => {
		const router = InternalUrlRouter.instance();
		const settings = Settings.isolated({ "memory.backend": "off" });

		await expect(router.resolve("memory://", { settings })).rejects.toThrow("Unknown protocol: memory://");
		await expect(router.resolve("memory://root", { settings })).rejects.toThrow("Unknown protocol: memory://");
	});

	it("reads memory through the calling session's configured registry", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			await Bun.write(path.join(memoryRoot, "memory_summary.md"), "custom registry summary");
			const agentRegistry = new AgentRegistry();
			const settings = localSettings();
			agentRegistry.register({
				id: "custom-session",
				displayName: "custom-session",
				kind: "main",
				session: {
					sessionManager: { getCwd: () => cwd, getSessionId: () => "custom-session" },
					settings,
				} as unknown as AgentSession,
				sessionFile: null,
			});
			const tool = new ReadTool({
				cwd,
				hasUI: false,
				settings,
				agentRegistry,
				getSessionId: () => "custom-session",
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});

			const result = await tool.execute("custom-memory", { path: "memory://root" });

			expect(result.content).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "text",
						text: expect.stringContaining("custom registry summary"),
					}),
				]),
			);
		});
	});

	it("reads memory with a journal-only ToolSession manager", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			const settings = localSettings();
			const manager = SessionManager.inMemory(cwd);
			const journal = {
				appendCustomEntry: manager.appendCustomEntry.bind(manager),
				ensureOnDisk: manager.ensureOnDisk.bind(manager),
				flush: manager.flush.bind(manager),
				getBranch: manager.getBranch.bind(manager),
				getEntries: manager.getEntries.bind(manager),
			};
			const agentRegistry = new AgentRegistry();
			agentRegistry.register({
				id: "journal-owner",
				displayName: "journal-owner",
				kind: "main",
				sessionFile: null,
				session: { settings, sessionManager: manager } as unknown as AgentSession,
			});
			await Bun.write(path.join(memoryRoot, "memory_summary.md"), "journal-only summary");
			const tool = new ReadTool({
				cwd,
				hasUI: false,
				settings,
				agentRegistry,
				sessionManager: journal,
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const result = await tool.execute("journal-memory", { path: "memory://root" });
			expect(
				result.content
					.filter(item => item.type === "text")
					.map(item => item.text)
					.join("\n"),
			).toContain("journal-only summary");
		});
	});

	it("resolves memory://root to memory_summary.md", async () => {
		await withMemoryFixture(async ({ memoryRoot }) => {
			await Bun.write(path.join(memoryRoot, "memory_summary.md"), "summary");

			const router = InternalUrlRouter.instance();
			const resource = await router.resolve("memory://root");

			expect(resource.content).toBe("summary");
			expect(resource.contentType).toBe("text/markdown");
		});
	});

	it("resolves memory://root for a session-id-only caller with no cwd", async () => {
		await withAgentDir(async (root, agentDir) => {
			for (const id of ["sdk-first", "sdk-second"]) {
				const cwd = path.join(root, id);
				await fs.mkdir(cwd, { recursive: true });
				await Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), id);
				registerLocal(cwd, id);
			}
			const resource = await InternalUrlRouter.instance().resolve("memory://root", { sessionId: "sdk-second" });
			expect(resource.content).toBe("sdk-second");
		});
	});

	it("resolves memory://root/<path> within memory root", async () => {
		await withMemoryFixture(async ({ memoryRoot }) => {
			const skillPath = path.join(memoryRoot, "skills", "demo", "SKILL.md");
			await fs.mkdir(path.dirname(skillPath), { recursive: true });
			await Bun.write(skillPath, "demo skill");

			const router = InternalUrlRouter.instance();
			const resource = await router.resolve("memory://root/skills/demo/SKILL.md");

			expect(resource.content).toBe("demo skill");
			expect(resource.contentType).toBe("text/markdown");
		});
	});

	it("prefers the caller cwd memory root over earlier registered sessions", async () => {
		await withAgentDir(async (root, agentDir) => {
			for (const id of ["first", "second"]) {
				const cwd = path.join(root, id);
				await fs.mkdir(cwd, { recursive: true });
				await Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), id);
				registerLocal(cwd, id);
			}
			const cwd = path.join(root, "second");
			const resource = await InternalUrlRouter.instance().resolve("memory://root/memory_summary.md", { cwd });
			expect(resource.content).toBe("second");
			expect(resource.sourcePath).toBe(
				await fs.realpath(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md")),
			);
		});
	});

	it("throws for an unknown memory namespace", async () => {
		await withMemoryFixture(async () => {
			const router = InternalUrlRouter.instance();
			await expect(router.resolve("memory://other/memory_summary.md")).rejects.toThrow(
				/Unknown memory namespace: other\. Supported: root/,
			);
		});
	});

	it("blocks path traversal attempts", async () => {
		await withMemoryFixture(async () => {
			const router = InternalUrlRouter.instance();
			await expect(router.resolve("memory://root/../secret.md")).rejects.toThrow(
				"Path traversal (..) is not allowed in memory:// URLs",
			);
			await expect(router.resolve("memory://root/%2E%2E/secret.md")).rejects.toThrow(
				"Path traversal (..) is not allowed in memory:// URLs",
			);
		});
	});

	it("globs nested directories within the memory root", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			const nestedSkill = path.join(memoryRoot, "skills", "demo", "nested", "SKILL.md");
			await fs.mkdir(path.dirname(nestedSkill), { recursive: true });
			await Bun.write(nestedSkill, "nested skill");
			await Bun.write(path.join(memoryRoot, "skills", "demo", "notes.txt"), "not markdown");

			const tool = createGlobTool(cwd);
			const result = await tool.execute("memory-glob", { path: "memory://root/skills/**/*.md" });

			expect(result.details?.files).toHaveLength(1);
			expect(result.details?.files?.[0]).toEndWith("/skills/demo/nested/SKILL.md");

			const rootResult = await tool.execute("memory-root-glob", { path: "memory://root/**/*.md" });

			expect(rootResult.details?.files).toHaveLength(1);
			expect(rootResult.details?.files?.[0]).toEndWith("/skills/demo/nested/SKILL.md");
		});
	});

	it("preserves literal question-mark wildcards in memory globs", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			const skillsDir = path.join(memoryRoot, "skills");
			await fs.mkdir(skillsDir, { recursive: true });
			await Bun.write(path.join(skillsDir, "a.md"), "single character");
			await Bun.write(path.join(skillsDir, "ab.md"), "two characters");

			const result = await createGlobTool(cwd).execute("memory-question-glob", {
				path: "memory://root/skills/?.md",
			});

			expect(result.details?.files).toHaveLength(1);
			expect(result.details?.files?.[0]).toEndWith("/skills/a.md");
		});
	});

	it("resolves encoded literal glob characters before the wildcard boundary", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			const encodedLiteralDir = path.join(memoryRoot, "skills", "[demo]");
			await fs.mkdir(encodedLiteralDir, { recursive: true });
			await Bun.write(path.join(encodedLiteralDir, "SKILL.md"), "encoded literal directory");

			const result = await createGlobTool(cwd).execute("memory-encoded-literal-glob", {
				path: "memory://root/skills/%5Bdemo%5D/*.md",
			});

			expect(result.details?.files).toEqual(["memory://root/skills/%5Bdemo%5D/SKILL.md"]);
		});
	});

	it("keeps encoded glob characters literal after the wildcard boundary", async () => {
		await withMemoryFixture(async ({ cwd, memoryRoot }) => {
			const skillsDir = path.join(memoryRoot, "skills");
			await fs.mkdir(skillsDir, { recursive: true });
			await Bun.write(path.join(skillsDir, "[demo].md"), "literal brackets");
			await Bun.write(path.join(skillsDir, "d.md"), "single character");

			const result = await createGlobTool(cwd).execute("memory-encoded-suffix-glob", {
				path: "memory://root/*/%5Bdemo%5D.md",
			});

			expect(result.details?.files).toEqual(["memory://root/skills/%5Bdemo%5D.md"]);
		});
	});

	it("throws clear error for missing files", async () => {
		await withMemoryFixture(async () => {
			const router = InternalUrlRouter.instance();
			await expect(router.resolve("memory://root/missing.md")).rejects.toThrow(
				"Memory file not found: memory://root/missing.md",
			);
		});
	});

	it("blocks symlink escapes outside memory root", async () => {
		if (process.platform === "win32") return;

		await withMemoryFixture(async ({ memoryRoot, cleanupRoot }) => {
			const outsideDir = path.join(cleanupRoot, "outside");
			await fs.mkdir(outsideDir, { recursive: true });
			await Bun.write(path.join(outsideDir, "secret.md"), "secret");
			await fs.symlink(outsideDir, path.join(memoryRoot, "linked"));

			const router = InternalUrlRouter.instance();
			await expect(router.resolve("memory://root/linked/secret.md")).rejects.toThrow(
				"memory:// URL escapes memory root",
			);
		});
	});

	it("refuses create targets escaping through a symlinked ancestor or dangling symlink", async () => {
		if (process.platform === "win32") return;

		await withMemoryFixture(async ({ cwd, memoryRoot, cleanupRoot }) => {
			const outsideDir = path.join(cleanupRoot, "outside");
			await fs.mkdir(outsideDir, { recursive: true });
			await fs.symlink(outsideDir, path.join(memoryRoot, "linked"));
			await fs.symlink(path.join(outsideDir, "victim.md"), path.join(memoryRoot, "dangling.md"));

			const router = InternalUrlRouter.instance();
			await expect(router.locate("memory://root/linked/new/f.md", { cwd }, { create: true })).rejects.toThrow(
				"memory:// URL escapes memory root",
			);
			await expect(router.locate("memory://root/dangling.md", { cwd }, { create: true })).rejects.toThrow(
				"memory:// URL goes through a dangling symlink",
			);
		});
	});
});

describe("MemoryProtocolHandler — file-backed root vs non-local backends (issue #11909)", () => {
	it("rejects stale local root artifacts after switching to sharpshooter", async () => {
		await withAgentDir(async cleanupRoot => {
			const cwd = path.join(cleanupRoot, "project");
			await fs.mkdir(cwd, { recursive: true });
			const memoryRoot = getMemoryRoot(getAgentDir(), cwd);
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(path.join(memoryRoot, "memory_summary.md"), "stale local summary");
			const settings = Settings.isolated({ "memory.backend": "sharpshooter" });
			await expect(InternalUrlRouter.instance().resolve("memory://root", { cwd, settings })).rejects.toThrow(
				"File-backed memory artifacts only exist with memory.backend=local (active backend: sharpshooter).",
			);
		});
	});

	it("keeps the 'run a session' message for local backend before consolidation writes the root", async () => {
		await withAgentDir(async cleanupRoot => {
			const cwd = path.join(cleanupRoot, "project");
			await fs.mkdir(cwd, { recursive: true });
			const settings = localSettings();
			await expect(InternalUrlRouter.instance().resolve("memory://root", { cwd, settings })).rejects.toThrow(
				"Memory artifacts are not available for this project yet. Run a session with memories enabled first.",
			);
		});
	});

	it("advertises memory://root only on the local backend that can populate it", async () => {
		const router = InternalUrlRouter.instance();
		const other = await router.complete("memory", "", {
			settings: Settings.isolated({ "memory.backend": "sharpshooter" }),
		});
		expect((other ?? []).map(item => item.value)).not.toContain("root");
		const local = await router.complete("memory", "", {
			settings: localSettings(),
		});
		expect((local ?? []).map(item => item.value)).toContain("root");
	});
});
