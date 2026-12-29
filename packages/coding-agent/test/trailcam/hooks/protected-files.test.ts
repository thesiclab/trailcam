import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@thesiclab/trailcam-agent-core";
import { cfgAdvisorSyncBacklog } from "@thesiclab/trailcam-coding-agent/advisor/settings";
import { Settings, withActiveSettings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { CfgProtocolHandler, setCfgApprovalHost } from "@thesiclab/trailcam-coding-agent/internal-urls/cfg-protocol";
import { parseInternalUrl } from "@thesiclab/trailcam-coding-agent/internal-urls/parse";
import { obfuscateToolArguments } from "@thesiclab/trailcam-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@thesiclab/trailcam-coding-agent/secrets/obfuscator";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { cfgSearxngToken } from "@thesiclab/trailcam-coding-agent/web/settings";
import { TempDir } from "@thesiclab/trailcam-utils";
import * as ask from "../../../src/trailcam/hooks/ask";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { protectedFiles } from "../../../src/trailcam/hooks/protected-files";

type Answer = { block?: boolean; reason?: string } | undefined;
let dir: TempDir;
let asked: Mock<typeof ask.askUser>;
let settings: Settings;
beforeAll(() => {
	asked = spyOn(ask, "askUser");
});
afterAll(() => asked.mockRestore());
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-protected-files-");
	asked.mockReset();
	asked.mockResolvedValue(undefined);
	settings = Settings.isolated();
	await fs.mkdir(dir.join("work/sub"), { recursive: true });
	await fs.mkdir(dir.join("keep"));
	await Bun.write(dir.join("config.yml"), "theme: dark\nmodel: one\n");
	await list("config.yml", "keep", "work/*.lock", "**/.env");
});
afterEach(() => dir.remove());

const list = (...files: string[]) =>
	Bun.write(hooksFilePath(dir.path()), `trailcam:\n  protected-files:\n    files: ${JSON.stringify(files)}\n`);

