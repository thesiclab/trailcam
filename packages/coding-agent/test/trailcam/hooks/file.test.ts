import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { editUserHooks, hooksFilePath, readUserHooks } from "../../../src/trailcam/hooks/file";

let dir: TempDir;
beforeEach(() => {
	dir = TempDir.createSync("trailcam-hooks-file-");
});
afterEach(() => dir.remove());

const write = (text: string) => Bun.write(hooksFilePath(dir.path()), text);
const text = () => Bun.file(hooksFilePath(dir.path())).text();

const commented = `# My hooks
version: 1

trailcam:
  secret-guard: on # never off
  # the accounts I clean up
  repo-delete-guard:
    allow: [my-account]

hooks:
  # runs every morning
  - name: daily
    when: session-start
    run: python3 "cleanup.py" # keep the quotes
    timeout: 10

  # the second one
  - name: mine
    file: ~/hooks/mine.ts
`;

test("a missing file is empty, and the first edit creates one that reads back", async () => {
	const agentDir = path.join(dir.path(), "new", "agent");
	expect(await readUserHooks(agentDir)).toEqual({ version: 1, trailcam: {}, hooks: [] });
	await editUserHooks(agentDir, file => {
		file.trailcam["config-guard"] = "off";
	});
	expect(await Bun.file(hooksFilePath(agentDir)).text()).toBe("version: 1\ntrailcam:\n  config-guard: off\n");
	expect((await readUserHooks(agentDir)).trailcam).toEqual({ "config-guard": "off" });
});

test("an edit changes only its own lines and keeps every comment", async () => {
	await write(commented);
	await editUserHooks(dir.path(), file => {
		file.trailcam["secret-guard"] = "off";
		file.hooks[0].timeout = 20;
		file.hooks.push({ name: "third", when: "reply", run: "true" });
	});
	expect(await text()).toBe(
		`${commented.replace("secret-guard: on", "secret-guard: off").replace("timeout: 10", "timeout: 20")}  - name: third
    when: reply
    run: "true"
`,
	);
	await editUserHooks(dir.path(), file => {
		file.hooks.splice(0, 1);
	});
	const left = await text();
	expect(left).not.toContain("cleanup.py");
	expect(left).toContain("# the second one\n  - name: mine");
});

test("a first own hook is added to a file that only holds comments", async () => {
	await write("# nothing here yet\n");
	await editUserHooks(dir.path(), file => {
		file.hooks.push({ name: "one", file: "one.ts" });
	});
	expect(await text()).toContain("# nothing here yet");
	expect((await readUserHooks(dir.path())).hooks).toEqual([{ name: "one", file: "one.ts" }]);
});

test("edits at the same time all arrive, and a linked file stays a link", async () => {
	const real = path.join(dir.path(), "dotfiles.yml");
	await Bun.write(real, "version: 1\n");
	await fs.symlink(real, hooksFilePath(dir.path()));
	await Promise.all(
		["a", "b", "c"].map(name =>
			editUserHooks(dir.path(), file => {
				file.hooks.push({ name, file: `${name}.ts` });
			}),
		),
	);
	expect((await readUserHooks(dir.path())).hooks.map(hook => hook.name).sort()).toEqual(["a", "b", "c"]);
	expect((await fs.lstat(hooksFilePath(dir.path()))).isSymbolicLink()).toBe(true);
});

test.each([
	["version: 1\nhooks:\n  - name: a\n   run: x\n", 4],
	["version: 2\n", 1],
	["version: 1\ntrailcam:\n  config-guard: off\n  secret-guard: of\n", 4],
	["trailcam:\n  repo-delete-guard:\n    switch: maybe\n", 3],
	["hooks:\n  - name: a\n    when: tool\n    run: x\n", 3],
	["hooks:\n  - name: a\n    when: reply\n    run: x\n    if-it-fail: block\n", 5],
	["hooks:\n  - name: a\n    when: before-tool\n    match: '('\n    run: x\n", 4],
	["hooks:\n  - name: a\n    file: a.ts\n  - name: a\n    file: b.ts\n", 4],
	["hooks:\n  - name: a\n    file: a.ts\n  - name: b\n", 4],
	["hooks:\n  - name: a\n    file: a.ts\n  - name: b\n    run: x\n", 4],
	["hook:\n  - name: a\n", 1],
] as const)("a broken file names its line and is left alone: %j", async (source, line) => {
	await write(source);
	const where = `${hooksFilePath(dir.path())}:${line}: `;
	await expect(readUserHooks(dir.path())).rejects.toThrow(where);
	await expect(editUserHooks(dir.path(), file => void (file.trailcam.x = "on"))).rejects.toThrow(where);
	expect(await text()).toBe(source);
});

test("an edit that would break the file is refused", async () => {
	await write(commented);
	await expect(
		editUserHooks(dir.path(), file => {
			file.hooks.push({ name: "bad", run: "true" });
		}),
	).rejects.toThrow("bad needs when");
	expect(await text()).toBe(commented);
});
