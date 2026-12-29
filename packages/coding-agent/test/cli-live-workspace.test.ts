import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { liveWorkspaceArgs, parseArgs } from "@thesiclab/trailcam-coding-agent/cli/args";
import { openLiveWorkspaceSession } from "@thesiclab/trailcam-coding-agent/main";
import { daemonClient } from "@thesiclab/trailcam-coding-agent/daemon/client";
import { SESSION_LEASES_KIND } from "@thesiclab/trailcam-coding-agent/session/move-control";
import { getSessionsDir } from "@thesiclab/trailcam-utils/dirs";
import { markSessionMoved } from "@thesiclab/trailcam-coding-agent/session/session-transfer";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { useTempAgentDir } from "./helpers/session-dirs-3";

const launch = path.resolve("policy-root");
const cwd = path.resolve("resumed-project");

describe("sibling CLI launch policy", () => {
	let overlays: string | undefined;
	beforeEach(() => {
		overlays = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;
	});
	afterEach(() => {
		if (overlays === undefined) delete process.env.PI_CONFIG_FILES;
		else process.env.PI_CONFIG_FILES = overlays;
	});

	it("replays effective capabilities and limits, not messages, media, one-shot goals or session identity", () => {
		const parsed = parseArgs([
			"--cwd",
			"original",
			"--offline",
			"--model=vendor/x",
			"--approval-mode=always-ask",
			"--no-tools",
			"--tools=read",
			"--only-mcp=",
			"--warn-cost=.2",
			"--max-time=3m",
			"--session-dir=records",
			"--no-extensions",
			"--no-context-files",
			"--add-dir=shared",
			"--config=a.yaml",
			"--config=b.yaml",
			"--fork=parent",
			"--session-id=original",
			"--provider-session-id=old",
			"--prompt-cache-key=old-key",
			"--goal",
			"private objective",
			"@input.jpg",
			"private message",
			"--",
			"--yolo",
			"@audio.mp3",
		]);
		const argv = liveWorkspaceArgs(parsed, launch, cwd);
		expect(argv).toBeDefined();
		expect(parseArgs([...(argv ?? []), "--session-id", "sibling"])).toEqual(
			parseArgs([
				"--session-id",
				"sibling",
				"--offline",
				"--model",
				"vendor/x",
				"--approval-mode",
				"always-ask",
				"--no-tools",
				"--tools",
				"read",
				"--only-mcp=",
				"--warn-cost=0.2",
				"--max-time=180",
				"--no-extensions",
				"--no-context-files",
				"--session-dir",
				path.join(launch, "records"),
				"--add-dir",
				path.join(cwd, "shared"),
				"--config",
				path.join(launch, "a.yaml"),
				"--config",
				path.join(launch, "b.yaml"),
			]),
		);
	});

	it("pins explicit extension, plugin, skill and system-prompt files before the child changes cwd", () => {
		const parsed = parseArgs([
			"-e",
			"ext.ts",
			"--plugin-dir",
			"plug",
			"--skill",
			"s",
			"--system-prompt=p.md",
			"--no-extensions",
		]);
		const sys = path.join(cwd, "p.md");
		expect(
			parseArgs(liveWorkspaceArgs(parsed, launch, cwd, { promptFiles: { systemPromptFile: sys } }) ?? []),
		).toMatchObject({
			extensions: [path.join(cwd, "ext.ts")],
			pluginDirs: [path.join(launch, "plug")],
			skillPaths: [path.join(cwd, "s")],
			systemPrompt: sys,
			noExtensions: true,
			messages: [],
		});
	});

	it("keeps the exact trusted module startup resolved, not the mutable link it was launched with", () => {
		const parsed = parseArgs(["--trusted-extension", path.join(cwd, "link.ts")]);
		const file = path.join(cwd, "authorized.ts");
		const argv = liveWorkspaceArgs(parsed, launch, cwd, { additionalExtensionPaths: [file] });
		expect(parseArgs(argv ?? []).trustedExtensions).toEqual([file]);
	});

	it.each(["--no-session", "--api-key=secret", "--system-prompt=literal", "--append-system-prompt=literal"])(
		"does not relax or copy unsupported policy: %s",
		flag => expect(liveWorkspaceArgs(parseArgs([flag]), launch, cwd)).toBeUndefined(),
	);

	it("rejects extension-owned flags including shadowed built-ins without values", () => {
		const flags = new Map([
			["plan", { type: "string" as const }],
			["credential", { type: "string" as const }],
		]);
		for (const argv of [["--plan"], ["--credential", "secret"], ["--plan=--no-tools"]]) {
			expect(liveWorkspaceArgs(parseArgs(argv, flags), launch, cwd)).toBeUndefined();
		}
	});

	it("does not re-resolve a relative inherited policy overlay in a different project", () => {
		process.env.PI_CONFIG_FILES = "policy.yaml";
		expect(liveWorkspaceArgs(parseArgs([]), launch, cwd)).toBeUndefined();
	});
});

describe("workspace-owned session identity", () => {
	const dirs = useTempAgentDir("trailcam-workspace-cli-");

	it("allows fresh chats offline but never reopens existing history on a process-local claim", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const id = randomUUID();
		const fresh = await openLiveWorkspaceSession(parseArgs(["--session-id", id]), id, dirs.cwd);
		const file = fresh.getSessionFile()!;
		try {
			await fresh.ensureOnDisk();
		} finally {
			await fresh.close();
		}
		const refusals: string[] = [];
		await expect(
			openLiveWorkspaceSession(parseArgs(["--resume", file]), id, dirs.cwd, reason => refusals.push(reason)),
		).rejects.toThrow("daemon");
		expect(refusals).toEqual(["no-broker"]);
	});
	it("creates a fresh named chat and reopens only that exact path and id", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const id = randomUUID();
		const named = parseArgs(["--session-id", id]);
		await expect(
			openLiveWorkspaceSession(parseArgs(["--session-id", id, "--goal=original"]), id, dirs.cwd),
		).rejects.toThrow("only launch policy");
		const fresh = await openLiveWorkspaceSession(named, id, dirs.cwd);
		const file = fresh.getSessionFile()!;
		try {
			expect(fresh.getSessionId()).toBe(id);
			await fresh.ensureOnDisk();
		} finally {
			await fresh.close();
		}
		await expect(openLiveWorkspaceSession(named, id, dirs.cwd)).rejects.toThrow("already in use");
		const byPath = parseArgs(["--resume", file]);
		await expect(openLiveWorkspaceSession(byPath, randomUUID(), dirs.cwd)).rejects.toThrow("identity");
		const otherWriter = await daemonClient();
		const lease = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await otherWriter.call(SESSION_LEASES_KIND, "claim", lease)).toBe(true);
		try {
			await expect(openLiveWorkspaceSession(byPath, id, dirs.cwd)).rejects.toThrow("already open");
		} finally {
			await otherWriter.call(SESSION_LEASES_KIND, "release", lease);
		}
		const reopened = await openLiveWorkspaceSession(byPath, id, dirs.cwd);
		try {
			expect(reopened.getSessionFile()).toBe(file);
		} finally {
			await reopened.close();
		}
		await markSessionMoved(file, "elsewhere");
		await expect(openLiveWorkspaceSession(byPath, id, dirs.cwd)).rejects.toThrow("moved");
	});
});