async function call(
	toolName: string,
	input: object,
	targets?: string[],
	agent = { kind: "main", id: "Main" },
	toolCallId = "t",
) {
	let handler: ((event: object, ctx: object) => Promise<Answer>) | undefined;
	const pi = { on: (_name: string, added: typeof handler) => (handler = added) };
	protectedFiles(pi as unknown as ExtensionAPI, dir.path());
	const event = { type: "tool_call", toolName, toolCallId, input, getApprovalTargets: () => targets };
	const ctx = { cwd: dir.join("work"), agent, sessionManager: { getSessionId: () => "s" } };
	return withActiveSettings(settings, () => handler!(event, ctx));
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
	expect(asked.mock.lastCall![0]).toContain("Saves the setting theme.dark:");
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
		...["-Ei", "-ri", "-zi", "-nEi.bak"].map(option => `sed ${option} s/dark/light/ ../config.yml`),
		...["-0pi", "-lpi", "-wpi", "-0777pi"].map(option => `perl ${option} -e s/dark/light/ ../config.yml`),
		"dd if=a of=../config.yml",
		"git -C .. checkout -- config.yml",
		"trailcam config set theme.dark x",
		"trailcam config --json set theme.dark x",
		"trailcam config --scope global reset theme.dark",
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
		"sed -En s/i/b/ ../config.yml",
		"perl -lne print ../config.yml",
		"trailcam config get theme.dark",
		"trailcam config --json get theme.dark",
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

test("ast_edit is seen when one entry names several files", async () => {
	await Bun.write(dir.join("work/a.ts"), "a();\n");
	await Bun.write(dir.join("keep/b.ts"), "a();\n");
	const edit = (...paths: string[]) => call("ast_edit", { ops: [{ pat: "a()", out: "b()" }], paths });
	for (const entry of ["a.ts,../keep/b.ts", "a.ts;../keep/b.ts", "a.ts ../keep/b.ts"])
		expect(await edit(entry), entry).toMatchObject({ block: true });
	expect(await edit("a.ts")).toBeUndefined();
});

test("a long change is shown whole, with the part that touches the file first", async () => {
	const filler = Array.from({ length: 400 }, (_, i) => `echo step ${i}`).join("\n");
	await bash(`${filler}\nrm ../config.yml`);
	const command = asked.mock.lastCall![0];
	expect(command.length).toBeGreaterThan(4_000);
	expect(command).toContain("This part changes it:\nrm ../config.yml\nAll of it:\necho step 0\n");
	expect(command).toEndWith("echo step 399\nrm ../config.yml");

	const section = "@@:open ../config.yml\n@@:find\ndark\n@@:rep\nlight";
	const input = `@@:open a.ts\n@@:find\nx\n@@:rep\n${"y\n".repeat(2_000)}${section}`;
	await call("edit", { input }, [dir.join("work/a.ts"), dir.join("config.yml")]);
	const edit = asked.mock.lastCall![0];
	expect(edit).toContain(`This part changes it:\n${section}\nAll of it:\n`);
	expect(edit).toEndWith(section);

	// Too long to show whole: refused, not cut.
	const shown = asked.mock.calls.length;
	expect((await bash(`${"echo x\n".repeat(20_000)}rm ../config.yml`))?.reason).toContain("too long");
	expect(asked).toHaveBeenCalledTimes(shown);
});

describe("saving a setting to a protected config.yml", () => {
	const address = "cfg://advisor/syncBacklog/save";
	const yes = async (_title: string, options: string[]) => options[1];
	let questions: string[];
	let answer: "once" | "session" | "deny";
	beforeEach(() => {
		questions = [];
		answer = "deny";
		setCfgApprovalHost({
			approve: async request => (questions.push(request.value), answer),
			applied: () => {},
			persistentSettings: settings,
		});
	});
	afterEach(() => setCfgApprovalHost(null));

	const hook = (id: string, content: string, url = address) =>
		call("write", { path: url, content }, undefined, undefined, id);
	/** What the write tool does once no hook blocked the call. */
	const run = (id: string, content: string, url = address, caller: object = {}, context?: AgentToolContext) =>
		new CfgProtocolHandler().write(parseInternalUrl(url), content, {
			session: {
				settings,
				hasUI: true,
				settingsApproval: true,
				taskDepth: 0,
				getSessionId: () => "s",
				...caller,
			} as unknown as ToolSession,
			toolCall: { id, context },
		});
	const saved = () => cfgAdvisorSyncBacklog.get(settings);

	test("one save asks once, and the same save again asks again", async () => {
		asked.mockImplementation(yes);
		for (const times of [1, 2]) {
			expect(await hook("a", '"3"')).toBeUndefined();
			await run("a", '"3"');
			expect(saved()).toBe("3");
			expect(asked).toHaveBeenCalledTimes(times);
		}
		expect(questions).toEqual([]);
		// The yes was used up.
		await run("a", '"5"');
		await run("a", '"3"');
		expect(questions).toEqual(['"5"', '"3"']);
	});

	test("saving a hidden secret asks once and saves its real value; another value asks again", async () => {
		asked.mockImplementation(yes);
		const url = "cfg://searxng/token/save";
		const secrets = new SecretObfuscator([], "protected-files-test");
		secrets.registerNamedSecret("first", "made-up-value-one");
		secrets.registerNamedSecret("second", "made-up-value-two");
		const placeholder = secrets.placeholderForNamedSecret("first")!;
		const context = {
			toolSecrets: { sanitizeArguments: (args: Record<string, unknown>) => obfuscateToolArguments(secrets, args) },
		} as unknown as AgentToolContext;
		const save = (content: string) => run("a", content, url, {}, context);

		// Hooks see the placeholder; the write gets the real value.
		expect(await hook("a", placeholder, url)).toBeUndefined();
		await save("made-up-value-one");
		expect(cfgSearxngToken.get(settings)).toBe("made-up-value-one");
		expect(asked).toHaveBeenCalledTimes(1);
		expect(questions).toEqual([]);

		// The yes was used up, and it never covers another value, hidden or not.
		await save("made-up-value-one");
		expect(questions).toHaveLength(1);
		for (const other of ["made-up-value-two", "not-hidden"]) {
			await hook("a", placeholder, url);
			await save(other);
		}
		expect(questions).toEqual(["<redacted>", "<redacted>", "<redacted>"]);
		expect(cfgSearxngToken.get(settings)).toBe("made-up-value-one");
		expect(JSON.stringify(asked.mock.calls)).not.toContain("made-up-value");
	});

	test("two saves at once need two answers", async () => {
		asked.mockImplementation(async (title, options) => options[title.includes('→ "5"') ? 1 : 0]);
		const answers = await Promise.all([hook("a", '"3"'), hook("b", '"5"')]);
		expect(answers).toEqual([expect.objectContaining({ block: true }), undefined]);
		expect(asked).toHaveBeenCalledTimes(2);
		await run("b", '"5"');
		expect(saved()).toBe("5");
		await run("a", '"3"');
		expect(questions).toEqual(['"3"']);
		expect(saved()).toBe("5");
	});

	test("another value, setting, call or session than the person saw gets the settings question", async () => {
		// A yes for the whole session, given earlier in the settings question, does not answer it either.
		answer = "session";
		await run("first", '"1"');
		asked.mockImplementation(yes);
		answer = "deny";
		await hook("a", '"3"');
		await run("a", '"5"');
		await hook("a", '"3"');
		await run("a", "true", "cfg://advisor/enabled/save");
		expect(questions).toEqual(['"1"', '"5"', "true"]);
		expect(saved()).toBe("1");

		setCfgApprovalHost({
			approve: async request => (questions.push(request.value), "deny"),
			applied: () => {},
			persistentSettings: settings,
		});
		await hook("a", '"3"');
		await run("b", '"3"');
		await run("a", '"3"', address, { getSessionId: () => "other" });
		expect(questions).toEqual(['"1"', '"5"', "true", '"3"', '"3"']);
		expect(saved()).toBe("1");
	});

	test("a yes that was not used does not outlive its call", async () => {
		asked.mockImplementation(yes);
		// The write failed.
		await hook("a", '"3"');
		await expect(run("a", '"3"', address, { taskDepth: 1 })).rejects.toThrow("Subagents");
		await run("a", '"3"');
		// The write never ran, and a new call has the same ID.
		await hook("b", '"3"');
		await call("read", { path: "a.ts" }, undefined, undefined, "b");
		await run("b", '"3"');
		expect(questions).toEqual(['"3"', '"3"']);
		expect(saved()).toBe("off");
	});

	test("No saves nothing", async () => {
		asked.mockResolvedValue("No");
		expect(await hook("a", '"3"')).toMatchObject({ block: true });
		await run("a", '"3"');
		expect(questions).toEqual(['"3"']);
		expect(saved()).toBe("off");
	});

	test("a save that touches no protected file and a change for this session keep the settings question", async () => {
		expect(await hook("a", '"3"', "cfg://advisor/syncBacklog")).toBeUndefined();
		await run("a", '"3"', "cfg://advisor/syncBacklog");
		await list("keep");
		expect(await hook("b", '"3"')).toBeUndefined();
		await run("b", '"3"');
		expect(asked).not.toHaveBeenCalled();
		expect(questions).toEqual(['"3"', '"3"']);
	});

	test("the popup hides credentials, and a save too long to show is refused", async () => {
		settings = Settings.isolated({ "auth.broker.token": "old-sekrit" });
		await hook("a", "new-sekrit", "cfg://auth/broker/token/save");
		expect(asked.mock.lastCall![0]).toEndWith("Saves the setting auth.broker.token: <redacted> → <redacted>");
		asked.mockClear();
		const long = `https://${"x".repeat(100_000)}`;
		expect((await hook("b", long, "cfg://searxng/endpoint/save"))?.reason).toContain("too long");
		expect(asked).not.toHaveBeenCalled();
	});

	test("a shell command cannot save one, and is sent to the write tool", async () => {
		for (const command of [`echo 3 > ${address}`, `echo 3 | tee ${address}`, `cd sub; echo 3 >${address}:raw`]) {
			const refused = await bash(command);
			expect(refused, command).toMatchObject({ block: true });
			expect(refused?.reason).toContain("Use the write tool");
		}
		expect(asked).not.toHaveBeenCalled();
		expect(await bash("echo 3 > cfg://advisor/syncBacklog")).toBeUndefined();
		await list("keep");
		expect(await bash(`echo 3 > ${address}`)).toBeUndefined();
	});
});
