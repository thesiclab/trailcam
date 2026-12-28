import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { EssenceProfile } from "../../../src/trailcam/essence/consent";
import * as ask from "../../../src/trailcam/hooks/ask";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { registerHooksMenu } from "../../../src/trailcam/hooks/menu";
import { notesGuard } from "../../../src/trailcam/hooks/notes-guard";
import { protectedFiles } from "../../../src/trailcam/hooks/protected-files";

type Answer = { block?: boolean; reason?: string } | undefined;
type Handler = (event: object, ctx: object) => Promise<Answer>;
type Reply = string | Error | "never";

const secret = `ghp_${"a1B2".repeat(9)}`;
const known = "made-up-known-value";
const rule = "Always answer me in two sentences.";
const fact = "The spare key is in the blue box.";
const claude = (id: string) =>
	buildModel({
		provider: "anthropic",
		api: "anthropic-messages",
		id,
		name: id,
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
const chat = claude("claude-opus-5-6");
const small = claude("claude-haiku-5-5");

let dir: TempDir;
let store: string;
let asked: Mock<typeof ask.askUser>;
let told: Mock<typeof ask.tellUserOnce>;
let model: Mock<typeof ai.completeSimple>;
/** What the fake small model answers. */
let reply: Reply;
beforeAll(() => {
	asked = spyOn(ask, "askUser");
	told = spyOn(ask, "tellUserOnce");
	model = spyOn(ai, "completeSimple");
});
afterAll(() => {
	for (const mock of [asked, told, model]) mock.mockRestore();
});
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-notes-guard-");
	asked.mockReset();
	asked.mockResolvedValue(undefined);
	told.mockReset();
	told.mockResolvedValue(undefined);
	reply = "no";
	model.mockReset();
	model.mockImplementation(async () => {
		if (reply instanceof Error) throw reply;
		if (reply === "never") return Promise.withResolvers<ai.AssistantMessage>().promise;
		return { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } as ai.AssistantMessage;
	});
	await fs.mkdir(dir.join("work"));
	await fs.mkdir(dir.join("home"), { mode: 0o700 });
	const profile = new EssenceProfile(dir.join("home"), undefined, dir.join("work"));
	store = profile.freshPath;
	await fs.mkdir(path.join(store, "cards"), { recursive: true, mode: 0o700 });
	await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: store });
});
afterEach(() => dir.remove());

const allow = () => asked.mockImplementation(async (_title, options) => options[1]);
const title = () => asked.mock.lastCall![0];
const seenByModel = () => JSON.stringify(model.mock.lastCall![1].messages);

