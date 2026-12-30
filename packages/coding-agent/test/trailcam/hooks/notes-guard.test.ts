import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@thesiclab/trailcam-ai";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { Settings, withActiveSettings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { EditStore } from "@thesiclab/trailcam-natives";
import { TempDir } from "@thesiclab/trailcam-utils";
import { getAgentDir, setAgentDir } from "@thesiclab/trailcam-utils/dirs";
import { refreshShellConfigCache } from "@thesiclab/trailcam-utils/procmgr";
import { $ } from "bun";
import { EssenceClient } from "../../../src/trailcam/essence/client";
import { EssenceProfile } from "../../../src/trailcam/essence/consent";
import { Content } from "../../../src/trailcam/essence/content";
import { essenceTools } from "../../../src/trailcam/essence/tools";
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
const ownAgentDir = getAgentDir();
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
	setAgentDir(dir.path());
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
	// The other folders of a test must not count as temporary.
	spyOn(os, "tmpdir").mockReturnValue(dir.join("temporary"));
	await fs.mkdir(dir.join("temporary"));
	await fs.mkdir(dir.join("work"));
	await fs.mkdir(dir.join("home"), { mode: 0o700 });
	const profile = new EssenceProfile(dir.join("home"), undefined, dir.join("work"));
	store = profile.freshPath;
	await fs.mkdir(path.join(store, "cards"), { recursive: true, mode: 0o700 });
	await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: store });
});
afterEach(() => {
	spyOn(os, "tmpdir").mockRestore();
	setAgentDir(ownAgentDir);
	return dir.remove();
});

/** The tag that a read of `file` as it is now gives a hashline edit. */
const tagOf = (file: string) => new EditStore().recordSnapshotFile(file);
const allow = () => asked.mockImplementation(async (_title, options) => options[1]);
const title = () => asked.mock.lastCall![0];
const seenByModel = () => JSON.stringify(model.mock.lastCall![1].messages);

