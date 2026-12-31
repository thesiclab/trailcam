import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as ai from "@thesiclab/trailcam-ai";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { Settings, withActiveSettings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { foreman, readVerdict } from "../../../src/trailcam/hooks/foreman";
import { launcher, scriptedHome, session, spawn } from "../../helpers/scripted-home";

const chat = buildModel({
	id: "claude-haiku-5-5",
	name: "claude-haiku-5-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
});
const request = {
	check: "a test for the menu color",
	target: "the menu, not important",
	failure: "a wrong color, easy to see",
	minutes: 4,
	covered: "nothing",
	files: ["menu.test.ts"],
};

let dir: TempDir;
let model: Mock<typeof ai.completeSimple>;
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-foreman-");
	await $`git init -q`.cwd(dir.path()).quiet();
	await Bun.write(hooksFilePath(dir.join("agent")), "trailcam:\n  foreman: on\n");
	model = spyOn(ai, "completeSimple");
});
afterEach(async () => {
	model.mockRestore();
	await dir.remove();
});

const says = (text: string) =>
	model.mockResolvedValue({
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
	} as ai.AssistantMessage);

interface Tool {
	execute(...args: unknown[]): Promise<{ content: { text: string }[] }>;
}

/** The foreman of one session. */
function open({ active = ["foreman"] } = {}) {
	let handler: ((event: object, ctx: object) => Promise<{ block: boolean } | undefined>) | undefined;
	let tool: Tool | undefined;
	const chatLines: string[] = [];
	foreman(
		{
			on: (_name: string, given: typeof handler) => (handler = given),
			registerTool: (given: Tool) => (tool = given),
			registerMessageRenderer: () => {},
			getActiveTools: () => active,
			sendMessage: (message: { content: string; display: boolean }) =>
				message.display && chatLines.push(message.content),
		} as unknown as ExtensionAPI,
		dir.join("agent"),
	);
	const ctx = {
		cwd: dir.path(),
		agent: { kind: "main", id: "Main" },
		model: chat,
		modelRegistry: { getAvailable: () => [chat], resolver: () => "fixture" },
		sessionManager: { getSessionId: () => "s", getBranch: () => [] },
	};
	return {
		registered: tool !== undefined,
		chatLines,
		ask: async (input: object = request, signal?: AbortSignal) =>
			(await withActiveSettings(Settings.isolated({}), () => tool!.execute("t", input, signal, undefined, ctx)))
				.content[0]!.text,
		stopped: async (toolName: string, input: object) =>
			(await handler!({ toolName, toolCallId: "t", input }, ctx))?.block === true,
	};
}
const write = (file: string) => ["write", { path: file, content: "x" }] as const;

test("reads the verdict and its reason, and nothing from another answer", () => {
	expect(readVerdict("skip it: It adds 4 minutes.")).toEqual({ verdict: "skip it", reason: "It adds 4 minutes." });
	expect(readVerdict("**Do it**: Lost data is bad.")).toEqual({ verdict: "do it", reason: "Lost data is bad." });
	expect(readVerdict("I would think about it")).toBeUndefined();
});

describe("a new test file", () => {
	test("stays stopped after skip it, until the person's own words overrule it", async () => {
		says("skip it: A wrong color is easy to see.");
		const { ask, stopped, chatLines } = open();
		expect(await stopped(...write("menu.test.ts"))).toBe(true);
		const verdict = "Foreman: skip it (a test for the menu color). A wrong color is easy to see.";
		expect(await ask()).toContain(verdict);
		expect(chatLines).toEqual([verdict]);
		expect(await stopped(...write("menu.test.ts"))).toBe(true);
		expect(await ask({ ...request, asked: "write it anyway" })).toContain('the person said "write it anyway"');
		expect(model).toHaveBeenCalledTimes(1);
		expect(await stopped(...write("menu.test.ts"))).toBe(false);
	});

	test("goes through after do it, but only the named one", async () => {
		says("do it: It guards the main job.");
		const { ask, stopped } = open();
		expect(await ask()).toContain("still needs the person's yes");
		expect(await stopped(...write("menu.test.ts"))).toBe(false);
		expect(await stopped(...write("other.test.ts"))).toBe(true);
	});

	test("goes through when the model fails or its answer cannot be read", async () => {
		says("Hmm.");
		const first = open();
		expect(await first.ask()).toContain("the normal rules apply");
		expect(await first.stopped(...write("menu.test.ts"))).toBe(false);
		model.mockRejectedValue(new Error("offline"));
		const second = open();
		expect(await second.ask()).toContain("the normal rules apply");
		expect(await second.stopped(...write("menu.test.ts"))).toBe(false);
	});

	test("is known by its name, also in a shell command", async () => {
		const { stopped } = open();
		for (const file of ["a_test.go", "src/test_a.py", "ATest.java", "a.spec.tsx"])
			expect(await stopped(...write(file)), file).toBe(true);
		for (const file of ["latest.ts", "contest.py", "test-plan.md", "attest.go"])
			expect(await stopped(...write(file)), file).toBe(false);
		expect(await stopped("bash", { command: "echo x > new.test.ts" })).toBe(true);
	});

	test("is not stopped when it exists, or when the agent cannot ask", async () => {
		await Bun.write(dir.join("old.test.ts"), "x");
		expect(await open().stopped(...write("old.test.ts"))).toBe(false);
		expect(await open({ active: ["write"] }).stopped(...write("menu.test.ts"))).toBe(false);
	});
});

test("a stopped turn stops the question", async () => {
	model.mockReturnValue(Promise.withResolvers<ai.AssistantMessage>().promise);
	await expect(open().ask(request, AbortSignal.abort())).rejects.toThrow();
});

test("nothing is there while it is off", async () => {
	await Bun.write(hooksFilePath(dir.join("agent")), "trailcam: {}\n");
	expect(open().registered).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"the main session and a started agent are stopped, ask, and then go on",
	async () => {
		using tmp = TempDir.createSync("trailcam-foreman-session-");
		const steps = (who: string) => {
			const create = ["bash", { command: `echo x > ${who}.test.ts`, i: "Adding a test" }] as [string, object];
			const ask = ["foreman", { ...request, files: [`${who}.test.ts`], i: "Asking" }] as [string, object];
			return [[create], [ask], [create]];
		};
		const run = await scriptedHome(
			tmp,
			{ main: [...steps("main"), [spawn]], child: steps("child") },
			"trailcam:\n  foreman: on\n",
		);
		using _server = run.server;
		await $`git init -q`.cwd(run.cwd).quiet();
		const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
			cwd: run.cwd,
			env: run.env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 30_000,
		});
		expect(await trust.exited).toBe(0);
		const child = Bun.spawn([launcher, ...session, "-p", "ROLE-main"], {
			cwd: run.cwd,
			env: run.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 90_000,
		});
		const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		expect(status, `${out}\n${err}`).toBe(0);
		for (const who of ["main", "child"]) {
			expect(run.seen[who], who).toContain("Stopped by the foreman");
			expect(run.seen[who], who).toContain("Foreman: no answer");
			expect(await fs.readFile(path.join(run.cwd, `${who}.test.ts`), "utf8"), who).toBe("x\n");
		}
	},
	120_000,
);
