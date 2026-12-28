import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { github } from "@thesiclab/trailcam-coding-agent/utils/github";
import { TempDir } from "@thesiclab/trailcam-utils";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { secondReview } from "../../../src/trailcam/hooks/second-review";
import { lastFired } from "../../../src/trailcam/hooks/state";

let dir: TempDir;
/** What GitHub says, by pull request; one that is not here gets no answer. */
let states: Record<string, string>;
let gh: ReturnType<typeof vi.spyOn<typeof github, "run">>;
const failed = (stderr: string, stdout = "") => ({ exitCode: 1, stdout, stderr });

beforeEach(() => {
	dir = TempDir.createSync("trailcam-second-review-");
	states = { "acme/app#1": "OPEN", "acme/app#2": "OPEN", "acme/app#8": "MERGED" };
	gh = vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
		const state = states[`${args[4]}#${args[2]}`];
		if (state === "NONE") return failed("GraphQL: Could not resolve to a PullRequest with the number of 9.");
		return state ? { exitCode: 0, stdout: state, stderr: "" } : failed("error connecting to api.github.com");
	});
});
afterEach(async () => {
	vi.restoreAllMocks();
	await dir.remove();
});

let calls = 0;
/** A tool call and its result, as a session keeps them. */
function ran(toolName: string, args: object, details: object, isError = false) {
	const id = `call-${++calls}`;
	return [
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id, name: toolName, arguments: args }] },
		},
		{ type: "message", message: { role: "toolResult", toolCallId: id, toolName, isError, details } },
	];
}
const started = (
	assignment: string,
	{ id = "Check", agent = "reviewer", context = "", status = "pending", isError = false } = {},
) =>
	ran(
		"task",
		{ context, tasks: [{ agent, task: assignment }] },
		{ progress: [{ id, agent, assignment, status }] },
		isError,
	);
const ended = (status = "completed", agentId = "Check", customType = "async-result") => [
	{
		type: "custom_message",
		customType,
		details: { jobs: [{ jobId: `${agentId}-2`, type: "task", status, agentId }] },
	},
];
const waited = (status = "completed", agentUrlId = "Check") =>
	ran("wait", {}, { op: "wait", jobs: [{ id: `${agentUrlId}-2`, type: "task", status, agentUrlId }] });
const sent = (content: string, to = "Check") =>
	ran("write", { path: `agent://${to}`, content }, { message: { op: "send", to } });
const reviewed = (text: string) => [...started(text), ...ended()];

const review = (task: string, agent = "reviewer", context = "") =>
	["task", { context, tasks: [{ agent, task }] }] as const;
const message = (content: string, to = "Check") => ["write", { path: `agent://${to}`, content }] as const;

/** The reason a call is blocked with; undefined when it goes through. */
async function blocked(entries: object[], [toolName, input]: readonly [string, object]): Promise<string | undefined> {
	let handler: ((event: object, ctx: object) => Promise<{ block: boolean; reason: string } | undefined>) | undefined;
	secondReview({ on: (_: string, given: typeof handler) => (handler = given) } as unknown as ExtensionAPI, dir.path());
	const ctx = { cwd: dir.path(), sessionManager: { getBranch: () => entries } };
	const result = await handler!({ toolName, toolCallId: "t", input }, ctx);
	return result?.block ? result.reason : undefined;
}

const pr = "PR acme/app#1";