describe.each(["main", "sub"] as const)("for a %s agent", kind => {
	/** One session's guard, and its tool calls. */
	function open(cwd = dir.join("work"), models: ai.Model[] = [chat, small], offline = false, modelRoles = {}) {
		const handlers: Handler[] = [];
		const pi = { on: (_name: string, added: Handler) => handlers.push(added) } as unknown as ExtensionAPI;
		// In the order Trailcam binds them.
		protectedFiles(pi, dir.path());
		notesGuard(pi, dir.path(), dir.join("home"));
		const ctx = {
			cwd,
			skills: [],
			agent: { kind, id: kind === "main" ? "Main" : "Builder" },
			model: models[0],
			modelRegistry: { getAvailable: () => models, resolver: () => "fixture" },
			redactJobLabel: (text: string) => text.replaceAll(known, "[hidden]"),
			sessionManager: {
				getSessionId: () => "s",
				getSessionFile: () => undefined,
				getArtifactsDir: () => dir.join("session"),
			},
		};
		const call = (toolName: string, input: object, targets?: string[], intent?: string, toolCallId = "t") =>
			withActiveSettings(
				Settings.isolated({ "contextFiles.extra": ["TEAM.md"], "models.offline": offline, modelRoles }),
				async () => {
					const event = {
						type: "tool_call",
						toolName,
						toolCallId,
						input,
						getApprovalTargets: () => targets,
						intent,
					};
					for (const handler of handlers) {
						const answer = await handler(event, ctx);
						if (answer) return answer;
					}
					return undefined;
				},
			);
		return {
			call,
			write: (file: string, content = fact) => call("write", { path: file, content }),
			bash: (command: string) => call("bash", { command }),
		};
	}

	test("the popup says why, and a call without a proper reason goes back once", async () => {
		const { call } = open();
		const note = (name: string, intent?: string) =>
			call("write", { path: dir.join(name), content: fact }, undefined, intent);
		// One line, so that a reason cannot pass for another line of the popup.
		await note("why.md", "I need a small fake note\nto test a pull request. I delete it after the test");
		expect(title().split("\n").slice(1, 3)).toEqual([
			"Why: I need a small fake note to test a pull request. I delete it after the test.",
			expect.stringContaining("File: "),
		]);
		asked.mockClear();
		expect((await note("short.md", "Writing the note"))?.reason).toContain("Send the same call again");
		expect(asked).not.toHaveBeenCalled();
		await note("short.md", "Writing the note");
		expect(title()).toContain("\nWhy: Writing the note.\nFile: ");
		// A call that cannot carry a reason asks at once.
		await note("eval.md");
		expect(title()).toContain("\nWhy: the agent gave no reason\nFile: ");
		expect(asked).toHaveBeenCalledTimes(2);
	});

	test("a new or old note outside the places is stopped without a yes, and the reason names the places", async () => {
		await Bun.write(dir.join("old/list.txt"), "one\n");
		const { write, call, bash } = open();
		const old = dir.join("old/list.txt");
		for (const answer of [
			await write("~/plan.md"),
			await write("notes.md"),
			await write(old),
			await call("edit", { input: "x" }, [old]),
			await call("ast_edit", { ops: [], paths: [old] }),
			await bash("echo x > ~/plan.md"),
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

	test("a note in a temporary folder is free, but not through a link or on its way out", async () => {
		const { write, bash } = open();
		const portrait = path.join(store, "portrait.md");
		await Bun.write(portrait, "old\n");
		for (const folder of [dir.join("temporary"), dir.join("home/tmp")]) {
			await fs.mkdir(folder, { recursive: true });
			const note = path.join(folder, "new/plan.md");
			expect(await write(note)).toBeUndefined();
			expect(await bash(`echo x > ${note}`)).toBeUndefined();
			expect(asked).not.toHaveBeenCalled();
			await Bun.write(note, fact);
			await fs.symlink(portrait, path.join(folder, "link.md"));
			await fs.symlink(path.join(store, "new.md"), path.join(folder, "dangling.md"));
			await fs.link(portrait, path.join(folder, "hard.md"));
			for (const name of ["link.md", "dangling.md", "hard.md"])
				expect(await write(path.join(folder, name)), name).toMatchObject({ block: true });
			expect(await bash(`mv ${note} notes.md`)).toMatchObject({ block: true });
			asked.mockClear();
		}
	});

	test("shell commands with links or `..` ask as before in a temporary folder", async () => {
		const { bash, call } = open();
		const temporary = dir.join("temporary");
		for (const command of [
			`ln -s ${dir.join("work")} ${temporary}/l && echo x > ${temporary}/l/plan.md`,
			`cp -s ${dir.join("work")}/a.log ${temporary}/b.log; echo x > ${temporary}/plan.md`,
			`echo x > ${temporary}/a/../plan.md`,
			`D=${temporary}/a/..; echo x > $D/plan.md`,
		])
			expect(await bash(command), command).toMatchObject({ block: true });
		const inside = { command: "echo x > plan.md", cwd: `${temporary}/a/..` };
		expect(await call("bash", inside)).toMatchObject({ block: true });
		asked.mockClear();
		// The text of a note is not a path.
		expect(await bash(`cat > ${temporary}/plan.md <<'EOF'\nSee ../a and ln -s\nEOF`)).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	test("a worktree that the same command makes counts as a repository", async () => {
		const { bash } = open();
		const tree = dir.join("temporary/wt");
		for (const add of [`git worktree add ${tree}`, `git -C repo worktree add -f -b new ${tree} main`]) {
			expect(await bash(`${add} && echo x > ${tree}/AGENTS.md`), add).toMatchObject({ block: true });
			expect(await bash(`${add} && echo x > ${tree}/README.md`), add).toBeUndefined();
		}
		expect(await bash("git worktree add -b new fresh && echo x > fresh/README.md")).toBeUndefined();
	});

	test("an instruction file in a temporary folder is free, except in a checkout with a remote", async () => {
		const { write, bash } = open();
		const repo = dir.join("temporary/repo");
		const tree = dir.join("home/tmp/tree");
		await $`git init -q ${repo} && git -C ${repo} -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m one && git -C ${repo} worktree add -q ${tree}`.quiet();
		const files = [repo, tree].map(root => path.join(root, "AGENTS.md"));
		for (const file of [dir.join("temporary/AGENTS.md"), ...files]) expect(await write(file), file).toBeUndefined();
		await $`git -C ${repo} remote add origin https://example.com/a.git`.quiet();
		for (const file of files) expect(await write(file), file).toMatchObject({ block: true });
		expect(await bash(`sed -i s/a/b/ ${dir.join("temporary")}/*/AGENTS.md`)).toMatchObject({ block: true });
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
				".omp/SYSTEM.md",
				".agents/SYSTEM.md",
				".omp/RULES.md",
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
		expect(model.mock.calls.every(([to]) => to.id === chat.id)).toBeTrue();
		expect(asked).not.toHaveBeenCalled();
		// The rest of the store is not a place for notes.
		expect(await write(path.join(store, "portrait.md"))).toMatchObject({ block: true });
	});

	test("the scrapbook takes a fact without a question and never a rule", async () => {
		const { call } = open();
		allow();
		expect(await call("essence_note", { text: fact, scrapbook: true })).toBeUndefined();
		reply = "yes";
		expect(await call("essence_note", { text: rule, scrapbook: true })).toMatchObject({ block: true });
		expect(asked).not.toHaveBeenCalled();
	});

	test("a rule about the agent's behavior needs a yes, whichever way it is saved", async () => {
		reply = "yes";
		await Bun.write(dir.join("work/a.log"), rule);
		const { write, bash, call } = open();
		const card = path.join(store, "cards/home.md");
		await Bun.write(path.join(store, "brushes/mail.md"), "# Brush: Mail\n\nTodo\n");
		const saves = [
			() => write(card, rule),
			() => call("edit", { path: card, old_string: "a", new_string: rule }, [card]),
			() => bash(`cat >> ${card} <<'EOF'\n${rule}\nEOF`),
			() => bash(`cp a.log ${card}`),
			() => call("essence_note", { text: rule }),
			() =>
				call("essence_save", { id: "landscape:home", text: rule, reason: "x", card: { title: "Tone", words: [] } }),
			() => call("essence_save", { id: "stroke:reply", create: `# Stroke: Reply\n\n${rule}\n`, reason: "x" }),
			() => call("essence_save", { id: "brush:mail", replace: { old: "Todo", new: rule }, reason: "x" }),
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

	test("deleting a word from a rule shows the model the whole line and needs a yes", async () => {
		reply = "yes";
		const line = "- Do not merge before I said yes.";
		await Bun.write(path.join(store, "strokes/merge.md"), `# Stroke: Merge\n\n${line}\n- ${fact}\n`);
		const save = () =>
			open().call("essence_save", { id: "stroke:merge", replace: { old: "not ", new: "" }, reason: "x" });
		expect(await save()).toMatchObject({ block: true });
		for (const seen of [seenByModel(), title()]) {
			expect(seen).toContain(line);
			expect(seen).toContain("- Do merge before I said yes.");
			expect(seen).not.toContain(fact);
		}
		allow();
		expect(await save()).toBeUndefined();
	});

	test("of two changes in one reply, only those of the lines that were checked are saved", async () => {
		const file = path.join(store, "strokes/merge.md");
		const page = `# Stroke: Merge\n\n- The box is not blue.\n- Do not merge before I said yes.\n`;
		await Bun.write(file, page);
		// A companion that only reads and replaces.
		const client = new EssenceClient(async ({ id: request, op, args }) => {
			const text = await Bun.file(file).text();
			const { old, new: added } = (args.replace ?? {}) as { old: string; new: string };
			if (op === "memory.save")
				await Bun.write(
					file,
					text.replace(old, () => added),
				);
			const read = { text, baseHash: "a".repeat(64), nextCursor: null };
			return { v: 1, id: request, ok: true, result: { id: args.id, transactionId: "t1", ...read } };
		});
		const tool = essenceTools(() => ({
			store: new Content(client, store, dir.join("lock"), () => {}),
			engine: {
				packageVersion: "0.0.0",
				protocol: { major: 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: { memorySave: 1 },
			},
			writable: true,
			automatic: true,
			profileId: "p",
			sessionId: "s",
			model: { provider: "p", id: "m" },
			nameEdit: () => Promise.reject(new Error("unused")),
			scrapbookNote: () => Promise.reject(new Error("unused")),
		})).find(({ name }) => name === "essence_save")!;
		const { call } = open();
		/** Every call of a reply is checked before the first one saves. */
		const answer = async (...changes: [old: string, added: string][]) => {
			const inputs = changes.map(([old, added]) => ({
				id: "stroke:merge",
				reason: "x",
				replace: { old, new: added },
			}));
			const checks: Answer[] = [];
			for (const [at, input] of inputs.entries())
				checks.push(await call("essence_save", input, undefined, undefined, `c${at}`));
			const saved: boolean[] = [];
			for (const [at, input] of inputs.entries()) {
				const done = checks[at]?.block
					? false
					: await tool.execute(`c${at}`, input as never, undefined, undefined, {} as never).then(
							() => true,
							error => {
								expect(String(error)).toContain("Read the page");
								return false;
							},
						);
				saved.push(done);
			}
			return saved;
		};
		expect(await answer(["is not blue", "is blue"], ["not ", ""])).toEqual([true, false]);
		expect(await Bun.file(file).text()).toBe(page.replace("is not blue", "is blue"));
		// Both are on the page once when they are checked, on the same line.
		expect(await answer(["box", "crate"], ["blue", "red"])).toEqual([true, false]);
		expect(await answer(["blue", "red"])).toEqual([true]);
		expect(await Bun.file(file).text()).toBe(page.replace("box is not blue", "crate is red"));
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

	test("a rule sent back for a reason still asks when the model would now say no", async () => {
		const { call } = open();
		const save = () =>
			call("write", { path: path.join(store, "cards/tone.md"), content: rule }, undefined, "Saving the rule");
		reply = "yes";
		expect((await save())?.reason).toContain("Send the same call again");
		expect(asked).not.toHaveBeenCalled();
		reply = "no";
		expect(await save()).toMatchObject({ block: true });
		expect(title()).toContain("save a rule about its own behavior");
	});

	test("a local Ollama chat's text is not read in Ollama's cloud, and offline a cloud chat's by nobody", async () => {
		const ollama = (id: string) =>
			buildModel({
				...small,
				api: "openai-completions",
				provider: "ollama",
				id,
				baseUrl: "http://127.0.0.1:1/v1",
			} as never);
		const [local, cloud] = [ollama("qwen3:32b"), ollama("gemini-3.5-flash:cloud")];
		const page = path.join(store, "cards", "shed.md");
		await open(undefined, [local, cloud]).write(page);
		expect(model.mock.calls.map(([to]) => to.id)).toEqual(["qwen3:32b"]);
		await open(undefined, [cloud], true).write(page);
		expect(model).toHaveBeenCalledTimes(1);
	});

	test("uses the notes role and never substitutes another model for a missing pin", async () => {
		for (const id of [small.id, "gone"]) {
			await open(undefined, [chat, small], false, {
				"notes-guard": `anthropic/${id}`,
				default: `anthropic/${chat.id}`,
			}).call("essence_note", { text: fact });
		}
		expect(model.mock.calls.map(([to]) => to.id)).toEqual([small.id]);
	});

	test("secrets are masked before the model reads the text", async () => {
		await open().call("essence_note", { text: `${fact} ${secret} ${known}` });
		expect(seenByModel()).toContain(fact);
		expect(seenByModel()).not.toContain(secret);
		expect(seenByModel()).not.toContain(known);
	});

	const gitInit = (folder: string) => $`git init -q ${folder}`.quiet();
	const blocked = { block: true };

	test("the store is guarded in every working folder, also inside a repository", async () => {
		const profile = path.dirname(store);
		await fs.mkdir(dir.join("home/sub"));
		await gitInit(dir.join("home"));
		await gitInit(store);
		reply = "yes";
		for (const cwd of [dir.join("home"), dir.join("home/sub"), profile, store, path.join(store, "cards")]) {
			const { write, bash } = open(cwd);
			for (const page of ["always.md", "portrait.md", "stories.md", "archive/new.md", "new.md", "new.json"]) {
				expect(await write(path.join(store, page)), `${cwd} ${page}`).toMatchObject(blocked);
				expect(await bash(`echo x >> ${store}/${page}`), `${cwd} ${page}`).toMatchObject(blocked);
			}
			expect(model).not.toHaveBeenCalled();
			expect(await write(path.join(store, "cards/new.md"), rule), cwd).toMatchObject(blocked);
			expect(model).toHaveBeenCalledTimes(1);
			model.mockClear();
		}
	});

	test("a store in another folder is guarded when its settings file cannot be used", async () => {
		const other = dir.join("home/other-store");
		await fs.mkdir(other, { mode: 0o700 });
		await gitInit(dir.join("home"));
		const profile = new EssenceProfile(dir.join("home"), undefined, dir.join("work"));
		await profile.save(profile.readForManagement(), {
			mode: "fresh",
			scope: "personal",
			learning: false,
			path: await fs.realpath(other),
		});
		await fs.chmod(profile.file, 0o644);
		expect(() => profile.readForManagement()).toThrow();
		const { write } = open();
		expect(await write(path.join(other, "always.md"))).toMatchObject(blocked);
		await Bun.write(profile.file, "not json");
		expect(await write(path.join(store, "always.md"))).toMatchObject(blocked);
	});

	test("the always page and the portrait ask for each change", async () => {
		const { write, bash } = open();
		allow();
		for (const page of ["always.md", "portrait.md"]) {
			await Bun.write(path.join(store, page), "old\n");
			asked.mockClear();
			expect(await write(path.join(store, page))).toBeUndefined();
			expect(asked.mock.lastCall![1]).toEqual(["No", "Allow this one change"]);
			expect(await write(path.join(store, page))).toBeUndefined();
			expect(await bash(`rm ${store}/${page}`)).toBeUndefined();
			expect(asked).toHaveBeenCalledTimes(3);
		}
		// Another page of the store keeps its yes.
		asked.mockClear();
		await write(path.join(store, "stories.md"));
		await write(path.join(store, "stories.md"));
		expect(asked).toHaveBeenCalledTimes(1);
	});

	test("taking away a page of the store asks, a page in the folders for notes does not", async () => {
		await gitInit(store);
		for (const page of ["always.md", "portrait.md", "stories.md", "cards/home.md"])
			await Bun.write(path.join(store, page), "old\n");
		const { bash, call } = open();
		for (const command of [
			`rm ${store}/portrait.md`,
			`rm -rf ${store}`,
			`mv ${store}/always.md ${store}/always.bak`,
			`mv ${store}/stories.md /tmp`,
			`cd ${store} && git checkout .`,
			`git -C ${store} checkout -- portrait.md`,
			`git -C ${store} restore always.md`,
		])
			expect(await bash(command), command).toMatchObject(blocked);
		const patch = (file: string) => `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch`;
		const page = path.join(store, "portrait.md");
		expect(await call("edit", { input: patch(page) }, [page])).toMatchObject(blocked);
		expect(await bash(`rm ${store}/cards/home.md`)).toBeUndefined();
	});

	test("a skill asks for each change, in every place skills load from", async () => {
		const repo = dir.join("repo");
		const other = dir.join("other");
		await gitInit(repo);
		await gitInit(other);
		await fs.mkdir(path.join(repo, "sub"));
		const page = "---\nname: tidy\ndescription: Tidy up\n---\nTidy.\n";
		const folders = [
			path.join(repo, ".claude/skills/tidy"),
			path.join(repo, ".agents/skills/tidy"),
			path.join(repo, ".omp/skills/tidy"),
			path.join(other, ".claude/skills/tidy"),
			dir.join("skills/tidy"),
			dir.join("managed-skills/tidy"),
		];
		const { write, bash, call } = open(path.join(repo, "sub"));
		for (const folder of folders) {
			const main = path.join(folder, "SKILL.md");
			expect(await write(main), `new ${main}`).toMatchObject(blocked);
			await Bun.write(main, page);
			await Bun.write(path.join(folder, "references/more.md"), "More\n");
			allow();
			asked.mockClear();
			expect(await write(main)).toBeUndefined();
			expect(asked.mock.lastCall![1]).toEqual(["No", "Allow this one change"]);
			expect(await write(main)).toBeUndefined();
			expect(asked).toHaveBeenCalledTimes(2);
			asked.mockResolvedValue(undefined);
			asked.mockImplementation(async () => undefined);
			for (const answer of [
				await write(path.join(folder, "references/more.md")),
				await bash(`rm ${main}`),
				await bash(`rm -r ${folder}`),
				await bash(`mv ${folder} /tmp/away`),
				await bash(`mv ${main} ${folder}/old.txt`),
				await bash(`rm ${folder}/references/more.md`),
				await call("edit", { input: `*** Begin Patch\n*** Delete File: ${main}\n*** End Patch` }, [main]),
			])
				expect(answer, folder).toMatchObject(blocked);
		}
		expect(await call("manage_skill", { action: "delete", name: "tidy" })).toMatchObject(blocked);
		// A whole skill folder brought in, and files that are not a skill's.
		expect(await bash(`cp -r ${folders[0]} ${repo}/.claude/skills/copy`)).toMatchObject(blocked);
		asked.mockClear();
		for (const file of ["docs/SKILL.md", "docs/skill.md", ".claude/skills/README.md"])
			expect(await write(path.join(repo, file)), file).toBeUndefined();
		expect(await bash(`cd ${repo} && git checkout .`)).toBeUndefined();
		expect(await bash(`echo x > ${folders[0]}/run.sh`)).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	test("a skill asks for every change that reaches its files", async () => {
		const repo = dir.join("repo");
		await gitInit(repo);
		const skill = path.join(repo, ".claude/skills/tidy");
		await Bun.write(path.join(skill, "SKILL.md"), "---\nname: tidy\ndescription: Tidy up\n---\n\n# First\n");
		await Bun.write(path.join(skill, "run.sh"), "echo first\n");
		await Bun.write(path.join(repo, "refs/more.md"), "More\n");
		await Bun.write(path.join(repo, "tools/run.sh"), "echo\n");
		await Bun.write(path.join(repo, "tidy/SKILL.md"), "Tidy\n");
		await Bun.write(path.join(repo, "src/a.md"), "# First\n");
		await Bun.write(path.join(repo, "src/a.js"), "first(1)\n");
		const { bash, call } = open(repo);
		const rewrite = (pat: string, folder: string) => call("ast_edit", { ops: [{ pat, out: "x" }], paths: [folder] });
		for (const command of [
			"sed -i s/First/Second/ .claude/skills/tidy/*",
			"sed -i s/First/Second/ .claude/skills/tidy/SKILL.*",
			"sed -i s/First/Second/ .claude/skills/*/SKILL.md",
			"cp -r refs .claude/skills/tidy/",
			"cp -r refs/. .claude/skills/tidy",
			"cp refs/* .claude/skills/tidy/",
			"mv refs .claude/skills/tidy/",
			"rsync -a refs/ .claude/skills/tidy/refs/",
			"cp -r tidy .claude/skills/",
			"rm .claude/skills/tidy/*",
			"rm -r .claude",
		])
			expect(await bash(command), command).toMatchObject(blocked);
		for (const folder of [".claude/skills/tidy", ".claude/skills/tidy/*.md", "."])
			expect(await rewrite("# First", folder), folder).toMatchObject(blocked);
		asked.mockClear();
		for (const command of [
			"git checkout .",
			"sed -i s/First/Second/ *",
			"sed -i s/First/Second/ src/*",
			"sed -i s/first/second/ .claude/skills/tidy/*.sh",
			"cp -r tools .claude/skills/tidy/",
			"cp -r refs docs",
			"rm -r src",
		])
			expect(await bash(command), command).toBeUndefined();
		expect(await rewrite("# First", "src")).toBeUndefined();
		expect(await rewrite("first($A)", ".")).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	test("command output and data files are not notes, an agent's own text is", async () => {
		const { write, bash } = open();
		for (const command of [
			"pip freeze > requirements.txt",
			"bun test > test-output.txt 2>&1",
			"bun test 2>&1 | tee test-output.txt",
			"cat a.log > copy.txt",
			"echo $(date) > stamp.txt",
			'bun test > out.txt 2>&1; echo "exit $?" >> out.txt',
			"cp a.log b.txt",
		])
			expect(await bash(command), command).toBeUndefined();
		for (const file of ["requirements.txt", "requirements-dev.txt", "CMakeLists.txt", "robots.txt"])
			expect(await write(file), file).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
		expect(await write("plan.txt")).toMatchObject(blocked);
		for (const command of [
			"cat > plan.txt <<'EOF'\nBuy soil\nEOF",
			"cat <<'EOF' | tee plan.txt\nBuy soil\nEOF",
			"echo 'Buy soil' >> plan.txt",
			"printf '%s\\n' 'Buy soil' | tee -a plan.txt",
			"bun test > plan.md",
		])
			expect(await bash(command), command).toMatchObject(blocked);
	});

	test("variables that can be known are filled in, and a path that stays unreadable is not judged", async () => {
		const repo = dir.join("repo");
		await gitInit(repo);
		const outside = dir.join("work");
		process.env.NOTES_GUARD_TEST_REPO = repo;
		refreshShellConfigCache();
		try {
			const from = open();
			for (const command of [
				`R=${repo}; echo hi > $R/README.md`,
				`export R="${repo}"\necho hi > "\${R}/README.md"`,
				'cd "$NOTES_GUARD_TEST_REPO" && echo hi > README.md',
				`R=${repo}; D=$R/docs; echo hi > $D/a.md`,
				"D=$(mktemp -d); echo hi > $D/a.md",
				"echo hi > $NOTES_GUARD_TEST_UNKNOWN/a.md",
				"for f in a b; do echo hi > $f.md; done",
			])
				expect(await from.bash(command), command).toBeUndefined();
			expect(asked).not.toHaveBeenCalled();
			const inside = open(repo);
			for (const command of [
				`D=${outside}; echo x > $D/notes.md`,
				`D=${outside}; cd $D && echo x > notes.md`,
				"echo x > $HOME/notes.md",
				`(D=${repo}); D=${outside}; echo x > $D/notes.md`,
				`S=${store}; echo x >> $S/always.md`,
			])
				expect(await inside.bash(command), command).toMatchObject(blocked);
		} finally {
			delete process.env.NOTES_GUARD_TEST_REPO;
			refreshShellConfigCache();
		}
	});

	test("a repository that the same command makes is free, the folder around it is not", async () => {
		const { bash } = open();
		for (const command of [
			"git clone https://example.com/a/fresh.git && cd fresh && echo hi > README.md",
			"git clone --depth 1 -b main git@example.com:a/fresh.git && echo hi > fresh/README.md",
			"git clone https://example.com/a/b here && echo hi > here/docs/a.md",
			"git init -q fresh && cd fresh && echo hi > README.md",
			"mkdir fresh && cd fresh && git init && echo hi > README.md",
		])
			expect(await bash(command), command).toBeUndefined();
		for (const command of [
			"git clone https://example.com/a/fresh.git && echo hi > notes.md",
			"echo hi > fresh/README.md && git init fresh",
			"git init fresh && echo x > fresh/AGENTS.md",
			`git init ${store}; echo x > ${store}/always.md`,
		])
			expect(await bash(command), command).toMatchObject(blocked);
	});

	test("a note can be renamed, moved and deleted", async () => {
		await Bun.write(dir.join("work/n.md"), "one\n");
		await fs.mkdir(dir.join("work/old"));
		const { bash, call } = open();
		for (const command of ["mv n.md archive.md", "mv n.md old/", "mv n.md old/n2.md"])
			expect(await bash(command), command).toBeUndefined();
		const note = dir.join("work/n.md");
		const to = dir.join("work/m.md");
		const patch = (body: string) => ({ input: `*** Begin Patch\n${body}\n*** End Patch` });
		expect(await call("edit", patch(`*** Delete File: ${note}`), [note])).toBeUndefined();
		expect(await call("edit", { input: `[${note}#A1B2]\nREM\n` }, [note])).toBeUndefined();
		expect(await call("edit", { path: note, edits: [{ op: "delete" }] }, [note])).toBeUndefined();
		expect(await call("edit", { input: `[${note}#A1B2]\nMV ${to}\n` }, [note, to])).toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
		const replaced = patch(`*** Delete File: ${note}\n*** Add File: ${note}\n+two`);
		expect(await call("edit", replaced, [note, note])).toMatchObject(blocked);
		expect(await call("edit", { input: `[${note}#A1B2]\nPUT >1:\n+two\nMV ${to}\n` }, [note, to])).toMatchObject(
			blocked,
		);
	});

	test("names such as rules.md are instructions only where they load from", async () => {
		const repo = dir.join("repo");
		await gitInit(repo);
		const { write } = open(repo);
		for (const file of ["docs/rules.md", "src/prompts/system.md", "docs/toolconv/gemini.md", "system.md"])
			expect(await write(file), file).toBeUndefined();
		for (const file of [".omp/rules.md", ".agent/SYSTEM.md", ".omp/APPEND_SYSTEM.md", dir.join("RULES.md")])
			expect(await write(file), file).toMatchObject(blocked);
	});

	test("the model reads only what is added, with its line breaks", async () => {
		const card = path.join(store, "cards/home.md");
		await Bun.write(card, `# Home\n${rule}\n`);
		const { write, call, bash } = open();
		const asks = () => String(model.mock.lastCall![1].messages[0]!.content);
		const saves = [
			() => write(card, `# Home\n${rule}\n${fact}\nThe shed is green.\n`),
			() =>
				call("edit", { path: card, old_string: rule, new_string: `${rule}\n${fact}\nThe shed is green.` }, [card]),
			() =>
				call(
					"edit",
					{ input: `@@:open ${card}\n@@:find\n${rule}\n@@:rep\n${rule}\n${fact}\nThe shed is green.\n` },
					[card],
				),
			() => call("edit", { input: `[${card}#${tagOf(card)}]\nPUT >2:\n+${fact}\n+The shed is green.\n` }, [card]),
			() => bash(`cat >> ${card} <<'EOF'\n${fact}\nThe shed is green.\nEOF`),
		];
		for (const [index, save] of saves.entries()) {
			expect(await save()).toBeUndefined();
			expect(model).toHaveBeenCalledTimes(index + 1);
			expect(asks()).toContain(`${fact}\nThe shed is green.`);
			expect(asks()).not.toContain(rule);
		}
		// What sed looks for is old text; the same shape in prose is not.
		expect(await bash(`sed -i 's/^${rule}/${fact}/' ${card}`)).toBeUndefined();
		expect(asks()).toContain(fact);
		expect(asks()).not.toContain(rule);
		expect(await bash(`echo "Dan's, never say done early, ok" >> ${card}`)).toBeUndefined();
		expect(asks()).toContain("never say done early");
		model.mockClear();
		// Taking away an empty line leaves nothing to judge.
		await Bun.write(card, `# Home\n\n${rule}\n`);
		expect(await write(card, `# Home\n${rule}\n`)).toBeUndefined();
		expect(model).not.toHaveBeenCalled();
	});

	test("a rule on a page is not reworded or removed directly without a yes, and a line below it does not ask", async () => {
		const card = path.join(store, "cards/merge.md");
		const line = "- Do not merge before I said yes.";
		await Bun.write(card, `# Merge\n\n${line}\n- ${fact}\n`);
		model.mockImplementation(async (_model, { messages }) => {
			const text = JSON.stringify(messages).includes("merge before I said yes") ? "yes" : "no";
			return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as ai.AssistantMessage;
		});
		const { write, call, bash } = open();
		const sloppy = (old: string, added: string) =>
			call("edit", { input: `@@:open ${card}\n@@:find\n${old}\n@@:rep\n${added}` }, [card]);
		const reworded = line.replace("not ", "");
		const changes: [save: () => Promise<Answer>, after: string][] = [
			[() => call("edit", { path: card, old_string: "not ", new_string: "" }, [card]), reworded],
			[() => sloppy(line, `${reworded}\n`), reworded],
			[() => sloppy(line, ""), ""],
			[() => write(card, `# Merge\n\n- ${fact}\n`), ""],
			[() => bash(`sed -i 's/not //' ${card}`), reworded],
		];
		for (const [save, after] of changes) {
			expect(await save()).toMatchObject({ block: true });
			for (const seen of [seenByModel(), title()]) {
				expect(seen).toContain(line);
				expect(seen).toContain(after);
			}
			expect(seenByModel()).not.toContain(fact);
		}
		asked.mockClear();
		expect(
			await call("edit", { path: card, old_string: line, new_string: `${line}\n- New.` }, [card]),
		).toBeUndefined();
		// Two additions around the rule.
		expect(await write(card, `# Merge\n\n- First.\n${line}\n- ${fact}\n- Last.\n`)).toBeUndefined();
		expect(seenByModel()).toContain("- First.");
		expect(asked).not.toHaveBeenCalled();
		allow();
		expect(await changes[0]![0]()).toBeUndefined();
	});

	test("the model reads the whole of a command that also replaces words on a page", async () => {
		const card = path.join(store, "cards/home.md");
		await Bun.write(card, `# Home\n\n- ${fact}\n`);
		const { bash } = open();
		const replace = `sed -i 's/blue/red/' ${card}`;
		for (const command of [`${replace} && echo "${rule}"`, `echo "${rule}"; ${replace}`]) {
			await bash(command);
			expect(seenByModel()).toContain(rule);
		}
		await bash(replace);
		expect(seenByModel()).toContain(`<before>\\n- ${fact}`);
	});

	test("of an edit with fields of two formats the model reads all of them", async () => {
		const card = path.join(store, "cards/home.md");
		await Bun.write(card, `# Home\n\n- ${fact}\n`);
		const input = (added: string) => `@@:open ${card}\n@@:find\n- ${fact}\n@@:rep\n- ${added}\n`;
		for (const [new_string, added] of [
			["red", rule],
			[rule, "The shed is green."],
		] as const) {
			await open().call("edit", { path: card, old_string: "blue", new_string, input: input(added) }, [card]);
			expect(seenByModel()).toContain(rule);
			expect(seenByModel()).not.toContain("<before>");
		}
	});

	test("an edit made for an older read of an Essence page goes back to read it again", async () => {
		const card = path.join(store, "cards/home.md");
		const other = path.join(store, "sketchbook/data.json");
		for (const file of [card, other]) await Bun.write(file, `# Home\n\n- ${fact}\n`);
		const { call } = open();
		const cut = (file: string, tag: string | null) => call("edit", { input: `[${file}#${tag}]\nCUT 3\n` }, [file]);
		const old = tagOf(card);
		await Bun.write(card, `# Home\n\n- ${rule}\n`);
		expect((await cut(card, old))?.reason).toContain("with the `read` tool");
		expect(model).not.toHaveBeenCalled();
		expect(await cut(other, "A1B2")).toBeUndefined();
		expect(await cut(card, tagOf(card))).toBeUndefined();
		expect(seenByModel()).toContain(rule);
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
