import { afterAll, afterEach, beforeAll, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as ask from "../../../src/trailcam/hooks/ask";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { protectedFiles } from "../../../src/trailcam/hooks/protected-files";

type Answer = { block?: boolean; reason?: string } | undefined;
let dir: TempDir;
let asked: Mock<typeof ask.askUser>;
beforeAll(() => {
	asked = spyOn(ask, "askUser");
});
afterAll(() => asked.mockRestore());
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-protected-files-");
	asked.mockReset();
	asked.mockResolvedValue(undefined);
	await fs.mkdir(dir.join("work/sub"), { recursive: true });
	await fs.mkdir(dir.join("keep"));
	await Bun.write(dir.join("config.yml"), "theme: dark\nmodel: one\n");
	await list("config.yml", "keep", "work/*.lock", "**/.env");
});
afterEach(() => dir.remove());

const list = (...files: string[]) =>
	Bun.write(hooksFilePath(dir.path()), `trailcam:\n  protected-files:\n    files: ${JSON.stringify(files)}\n`);

async function call(toolName: string, input: object, targets?: string[], agent = { kind: "main", id: "Main" }) {
	let handler: ((event: object, ctx: object) => Promise<Answer>) | undefined;
	const pi = { on: (_name: string, added: typeof handler) => (handler = added) };
	protectedFiles(pi as unknown as ExtensionAPI, dir.path());
	const event = { type: "tool_call", toolName, toolCallId: "t", input, getApprovalTargets: () => targets };
	return handler!(event, { cwd: dir.join("work"), agent });
}
const bash = (command: string, cwd?: string) => call("bash", { command, ...(cwd && { cwd }) });
const write = (file: string) => call("write", { path: file, content: "theme: light\nmodel: one\n" });

test("nothing is protected until the user lists it", async () => {
	await fs.rm(hooksFilePath(dir.path()));
	expect(await write(dir.join("config.yml"))).toBeUndefined();
	expect(await bash("rm ../config.yml")).toBeUndefined();
	expect(asked).not.toHaveBeenCalled();
});

test("the popup names the file and the change, and yes covers that one change", async () => {
	asked.mockImplementationOnce(async (_title, options) => options[1]);
	expect(await write("../config.yml")).toBeUndefined();
	const [title, options] = asked.mock.calls[0]!;
	expect(title).toContain(`File: ${JSON.stringify(await fs.realpath(dir.join("config.yml")))}`);
	expect(title).toContain("-1|theme: dark\n+1|theme: light");
	// Enter alone picks the first.
	expect(options).toEqual(["No", "Allow this one change"]);
	expect(await write("../config.yml")).toMatchObject({ block: true });
	expect(asked).toHaveBeenCalledTimes(2);
});

test("No, a dismissed popup and a session without a person all refuse, with a reason and no way around", async () => {
	asked.mockResolvedValueOnce("No");
	for (let i = 0; i < 2; i++) {
		const answer = await write("../config.yml");
		expect(answer).toMatchObject({ block: true });
		expect(answer?.reason).toContain("config.yml");
		expect(answer?.reason).not.toMatch(/hooks\.yml|\/hooks|switch|turn/i);
	}
	// The real question, with no main screen bound.
	asked.mockRestore();
	try {
		expect(await write("../config.yml")).toMatchObject({ block: true });
	} finally {
		asked = spyOn(ask, "askUser");
	}
});

test("a file is found by a link, a relative path and ~, on either side", async () => {
	await fs.symlink(dir.join("config.yml"), dir.join("work/link.yml"));
	await fs.symlink(dir.path(), dir.join("work/folder"));
	const fromHome = `~/${path.relative(os.homedir(), dir.join("config.yml"))}`;
	for (const file of ["link.yml", "folder/config.yml", "../config.yml", "sub/../../config.yml", fromHome]) {
		expect(await write(file), file).toMatchObject({ block: true });
		expect(await bash(`echo x > ${file}`), file).toMatchObject({ block: true });
	}
	for (const entry of ["work/link.yml", fromHome]) {
		await list(entry);
		expect(await write("../config.yml"), entry).toMatchObject({ block: true });
	}
});

test("folders and patterns protect what they cover, and no more", async () => {
	for (const file of ["../keep/new/a.txt", "bun.lock", ".env", "sub/.env"])
		expect(await write(file), file).toMatchObject({ block: true });
	for (const file of ["../keeper.txt", "sub/bun.lock", "a.env", "../config.yml.bak"])
		expect(await write(file), file).toBeUndefined();
});

test("edits, archive members and saved settings are seen", async () => {
	expect(await call("edit", { input: "x" }, [dir.join("work/a.ts"), dir.join("config.yml")])).toMatchObject({
		block: true,
	});
	expect(await call("ast_edit", { ops: [], paths: ["../*.yml"] })).toMatchObject({ block: true });
	expect(await write("../keep/a.zip:inside.txt")).toMatchObject({ block: true });
	expect(await call("write", { path: "cfg://theme/dark/save", content: "x" })).toMatchObject({ block: true });
	expect(await call("write", { path: "cfg://theme/dark", content: "x" })).toBeUndefined();
	expect(await call("write", { path: "agent://Main", content: "config.yml" })).toBeUndefined();
});

test("shell commands that write a listed file ask", async () => {
	for (const command of [
		"echo x > ../config.yml",
		"echo x >> '../config.yml'",
		"cat <<'EOF' >../config.yml\nx\nEOF",
		"cd .. && echo x > config.yml",
		"(cd /tmp; ls) && echo x > ../config.yml",
		"(cd ..; echo x > config.yml)",
		"echo x | tee -a ../config.yml",
		"cp a.yml ../config.yml",
		"mkdir -p x; mv config.yml ..",
		"cp -t .. config.yml",
		"mv ../config.yml old.yml",
		"rm ../config.yml",
		"rm -rf ../keep",
		"rm -rf ..",
		"rm ../*.yml",
		"rm -rf ../../*",
		"cp -r /tmp/keep ..",
		"rsync -a new/ ..",
		"sed -i s/dark/light/ ../config.yml",
		"sed -i -e s/dark/light/ ../config.yml",
		"dd if=a of=../config.yml",
		"git -C .. checkout -- config.yml",
		"trailcam config set theme.dark x",
	])
		expect(await bash(command), command).toMatchObject({ block: true });
	expect(await bash("echo x > config.yml", "..")).toMatchObject({ block: true });
});

test("reading a listed file never asks", async () => {
	for (const command of [
		"cat ../config.yml",
		"grep theme < ../config.yml > out.txt",
		"cp ../config.yml copy.yml",
		"sed s/a/b/ ../config.yml",
		"dd if=../config.yml of=copy.yml",
		"echo 'rm ../config.yml'",
		"cd sub && echo x > ../config.yml",
		"trailcam config get theme.dark",
	])
		expect(await bash(command), command).toBeUndefined();
	for (const tool of ["read", "grep", "glob"])
		expect(await call(tool, { path: "../config.yml" }, [dir.join("config.yml")]), tool).toBeUndefined();
	await list("work");
	expect(await bash("cat a.txt 2>&1 >&-")).toBeUndefined();
	expect(asked).not.toHaveBeenCalled();
});

test("the popup says which started agent asks", async () => {
	await call("bash", { command: "rm ../config.yml" }, undefined, { kind: "sub", id: "Builder" });
	expect(asked.mock.calls[0]![0]).toContain("The started agent Builder wants to change a file you protect");
	expect(asked.mock.calls[0]![0]).toContain("rm ../config.yml");
});