describe("second-review", () => {
	test("blocks a second review of an open pull request, by a new or the same reviewer", async () => {
		expect(await blocked(reviewed(pr), review(pr))).toContain("acme/app#1");
		expect(lastFired(dir.path(), "second-review")).toBeDefined();
		expect(await blocked(reviewed(pr), review(pr, "security-reviewer"))).toBeDefined();
		expect(await blocked(reviewed(pr), message("Round 2 of #1"))).toBeDefined();
		expect(await blocked(reviewed(pr), ["task", { agent: "reviewer", task: pr }])).toBeDefined();
	});

	test("does nothing when it is switched off", async () => {
		await Bun.write(hooksFilePath(dir.path()), "trailcam:\n  second-review: off\n");
		expect(await blocked(reviewed(pr), review(pr))).toBeUndefined();
	});

	test("lets builders, other agents and a new try after a failed review through", async () => {
		expect(await blocked([], review(pr))).toBeUndefined();
		// A builder that finished is not a review.
		expect(await blocked([...started(pr, { agent: "task" }), ...ended()], review(pr))).toBeUndefined();
		expect(await blocked(reviewed(pr), review(pr, "task"))).toBeUndefined();
		expect(
			await blocked([...reviewed(pr), ...started(pr, { id: "Fix", agent: "task" })], message(pr, "Fix")),
		).toBeUndefined();
		for (const status of ["failed", "cancelled"])
			expect(await blocked([...started(pr), ...ended(status)], review(pr))).toBeUndefined();
		expect(await blocked([...started(pr, { isError: true }), ...ended()], review(pr))).toBeUndefined();
		expect(await blocked([...started(pr), ...ended("completed", "Check", "other")], review(pr))).toBeUndefined();
	});

	test("lets the call through after the merge, and when the session cannot be read", async () => {
		for (const state of ["MERGED", "CLOSED"]) {
			states["acme/app#1"] = state;
			expect(await blocked(reviewed(pr), review(pr))).toBeUndefined();
		}
		states["acme/app#1"] = "OPEN";
		const unreadable = { type: "message", message: { role: "assistant", content: 5 } };
		expect(await blocked([...reviewed(pr), unreadable], review(pr))).toBeUndefined();
	});

	test.each([
		"PR #2 in acme/app, built on #1",
		"Second half of acme/app#1: PR acme/app#2",
		"PR 2 of acme/app, a follow-up to acme/app#1",
		"PR acme/app#2 (stacked on #1)",
		"After #1, review PR acme/app#2",
		"# Goal\nPR acme/app#1 is done.\n\n# Target\nPR acme/app#2",
		"# Target\nPR acme/app#2\n\n# Background\nPR acme/app#1 is related.",
	])("does not count the pull request mentioned as background in %j", async text => {
		expect(await blocked(reviewed(pr), review(text))).toBeUndefined();
		expect(await blocked(reviewed(text), review(pr))).toBeUndefined();
		expect(await blocked(reviewed(text), review("PR acme/app#2"))).toBeDefined();
	});

	test.each([
		"First review of the fix for what you found in acme/app#1. #1 is not merged yet.",
		"Review /tmp/x.sh. It installs acme/app#1.",
		"Finding 3 in acme/app#1 is confirmed. Which test proves it?",
	])("lets %j through, which names a reviewed pull request but does not ask to review it", async text => {
		expect(await blocked(reviewed(pr), review(text))).toBeUndefined();
	});

	test("says that the other agents of a blocked call have to be started again", async () => {
		const tasks = [
			{ agent: "reviewer", task: pr },
			{ agent: "task", task: "Build it" },
		];
		expect(await blocked(reviewed(pr), ["task", { context: "", tasks }])).toContain("in a separate call");
		expect(await blocked(reviewed(pr), review(pr))).not.toContain("in a separate call");
	});

	test("a call that also has an open pull request without a review is a first review", async () => {
		const both = review("PR acme/app#1 and #9");
		states["acme/app#9"] = "OPEN";
		expect(await blocked(reviewed(pr), both)).toBeUndefined();
		// GitHub does not answer: it may be open.
		delete states["acme/app#9"];
		expect(await blocked(reviewed(pr), both)).toBeUndefined();
		for (const state of ["NONE", "MERGED"]) {
			states["acme/app#9"] = state;
			expect(await blocked(reviewed(pr), both)).toBeDefined();
		}
	});

	test("lets messages to a reviewer that is still running through", async () => {
		const other = [...reviewed(pr), ...started(pr, { id: "Other" })];
		expect(await blocked(other, message("More about #1", "Other"))).toBeUndefined();
		expect(
			await blocked([...other, ...ended("completed", "Other")], message("More about #1", "Other")),
		).toBeDefined();
		expect(
			await blocked([...other, ...waited("running", "Other")], message("More about #1", "Other")),
		).toBeUndefined();
		expect(await blocked([...reviewed(pr), ...sent("Look again")], message("More about #1"))).toBeUndefined();
	});

	test("a message replaces the reviewer's pull requests only when it names one", async () => {
		const during = (text: string) => [...started(pr), ...sent(text), ...ended()];
		expect(await blocked(during("Also check the docs"), review(pr))).toBeDefined();
		expect(await blocked(during("Review PR #2 instead"), review(pr))).toBeUndefined();
		expect(await blocked(during("Review PR #2 instead"), review("PR acme/app#2"))).toBeDefined();
	});

	test("records reviews that finish through a tool result", async () => {
		expect(await blocked([...started(pr), ...waited()], review(pr))).toBeDefined();
		expect(await blocked([...started(pr), ...waited("running")], review(pr))).toBeUndefined();
		expect(await blocked(started(pr, { status: "completed" }), review(pr))).toBeDefined();
	});

	test("reads a pull request that only the context names", async () => {
		const task = "Review it as the context says.";
		const entries = [...started(task, { context: pr }), ...ended()];
		expect(await blocked(entries, review(task, "reviewer", pr))).toBeDefined();
	});

	test.each([
		"PR #1 in acme/app",
		"acme/app PR 1",
		"PR 1 of acme/app",
		"gh pr diff 1 -R acme/app",
		"Repo: acme/app\nReview #1",
		"https://github.com/acme/app/pull/1",
		"issue other/lib#9, PR acme/app#1",
		"Review the fix for issue other/lib#9 in PR acme/app#1",
		"PR acme/app#8 (stacked on #7) and PR #1",
	])("reads %j", async text => {
		expect(await blocked(reviewed(pr), review(text))).toContain("acme/app#1");
	});

	test("does not take a pull request for one of the issue's repository, or an issue for a pull request", async () => {
		states["other/lib#2"] = "OPEN";
		expect(await blocked(reviewed("PR other/lib#2"), review("issue other/lib#9, PR #2"))).toBeUndefined();
		expect(await blocked(reviewed(pr), review("issue acme/app#1"))).toBeUndefined();
		// Two repositories: which one #1 is in cannot be told.
		expect(
			await blocked(reviewed(pr), review("Review #1", "reviewer", "Repo: acme/app\nRepo: other/lib")),
		).toBeUndefined();
	});

	test("asks gh for the state of each pull request, and does not trust a failed answer", async () => {
		await blocked(reviewed(pr), review(pr));
		expect(gh.mock.calls.map(([, args]) => args)).toEqual([
			["pr", "view", "1", "-R", "acme/app", "--json", "state", "-q", ".state"],
		]);
		gh.mockResolvedValue(failed("", "OPEN"));
		expect(await blocked(reviewed(pr), review(pr))).toBeUndefined();
	});

	test("looks everything up at once, with 8 seconds for the whole call", async () => {
		const limit = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
		gh.mockImplementation(() => {
			// The limit ends only when both lookups run.
			if (gh.mock.calls.length === 2) limit.abort();
			return Promise.withResolvers<never>().promise;
		});
		const entries = [...reviewed(pr), ...started("PR acme/app#2", { id: "Two" }), ...ended("completed", "Two")];
		const tasks = [pr, "PR acme/app#2"].map(task => ({ agent: "reviewer", task }));
		expect(await blocked(entries, ["task", { context: "", tasks }])).toBeUndefined();
		expect(timeout.mock.calls).toEqual([[8000]]);
	});
});