describe.each(["main", "sub"] as const)("for a %s agent", kind => {
	/** One session's guard, and its tool calls. */
	function open(cwd = dir.join("work")) {
		const handlers: Handler[] = [];
		const pi = { on: (_name: string, added: Handler) => handlers.push(added) } as unknown as ExtensionAPI;
		// In the order Trailcam binds them.
		protectedFiles(pi, dir.path());
		notesGuard(pi, dir.path(), dir.join("home"));
		const ctx = {
			cwd,
			agent: { kind, id: kind === "main" ? "Main" : "Builder" },
			model: chat,
			modelRegistry: { getAvailable: () => [chat, small], resolver: () => "fixture" },
			redactJobLabel: (text: string) => text.replaceAll(known, "[hidden]"),
			sessionManager: {
				getSessionId: () => "s",
				getSessionFile: () => undefined,
				getArtifactsDir: () => dir.join("session"),
			},
		};
		const call = (toolName: string, input: object, targets?: string[]) =>
			withActiveSettings(Settings.isolated({ "contextFiles.extra": ["TEAM.md"] }), async () => {
				const event = { type: "tool_call", toolName, toolCallId: "t", input, getApprovalTargets: () => targets };
				for (const handler of handlers) {
					const answer = await handler(event, ctx);
					if (answer) return answer;
				}
				return undefined;
			});
		return {
			call,
			write: (file: string, content = fact) => call("write", { path: file, content }),
			bash: (command: string) => call("bash", { command }),
		};
	}

	test("a new or old note outside the places is stopped without a yes, and the reason names the places", async () => {
		await Bun.write(dir.join("old/list.txt"), "one\n");
		const { write, call, bash } = open();
		const old = dir.join("old/list.txt");
		for (const answer of [
			await write("~/tmp/plan.md"),
			await write("notes.md"),
			await write(old),
			await call("edit", { input: "x" }, [old]),
			await call("ast_edit", { ops: [], paths: [old] }),
			await bash("echo x > ~/tmp/plan.md"),
		]) {
			expect(answer).toMatchObject({ block: true });
			for (const place of ["sketchbook", "landscapes", "cards", "strokes", "brushes", store, "trailcam-drafts"])
				expect(answer?.reason).toContain(place);
		}
		expect(asked).toHaveBeenCalledTimes(6);
		expect(model).not.toHaveBeenCalled();
	});

	test("the popup shows the file and the text, and yes covers that one file", async () => {
		allow();
		const { write } = open();
		expect(await write("notes.md", "Buy soil")).toBeUndefined();
		expect(title()).toContain(kind === "main" ? "The agent wants" : "The started agent Builder wants");
		expect(title()).toContain(await fs.realpath(dir.join("work")));
		expect(title()).toContain("Buy soil");
		// Enter alone picks the first.
		expect(asked.mock.lastCall![1][0]).toBe("No");
		expect(await write("notes.md", "Buy more soil")).toBeUndefined();
		expect(asked).toHaveBeenCalledTimes(1);
		await write("other.md");
		expect(asked).toHaveBeenCalledTimes(2);
	});

	test("shell writes are seen: redirects, heredocs, tee, cp, mv and sed -i", async () => {
		await Bun.write(dir.join("work/a.log"), "x\n");
		await fs.mkdir(dir.join("work/sub"));
		const { bash } = open();
		for (const command of [
			"echo x >> notes.md",
			"cat > notes.md <<'EOF'\nx\nEOF",
			"echo x | tee notes.txt",
			"cp a.log notes.md",
			"mv a.log sub/notes.md",
			`mv ${path.join(store, "cards/home.md")} sub`,
			"sed -i s/a/b/ notes.md",
			"cd sub && echo x > notes.md",
		])
			expect(await bash(command), command).toMatchObject({ block: true });
	});

	test("a note that is also a protected file asks once for each change", async () => {
		await Bun.write(
			hooksFilePath(dir.path()),
			`trailcam:\n  protected-files:\n    files: ${JSON.stringify([dir.join("work/mine.txt")])}\n`,
		);
		allow();
		const { write, bash } = open();
		expect(await write("mine.txt")).toBeUndefined();
		expect(asked).toHaveBeenCalledTimes(1);
		expect(title()).toContain("a file you protect");
		expect(await bash("echo x >> mine.txt")).toBeUndefined();
		expect(asked).toHaveBeenCalledTimes(2);
		// A yes for the protected file does not cover another note in the same call.
		expect(await bash("echo x | tee mine.txt other.txt")).toBeUndefined();
		expect(asked).toHaveBeenCalledTimes(4);
		expect(title()).toContain("other.txt");
	});

	test("other files, reading and deleting are free", async () => {
		const { write, bash, call } = open();
		expect(await write("a.ts")).toBeUndefined();
		for (const command of ["cat notes.md > a.log", "rm notes.md", "mv notes.md a.log", "echo 'x > notes.md'"])
			expect(await bash(command), command).toBeUndefined();
		expect(await call("read", { path: "notes.md" }, [dir.join("work/notes.md")])).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	test("drafts for GitHub, session files and internal addresses are free", async () => {
		const { write, bash } = open();
		for (const file of [
			path.join(os.tmpdir(), "trailcam-drafts/body.md"),
			dir.join("session/local/plan.md"),
			"local://plan.md",
			"agent://Main",
		])
			expect(await write(file, rule), file).toBeUndefined();
		expect(await bash("echo x > local://plan.md")).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
		expect(model).not.toHaveBeenCalled();
	});

	test("a repository and its worktree are free, except for instruction files", async () => {
		const repo = dir.join("repo");
		const tree = dir.join("tree");
		await $`git init -q ${repo} && git -C ${repo} -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m one && git -C ${repo} worktree add -q ${tree}`.quiet();
		for (const root of [repo, tree]) {
			const { write, bash } = open(root);
			for (const file of ["README.md", "docs/new/page.md", "notes.txt"])
				expect(await write(file), file).toBeUndefined();
			expect(asked).not.toHaveBeenCalled();
			for (const file of [
				"AGENTS.md",
				"docs/CLAUDE.md",
				"CLAUDE.local.md",
				"GEMINI.md",
				".trailcam/SYSTEM.md",
				".trailcam/RULES.md",
				".cursorrules",
				".claude/rules/style.md",
				"TEAM.md",
			])
				expect(await write(file), file).toMatchObject({ block: true });
			expect(await bash("echo x >> AGENTS.md")).toMatchObject({ block: true });
			allow();
			expect(await write("AGENTS.md")).toBeUndefined();
			const before = asked.mock.calls.length;
			// Each change of an instruction file asks.
			await write("AGENTS.md");
			expect(asked).toHaveBeenCalledTimes(before + 1);
			asked.mockReset();
		}
	});

	test("a link in a repository does not hide a note outside it", async () => {
		await $`git init -q ${dir.join("work")}`.quiet();
		await Bun.write(dir.join("old/list.md"), "one\n");
		await fs.symlink(dir.join("old/list.md"), dir.join("work/list.md"));
		expect(await open().write("list.md")).toMatchObject({ block: true });
	});

	test("the Essence places take a plain fact without a question, new pages included", async () => {
		const { write, bash, call } = open();
		for (const page of ["sketchbook/2026-12", "landscapes/home", "cards/home", "strokes/new", "brushes/new"])
			expect(await write(path.join(store, `${page}.md`)), page).toBeUndefined();
		expect(await bash(`echo '${fact}' >> ${store}/cards/home.md`)).toBeUndefined();
		expect(await call("essence_note", { text: fact })).toBeUndefined();
		expect(model).toHaveBeenCalledTimes(7);
		expect(model.mock.calls.every(([to]) => to.id === small.id)).toBeTrue();
		expect(asked).not.toHaveBeenCalled();
		// The rest of the store is not a place for notes.
		expect(await write(path.join(store, "portrait.md"))).toMatchObject({ block: true });
	});

	test("a rule about the agent's behavior needs a yes, whichever way it is saved", async () => {
		reply = "yes";
		await Bun.write(dir.join("work/a.log"), rule);
		const { write, bash, call } = open();
		const card = path.join(store, "cards/home.md");
		const saves = [
			() => write(card, rule),
			() => call("edit", { path: card, old_string: "a", new_string: rule }, [card]),
			() => bash(`cat >> ${card} <<'EOF'\n${rule}\nEOF`),
			() => bash(`cp a.log ${card}`),
			() => call("essence_note", { text: rule }),
			() =>
				call("essence_propose", { landscape: "landscape:home", text: rule, reason: "x", card: { title: "Tone" } }),
		];
		for (const save of saves) {
			expect(await save()).toMatchObject({ block: true });
			expect(seenByModel()).toContain(rule);
			expect(title()).toContain(rule);
		}
		allow();
		for (const save of saves) expect(await save()).toBeUndefined();
		expect(told).not.toHaveBeenCalled();
	});

	test.each<[string, Reply]>([
		["fails", new Error("offline")],
		["times out", "never"],
		["gives an unreadable answer", "Perhaps."],
	])(
		"the save goes through and the person is told when the model %s",
		async (_name, answer) => {
			reply = answer;
			const started = performance.now();
			expect(await open().call("essence_note", { text: rule })).toBeUndefined();
			expect(performance.now() - started).toBeLessThan(6_000);
			expect(told).toHaveBeenCalledTimes(1);
			expect(asked).not.toHaveBeenCalled();
		},
		10_000,
	);

	test("secrets are masked before the model reads the text", async () => {
		await open().call("essence_note", { text: `${fact} ${secret} ${known}` });
		expect(seenByModel()).toContain(fact);
		expect(seenByModel()).not.toContain(secret);
		expect(seenByModel()).not.toContain(known);
	});

	test("switched off in /hooks it neither asks nor reads", async () => {
		reply = "yes";
		const { write, call } = open();
		expect(await write("notes.md")).toMatchObject({ block: true });
		let menu: ((args: string, ctx: object) => Promise<void>) | undefined;
		registerHooksMenu(
			{
				registerCommand: (_name: string, command: { handler: typeof menu }) => (menu = command.handler),
			} as unknown as ExtensionAPI,
			dir.path(),
		);
		const picks = ["notes-guard", "Turn off"];
		await menu!("", {
			hasUI: true,
			agent: { kind: "main" },
			ui: {
				notify() {},
				select: async (_title: string, options: string[]) => {
					const pick = picks.shift()!;
					return options.find(option => option.includes(pick));
				},
			},
		});
		asked.mockClear();
		expect(await write("notes.md")).toBeUndefined();
		expect(await call("essence_note", { text: rule })).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
		expect(model).not.toHaveBeenCalled();
	});
});
