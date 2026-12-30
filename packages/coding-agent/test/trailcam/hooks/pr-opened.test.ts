import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import * as subagent from "@thesiclab/trailcam-coding-agent/task/structured-subagent";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { hooksFilePath, readUserHooks } from "../../../src/trailcam/hooks/file";
import { registerHooksMenu } from "../../../src/trailcam/hooks/menu";
import { prOpened, startPrHelpers } from "../../../src/trailcam/hooks/pr-opened";

const url = "https://github.com/acme/app/pull/7";
const on = "trailcam:\n  pr-opened:\n    switch: on\n    model: local/small\n";
const models = [
	{ provider: "local", id: "big" },
	{ provider: "local", id: "small" },
	{ provider: "local", id: "big,custom" },
];

let dir: TempDir;
let work: string;
let run: Mock<typeof subagent.runStructuredSubagent>;
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-pr-opened-");
	work = await fs.realpath(dir.path()).then(root => `${root}/work`);
	await write(on);
	await $`git init -q -b topic ${work}`;
	await $`git -c user.name=Test -c user.email=test@example.com commit -q --allow-empty -m start`.cwd(work);
	await Bun.write(dir.join("bin/gh"), "#!/bin/sh\necho topic\n");
	await fs.chmod(dir.join("bin/gh"), 0o755);
	run = spyOn(subagent, "runStructuredSubagent").mockResolvedValue({
		result: { exitCode: 0, output: "ready", stderr: "", id: "x", agent: "pr-helper", durationMs: 1 },
		mergeSummary: "",
	} as unknown as subagent.StructuredSubagentResult);
	spyOn(subagent, "reserveStructuredSubagentId").mockImplementation(async (_session, identity) => identity!.label!);
});
afterEach(async () => {
	run.mockRestore();
	(subagent.reserveStructuredSubagentId as Mock<typeof subagent.reserveStructuredSubagentId>).mockRestore();
	await dir.remove();
});
const write = (text: string) => Bun.write(hooksFilePath(dir.path()), text);

/** A main session whose agents all report to it. */
function open(modelRoles: Record<string, string> = {}, lock = "") {
	const bus = new EventBus();
	const notices: string[] = [];
	const jobs: Promise<unknown>[] = [];
	const waiting: (() => void)[] = [];
	const session = {
		cwd: dir.path(),
		settings: Settings.isolated({ modelRoles, "subagents.model": lock }),
		modelRegistry: { awaitBackgroundRefresh: async () => {}, getAvailable: () => models },
		asyncJobManager: {
			register: (_type: string, _label: string, body: (job: object) => Promise<unknown>) => {
				jobs.push(body({ reportProgress: async () => {} }));
			},
		},
	} as unknown as ToolSession;
	const env = { ...process.env, PATH: `${dir.join("bin")}:${process.env.PATH}` };
	startPrHelpers(session, dir.path(), bus, env, text => {
		notices.push(text);
		waiting.shift()?.();
	});
	let handler: (event: object, ctx: object) => Promise<void>;
	prOpened({ on: (_name: string, added: typeof handler) => (handler = added) } as never, dir.path(), bus);
	const seen: unknown[] = [];
	bus.on("trailcam:pull-request-opened", data => void seen.push(data));
	const result = async (toolName: string, input: object, text: string, isError = false, agent = "main") => {
		const before = seen.length;
		const noticed = Promise.withResolvers<void>();
		waiting.push(noticed.resolve);
		await handler(
			{ toolName, input, isError, content: [{ type: "text", text }] },
			{ cwd: work, agent: { name: agent } },
		);
		waiting.length = 0;
		return seen.slice(before)[0] as { url: string; folder?: string } | undefined;
	};
	return {
		notices,
		jobs,
		result,
		bash: (command: string, text = url, isError = false, agent?: string) =>
			result("bash", { command }, text, isError, agent),
		/** Wait for the notice about a reported pull request. */
		async noticed(count: number) {
			while (notices.length < count) await Bun.sleep(5);
			await Promise.all(jobs);
		},
	};
}

test.each([
	["gh pr create -R acme/app --title x --body y", ""],
	["git push -u origin HEAD && gh pr new --fill", ""],
	["cd sub && gh pr create --fill", "/sub"],
	["GH_TOKEN=x gh pr create --draft --fill 2>&1 | tail -1", ""],
])("reports the pull request and its folder: %s", async (command, folder) => {
	expect(await open().bash(command, `Creating pull request\n${url}\n`)).toEqual({ url, folder: work + folder });
});

test("reports a tool server's pull request, not one its body quotes", async () => {
	const input = { owner: "acme", repo: "app", title: "x" };
	const text = `{"body":"follows https://github.com/acme/other/pull/1","html_url":"${url}"}`;
	expect((await open().result("mcp__github_create_pull_request", input, text))?.url).toBe(url);
});

