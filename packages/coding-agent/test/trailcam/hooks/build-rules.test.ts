import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { ExtensionRuntime } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { MCPManager, type MCPManagerApi } from "@thesiclab/trailcam-coding-agent/mcp/manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@thesiclab/trailcam-coding-agent/task/types";
import { EventBus } from "@thesiclab/trailcam-coding-agent/utils/event-bus";
import { github } from "@thesiclab/trailcam-coding-agent/utils/github";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { bindToolHooks, enableHooks } from "../../../src/trailcam/hooks";
import { readRecords } from "../../../src/trailcam/hooks/build-rules-record";
import { handedOver } from "../../../src/trailcam/hooks/build-rules-reply";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import type { SessionContext } from "../../../src/session/session-context";
import { transcriptText } from "../../helpers/mode-terminal";
import { assistantMessage, useInteractiveMode } from "../../helpers/tcodingagen17";

type Handler = (event: object, ctx: object) => unknown;
interface Outcome {
	block?: boolean;
	reason?: string;
	additionalContext?: string;
}

let dir: TempDir;
let repo: string;
let asked: string[];
/** What the stand-in for `gh` answers; `down` is a machine without a network. */
let gh: "up" | "down";

beforeEach(async () => {
	dir = TempDir.createSync("trailcam-build-rules-");
	repo = dir.join("app");
	asked = [];
	gh = "up";
	enableHooks(dir.join("agent"));
	await turn("on");
	await $`git init -q -b main ${repo}`;
	await $`git remote add origin https://github.com/acme/app.git`.cwd(repo);
	await commit("start");
	vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
		const endpoint = args.at(-1)!;
		asked.push(endpoint);
		if (gh === "down") return { exitCode: 1, stdout: "", stderr: "error connecting to api.github.com" };
		const found: Record<string, object> = {
			"repos/acme/app": { name: "app" },
			"repos/acme/app/issues/7": { number: 7 },
			"repos/acme/app/issues/8": { number: 8, pull_request: { url: "x" } },
		};
		return found[endpoint]
			? { exitCode: 0, stdout: JSON.stringify(found[endpoint]), stderr: "" }
			: { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
	});
});
afterEach(async () => {
	vi.restoreAllMocks();
	setSystemTime();
	enableHooks(undefined);
	await dir.remove();
});

const turn = (to: "on" | "off") =>
	Bun.write(hooksFilePath(dir.join("agent")), `trailcam:\n  notes-guard: off\n  build-rules: ${to}\n`);
const branch = (name: string) => $`git switch -q -C ${name}`.cwd(repo);
const commit = (message: string) =>
	$`git -c user.name=Test -c user.email=test@example.com commit -q --allow-empty -m ${message}`.cwd(repo);

/** Linear as Trailcam's connection shows it: a made-up id gets a normal answer without the issue. */
function linear(answer: (id: string) => object[]) {
	const tool = {
		mcpToolName: "RetrieveEntities",
		execute: async (_id: string, { entities }: { entities: { id: string }[] }) => ({
			content: [{ type: "text", text: "see structured content" }],
			details: { structuredContent: { entities: answer(entities[0].id) } },
		}),
	};
	const manager = { getTools: () => [tool], listServers: () => [{ name: "linear", status: "connected" }] };
	vi.spyOn(MCPManager, "instance").mockReturnValue(manager as unknown as MCPManagerApi);
}

/** One session: the main one, or an agent it started. */
async function open(
	agent: { id: string; name?: string } = { id: "Main" },
	session = "one",
	bus = new EventBus(),
	mode = "tui",
) {
	const handlers = new Map<string, Handler[]>();
	const runtime = new ExtensionRuntime();
	const sent: { content: string }[] = [];
	Object.assign(runtime, { sendMessage: (message: { content: string }) => sent.push(message) });
	for (const { handlers: own } of await bindToolHooks(dir.path(), bus, runtime, async () => {}))
		for (const [name, list] of own) handlers.set(name, [...(handlers.get(name) ?? []), ...(list as Handler[])]);
	const main = agent.id === "Main";
	const file = main ? dir.join(`${session}.jsonl`) : dir.join(session, `${agent.id}.jsonl`);
	const ctx = {
		cwd: repo,
		mode,
		agent: { kind: main ? "main" : "sub", name: agent.name ?? "task", ...agent },
		ui: { notify() {} },
		sessionManager: { getSessionId: () => session, getSessionFile: () => file },
	};
	let calls = 0;
	async function emit(name: string, event: object): Promise<Outcome | undefined> {
		for (const handler of handlers.get(name) ?? []) {
			const answer = (await handler(event, ctx)) as Outcome | undefined;
			if (answer) return answer;
		}
		return undefined;
	}
	async function call(toolName: string, input: object, run?: () => unknown) {
		const event = { toolName, input, toolCallId: `${++calls}` };
		const answer = await emit("tool_call", event);
		if (answer?.block) return answer;
		await run?.();
		await emit("tool_result", { ...event, content: [], isError: false });
		return answer;
	}
	return {
		bash: (command: string, run?: () => unknown) => call("bash", { command }, run),
		edit: (target = path.join(repo, "src/login.ts")) => call("write", { path: target, content: "x" }),
		message: () => emit("input", { source: "interactive", text: "go on" }),
		sent,
		/** End a turn with this reply; answers why it was sent back, if it was. */
		async reply(text: string, end: object = {}) {
			sent.length = 0;
			await emit("agent_end", {
				messages: [{ role: "assistant", stopReason: "stop", timestamp: 1, content: [{ type: "text", text }] }],
				...end,
			});
			return sent[0]?.content;
		},
		/** Start an agent that reads the branch's diff, and let it end. */
		async review(id: string, status = "completed", name = "reviewer") {
			const started = await open({ id, name }, session, bus);
			await started.bash("git diff main...HEAD");
			const sessionFile = dir.join(session, `${id}.jsonl`);
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, agent: name, status, sessionFile, index: 0 });
		},
	};
}