test("stays silent without a new pull request", async () => {
	const { bash, result } = open();
	for (const command of [
		"git status",
		"gh pr view 7 --json url",
		'echo "next: gh pr create"',
		"gh pr create --fill --dry-run",
		"gh pr create --help",
	])
		expect(await bash(command), command).toBeUndefined();
	expect(await bash("gh pr create --fill", "aborted")).toBeUndefined();
	expect(await bash("gh pr create --fill || true", `a pull request already exists:\n${url}`)).toBeUndefined();
	expect(await bash("gh pr create --fill", url, true)).toBeUndefined();
	expect(await bash("gh pr create --fill", url, false, "pr-helper")).toBeUndefined();
	expect(await result("edit", { command: "gh pr create" }, url)).toBeUndefined();
	expect(await result("mcp__github_create_pull_request", {}, url, true)).toBeUndefined();
	await write("version: 1\n");
	expect(await bash("gh pr create --fill")).toBeUndefined();
	await write("trailcam:\n  pr-opened:\n    switch: off\n    model: local/small\n");
	expect(await bash("gh pr create --fill")).toBeUndefined();
});

test("starts one helper per pull request, on the saved model, in the folder it was opened from", async () => {
	const main = open();
	await main.bash("gh pr create --fill");
	await main.bash("gh pr create --fill");
	await main.noticed(1);
	expect(run).toHaveBeenCalledTimes(1);
	const [request] = run.mock.calls[0];
	expect(request.agent).toBe("pr-helper");
	expect(request.pinnedModel?.model.id).toBe("small");
	expect(request.session.cwd).toBe(work);
	expect(request.assignment).toContain(`Pull request: ${url}\nBranch: topic\nRemote: origin\n`);
	await main.bash("gh pr create --fill", "https://github.com/acme/app/pull/8");
	await main.noticed(2);
	expect(run).toHaveBeenCalledTimes(2);
});

test("an unpinned hook inherits the user's task choice, not an arbitrary available model", async () => {
	await write("trailcam:\n  pr-opened: on\n");
	const main = open({ task: "local/gone,local/big", default: "local/small" });
	await main.bash("gh pr create --fill");
	await main.noticed(1);
	expect(run.mock.calls[0]?.[0].pinnedModel?.model.id).toBe("big");
});

test("an unpinned hook honors the user lock before a generic role", async () => {
	await write("trailcam:\n  pr-opened: on\n");
	const main = open({ task: "local/big" }, "local/small");
	await main.bash("gh pr create --fill");
	await main.noticed(1);
	expect(run.mock.calls[0]?.[0].pinnedModel?.model.id).toBe("small");
});

test("a saved hook model containing a comma is one literal ID", async () => {
	await write(on.replace("small", "big,custom"));
	const main = open({}, "local/small");
	await main.bash("gh pr create --fill");
	await main.noticed(1);
	expect(run.mock.calls[0]?.[0].pinnedModel?.model.id).toBe("big,custom");
});

test("an unavailable hook pin does not fall through to the default", async () => {
	await write(on.replace("small", "gone"));
	const main = open({ default: "local/big" });
	await main.bash("gh pr create --fill");
	await main.noticed(1);
	expect(main.notices[0]).toContain("local/gone is not available");
	expect(run).not.toHaveBeenCalled();
});

test("says why nothing starts: no model, a model that is gone, uncommitted changes, another branch", async () => {
	const main = open();
	const reason = async () => {
		const count = main.notices.length + 1;
		await main.bash("gh pr create --fill");
		await main.noticed(count);
		return main.notices.at(-1);
	};
	await write("trailcam:\n  pr-opened: on\n");
	expect(await reason()).toContain("no model is chosen");
	await write(on.replace("small", "gone"));
	expect(await reason()).toContain("local/gone is not available");
	await write(on);
	await Bun.write(`${work}/new.txt`, "x");
	expect(await reason()).toContain("uncommitted changes");
	await fs.rm(`${work}/new.txt`);
	await $`git switch -q -c other`.cwd(work);
	expect(await reason()).toContain("not on its branch");
	expect(run).not.toHaveBeenCalled();
});

test("/hooks turns it on only with a model, and can change the model", async () => {
	await write("version: 1\n");
	let command: { handler: (args: string, ctx: object) => Promise<void> };
	registerHooksMenu(
		{ registerCommand: (_name: string, added: typeof command) => (command = added) } as unknown as ExtensionAPI,
		dir.path(),
	);
	const menu = async (...answers: (string | undefined)[]) => {
		const asked: string[][] = [];
		const select = async (_title: string, options: string[]) => {
			asked.push(options);
			const answer = answers.shift();
			return answer && options.find(option => option.includes(answer));
		};
		const ctx = { hasUI: true, agent: { kind: "main" }, modelRegistry: { getAvailable: () => models } };
		await command.handler("", { ...ctx, ui: { select, notify() {} } });
		return asked;
	};
	const saved = async () => (await readUserHooks(dir.path())).trailcam["pr-opened"];
	expect((await menu("pr-opened", "Turn on", undefined))[2]).toEqual(["local/big", "local/small", "local/big,custom"]);
	expect(await saved()).toBeUndefined();
	await menu("pr-opened", "Turn on", "small");
	expect(await saved()).toEqual({ switch: "on", model: "local/small" });
	await menu("pr-opened", "Change model", "big");
	expect(await saved()).toEqual({ switch: "on", model: "local/big" });
	await menu("pr-opened", "Turn off");
	expect(await saved()).toEqual({ switch: "off", model: "local/big" });
});