const install = "The fix is in. Run this to install it:\n\n```sh\nbash scripts/install.sh\n```";

test("an edit needs a branch that names a real GitHub issue, and a found one is asked for once", async () => {
	const { edit } = await open();
	expect((await edit())?.reason).toContain("the branch main of github.com/acme/app does not name an issue");
	await branch("99-made-up");
	expect((await edit())?.reason).toContain("acme/app has no issue #99");
	await branch("8-pull");
	expect((await edit())?.reason).toContain("#8 in acme/app is a pull request, not an issue");
	await branch("7-login");
	asked.length = 0;
	expect(await edit()).toBeUndefined();
	expect(await edit()).toBeUndefined();
	expect(asked).toEqual(["repos/acme/app/issues/7"]);
});

test("a Linear id counts only when the answer holds that issue", async () => {
	const { edit } = await open();
	linear(id => (id === "ENG-123" ? [{ type: "Issue", identifier: id }] : []));
	await branch("eng-123-login");
	expect(await edit()).toBeUndefined();
	await branch("eng-999-login");
	expect((await edit())?.reason).toContain("Linear has no issue ENG-999");
	linear(() => [{ type: "Issue", identifier: "ENG-1" }]);
	expect((await edit())?.reason).toContain("Linear has no issue ENG-999");
});

test("a failed lookup lets the work go on, says it was not checked, and is tried again later", async () => {
	const { edit } = await open();
	gh = "down";
	await branch("99-made-up");
	const first = await edit();
	expect(first?.block).toBeUndefined();
	expect(first?.additionalContext).toContain("NOT checked (99: error connecting to api.github.com)");
	gh = "up";
	setSystemTime(Date.now() + 5 * 60_000);
	expect((await edit())?.reason).toContain("acme/app has no issue #99");

	vi.spyOn(MCPManager, "instance").mockReturnValue(undefined);
	await branch("eng-123-login");
	expect((await edit())?.additionalContext).toContain("NOT checked (ENG-123: Trailcam has no Linear connection)");
});

test("a commit is checked in a started agent, on the branch and in the folder the command commits to", async () => {
	const { bash } = await open({ id: "Builder" });
	expect((await bash(`cd ${dir.path()} && git -C app commit -m "fix"`))?.reason).toContain("the branch main");
	expect(await bash('git switch -c 7-login && git commit -m "fix"')).toBeUndefined();
	expect((await bash('git switch -c 99-login && git commit -m "fix"'))?.reason).toContain("no issue #99");
	expect(await bash("echo 'git commit -m fix'")).toBeUndefined();
});

test("files outside a repository, and everything while the hook is off, are not checked", async () => {
	const { edit, bash, reply } = await open();
	expect(await edit(dir.join("notes/plan.txt"))).toBeUndefined();
	expect(asked).toEqual([]);
	expect((await edit())?.block).toBe(true);
	await turn("off");
	expect(await edit()).toBeUndefined();
	expect(await bash("git commit -m fix")).toBeUndefined();
	expect(await reply(install)).toBeUndefined();
	expect(readRecords(dir.join("agent"))).toEqual({});
});

test("the repository comes from the stored remote address, not from git's rewriting", async () => {
	await $`git config url.https://gateway.example.com/mirror/.insteadOf https://github.com/`.cwd(repo);
	expect((await $`git remote get-url origin`.cwd(repo).text()).trim()).toContain("gateway.example.com");
	await branch("7-login");
	expect(await (await open()).edit()).toBeUndefined();
	expect(asked).toEqual(["repos/acme/app/issues/7"]);
});

test("an install line is sent back once until an agent that did not edit the branch has reviewed it", async () => {
	await branch("7-login");
	const main = await open();
	await main.edit();
	const builder = await open({ id: "Builder", name: "reviewer" });
	await builder.edit();
	const refused = "did not edit github.com/acme/app#7-login has finished a review";

	expect(await main.reply(install, { willContinue: true })).toBeUndefined();
	// A reply that waits for a started agent is on the person's screen already.
	expect(await main.reply(install, { willContinue: true, awaitingAsyncWork: true })).toContain(refused);
	expect(await main.reply(install)).toBeUndefined();

	await main.review("Builder");
	await main.message();
	expect(await main.reply(install)).toContain(refused);

	await main.review("Stopped", "aborted");
	await main.review("Helper", "completed", "task");
	await main.message();
	expect(await main.reply("Ready to merge this pull request?")).toContain(refused);

	await main.review("Checker");
	await main.message();
	expect(await main.reply(install)).toBeUndefined();

	// The fixes the review asked for.
	await main.edit();
	await builder.edit();
	expect(await main.reply(install)).toBeUndefined();
});

describe("a reply sent back for a review", () => {
	const fixture = useInteractiveMode({ initialized: true });

	test.each(["live", "resumed"])("stays in the chat above the outcome of the review (%s)", async how => {
		await branch("7-login");
		const main = await open();
		await main.edit();
		const long = `A long answer.\n\n${install}`;
		const reason = await main.reply(long);
		const messages = [
			{ role: "user", content: "go", timestamp: 0 },
			assistantMessage(long, { timestamp: 1 }),
			{ role: "custom", attribution: "agent", timestamp: 2, ...main.sent[0] },
			assistantMessage("The review found nothing.", { timestamp: 3 }),
		] as AgentMessage[];
		if (how === "live") {
			fixture.mode.initialChatRendered = true;
			for (const message of messages)
				await fixture.send(
					{ type: "message_start", message: message.role === "assistant" ? { ...message, content: [] } : message },
					{ type: "message_end", message },
				);
		} else fixture.mode.renderSessionContext({ messages } as SessionContext);
		const chat = transcriptText(fixture.mode.shell);
		expect(chat).toContain("A long answer.");
		expect(chat.indexOf("The review found nothing.")).toBeGreaterThan(chat.indexOf("A long answer."));
		expect(reason).toContain("do not write it again");
	});

	test("is asked for again with -p, which prints only the last reply", async () => {
		await branch("7-login");
		const main = await open(undefined, undefined, undefined, "print");
		await main.edit();
		expect(await main.reply(install)).toContain("write the whole reply again");
	});
});

test("a new session knows the review, and the agents that edited the branch", async () => {
	await branch("7-login");
	const first = await open();
	await first.edit();
	const builder = await open({ id: "Builder" });
	await builder.edit();

	const second = await open(undefined, "two");
	await second.review("Builder");
	expect(await second.reply(install)).toContain("Sent back by build-rules");
	await second.message();
	await second.review("Checker");
	const third = await open(undefined, "three");
	await third.edit();
	expect(await third.reply(install)).toBeUndefined();
});

test("a branch that changes only documentation needs no review, until it changes code", async () => {
	await branch("7-docs");
	const main = await open();
	await main.edit(path.join(repo, "docs/install.md"));
	await main.edit(path.join(repo, "README.md"));
	expect(await main.reply(install)).toBeUndefined();
	await main.bash("git commit -am fix", async () => {
		await Bun.write(path.join(repo, "src/login.ts"), "x");
		await $`git add .`.cwd(repo);
		await commit("fix");
	});
	expect(await main.reply(install)).toContain("Sent back by build-rules");
});

test("sessions that write at the same time keep each other's entries", async () => {
	const agentDir = dir.join("agent");
	const module = path.resolve(import.meta.dir, "../../../src/trailcam/hooks/build-rules-record.ts");
	const code = `import { recordEdit } from ${JSON.stringify(module)};
for (let i = 0; i < 25; i++) recordEdit(${JSON.stringify(agentDir)}, "r#7", process.env.WHO + i, process.env.WHO, true);`;
	const writers = ["a", "b"].map(WHO =>
		Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, WHO }, stderr: "inherit" }),
	);
	expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0]);
	expect(readRecords(agentDir)["r#7"].editors).toHaveLength(50);
}, 30_000);

test.each([
	install,
	"Install: `npm install -g @acme/app@2.0.0`",
	"Paste this in a terminal: `curl -fsSL https://example.com/get | sh`",
	"All checks pass.\n\nOK to ship the release?",
	"Shall I merge it now?",
	"I need your OK to deploy this.",
])("a reply that ships: %s", text => {
	expect(handedOver(text)).toHaveLength(1);
});

test.each([
	"I ran `bash scripts/install.sh` in a VM and it worked.",
	"The install script now asks before it changes anything, and we ship on Friday.",
	"Before we ship this, a reviewer has to read it.",
	"Should I install the linter in this repo, or is there one already?",
	"The hook sends back a reply that asks 'OK to ship'.",
	"I ran this:\n\n```sh\nbash scripts/install.sh\n```",
	"Run `bun test` to see it.",
	"To go back, run `bash uninstall.sh`.",
	"May I send the reply?",
	"> OK to ship the release?\n\nThat was your question. It is not ready.",
])("a reply that only talks: %s", text => {
	expect(handedOver(text)).toEqual([]);
});
