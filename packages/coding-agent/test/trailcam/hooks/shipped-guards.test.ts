import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { aiCredit } from "../../../src/trailcam/hooks/ai-credit";
import { hooksFilePath } from "../../../src/trailcam/hooks/file";
import { repoDeleteGuard, repoDeleteProblem } from "../../../src/trailcam/hooks/repo-delete-guard";
import { restartClaim, restartClaimGuard } from "../../../src/trailcam/hooks/restart-claim-guard";
import { spawnGuard } from "../../../src/trailcam/hooks/spawn-guard";
import { lastFired } from "../../../src/trailcam/hooks/state";

type Handler = (event: object, ctx: object) => unknown;
let dir: TempDir;
beforeEach(() => {
	dir = TempDir.createSync("trailcam-shipped-guards-");
});
afterEach(() => dir.remove());

const hooksYml = (text: string) => Bun.write(hooksFilePath(dir.path()), text);

/** One guard, bound as a session binds it. */
function bind(guard: (pi: ExtensionAPI) => void) {
	const handlers = new Map<string, Handler>();
	guard({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI);
	const ctx = { cwd: dir.path(), agent: { kind: "main", id: "Main" } };
	const emit = async (name: string, event: object) =>
		(await handlers.get(name)?.(event, ctx)) as
			| { block?: boolean; reason?: string; continue?: boolean; additionalContext?: string }
			| undefined;
	return { emit, call: (toolName: string, input: object) => emit("tool_call", { toolName, toolCallId: "t", input }) };
}

describe("repo-delete-guard", () => {
	const problem = (command: string) => repoDeleteProblem(command, ["my-account"]);

	test.each([
		"gh repo delete my-account/old-thing --yes",
		"gh repo delete https://github.com/my-account/old-thing --yes",
		"gh repo delete My-Account/old-thing",
		"gh api -X DELETE repos/my-account/old-thing",
		"gh api --method DELETE /repos/my-account/old-thing",
		"curl -s -X DELETE -H 'Authorization: Bearer x' https://api.github.com/repos/my-account/old-thing",
		// Below a repository.
		"gh api -X DELETE repos/acme/site/git/refs/heads/old-branch",
		"gh api --method DELETE /repos/other/notes/labels/stale",
		"curl -X DELETE https://api.github.com/repos/acme/site/releases/12",
		// Other commands.
		"git push origin --delete old-branch",
		"gh pr close 12 --delete-branch -R acme/site",
		"kubectl delete pod x -n web",
		"gh api repos/acme/site # DELETE",
		"gh repo view acme/delete",
		"gh repo create my-account/delete-me --public",
		// Text that only mentions it.
		"echo 'never run gh repo delete acme/site'",
		'note "the guard blocks gh repo delete acme/x"',
		'git commit -m "guard: block gh repo delete acme/x"',
		"cat > f.md <<'EOF'\ngh repo delete acme/site --yes\nEOF",
		"grep -n 'gh repo delete' guard.py",
		"gh repo delete --help",
		'rg "gh repo create|gh repo delete"',
		'git commit -am "x (gh repo delete guard)"',
		'gh pr create --title x --body "Blocks this:\n\ngh repo delete acme/site\n\nand more"',
		"gh pr create --title x --body \"$(cat <<'EOF'\nIt doesn't run\ngh repo delete acme/site\nEOF\n)\"",
	])("lets %j run", async command => {
		expect(await problem(command)).toBeUndefined();
	});

	test.each([
		"gh repo delete acme/rules --yes",
		"gh repo delete https://github.com/acme/tribunal --yes",
		"cd /tmp && gh repo delete acme/site --yes",
		"gh api -X DELETE repos/acme/site",
		"gh api --method=DELETE /repos/acme/site",
		"gh api repos/acme/site -X DELETE",
		"curl -X DELETE https://api.github.com/repos/acme/site",
		"curl --request DELETE https://api.github.com/repos/acme/site",
		"curl -sXDELETE https://api.github.com/repos/acme/site",
		"curl -X GET -X DELETE https://api.github.com/repos/acme/site",
		"true; gh repo delete my-account/a && gh repo delete acme/b",
		// No repository, or one that cannot be read.
		"gh repo delete --yes",
		"gh repo delete",
		"gh repo delete site --yes",
		"gh repo delete $OWNER/thing --yes",
		'gh repo delete "$R" --yes',
		"gh api -X DELETE repos/$O/$R",
		`gh api -X DELETE "repos/\${OWNER}/x"`,
		"gh api -X DELETE repos/{owner}/{repo}",
		"curl -X DELETE https://api.github.com/repos/$(cat f)/x",
		'P=repos/acme/site; gh api -X DELETE "$P"',
		// Behind other commands.
		"echo hi; gh repo delete acme/site --yes",
		'bash -c "gh repo delete acme/site --yes"',
		"ssh host 'gh repo delete acme/site --yes'",
		"sudo gh repo delete acme/site",
		"sudo -u git gh repo delete acme/site",
		"GH_TOKEN=x gh repo delete acme/site --yes",
		"x=$(gh repo delete acme/site --yes)",
		"echo y | xargs gh repo delete acme/site",
		"cat > f <<'EOF'\nx\nEOF\ngh repo delete acme/site",
		"if true; then gh repo delete acme/site; fi",
		"gh repo \\\n  delete acme/site",
		// Cannot be read, and could delete one.
		"bash <<'EOF'\ngh repo delete acme/site\nEOF",
		"ssh host <<'EOF'\ngh repo delete acme/site\nEOF",
		"echo 'gh repo delete acme/site' | sh",
		"$GH repo delete acme/site",
		'gh repo delete "acme/site',
	])("stops %j", async command => {
		expect(await problem(command)).toBeString();
	});

	test("reads allow and its switch from hooks.yml at each call", async () => {
		const { call } = bind(pi => repoDeleteGuard(pi, dir.path()));
		const command = "gh repo delete my-account/x --yes";
		const stopped = await call("bash", { command });
		expect(stopped?.block).toBe(true);
		expect(stopped?.reason).toContain("my-account is not allowed");
		expect(stopped?.reason).toContain(hooksFilePath(dir.path()));
		expect(lastFired(dir.path(), "repo-delete-guard")).toBeNumber();
		await hooksYml("trailcam:\n  repo-delete-guard:\n    allow: [My-Account]\n");
		expect(await call("bash", { command })).toBeUndefined();
		expect(await call("bash", { command: "gh repo delete acme/x" })).toMatchObject({ block: true });
		await hooksYml("trailcam:\n  repo-delete-guard: off\n");
		expect(await call("bash", { command: "gh repo delete acme/x" })).toBeUndefined();
	});
});

describe("spawn-guard", () => {
	const open = (agents: Partial<AgentRef>[]) =>
		bind(pi => spawnGuard(pi, dir.path(), { list: () => agents as AgentRef[] }));
	const builder = { id: "Builder", kind: "sub", status: "running", parentId: "Main" } as const;

	test("blocks an agent named like one still running and stays silent otherwise", async () => {
		const { call } = open([builder]);
		expect(await call("task", { name: "Builder", task: "t" })).toMatchObject({
			block: true,
			reason: expect.stringContaining("agent Builder is still running"),
		});
		expect(await call("task", { name: "Reviewer", task: "t" })).toBeUndefined();
		const second = open([{ ...builder, id: "Builder-2" }]);
		expect(await second.call("task", { name: "Builder", task: "t" })).toMatchObject({ block: true });
		for (const other of [{ status: "idle" }, { parentId: "Someone" }] as const)
			expect(await open([{ ...builder, ...other }]).call("task", { name: "Builder", task: "t" })).toBeUndefined();
	});

	test("blocks a second agent on the same brief and one brief named twice in one call", async () => {
		await Bun.write(dir.join("brief.md"), "Build the thing.\n");
		const { emit, call } = open([{ ...builder, id: "First" }]);
		await emit("tool_result", {
			toolName: "task",
			details: { progress: [{ id: "First", assignment: `Brief: ${dir.join("brief.md")}` }] },
		});
		expect((await call("task", { name: "Second", task: "Follow brief.md" }))?.reason).toContain("agent First");
		expect(await call("task", { name: "Second", task: "Follow missing.md" })).toBeUndefined();
		const tasks = [
			{ name: "A", task: "a" },
			{ name: "B", task: "b" },
		];
		expect(await open([]).call("task", { context: "Read brief.md.", tasks })).toMatchObject({ block: true });
		expect(await open([]).call("task", { context: "Read it.", tasks })).toBeUndefined();
	});

	test("switched off does not fire", async () => {
		await hooksYml("trailcam:\n  spawn-guard: off\n");
		expect(await open([builder]).call("task", { name: "Builder", task: "t" })).toBeUndefined();
	});
});

describe("restart-claim-guard", () => {
	test.each([
		"I'm back. The tests pass.",
		"I’m back after the restart.",
		"I've just restarted and the build passes.",
		"Trailcam restarted, so I lost the plan.",
		"The session was restarted.",
		"Since the restart I have no context.",
		"The guard caught the bug I mentioned after the restart.",
		"It catches typos. Trailcam restarted.",
	])("finds the claim in %j", reply => {
		expect(restartClaim(reply)).toBeString();
	});

	test.each([
		"The tests pass.",
		"The log says `after the restart`.",
		'The reply said "I\'m back" twice.',
		"> I'm back",
		"| guard | Trailcam restarted |",
		"```\nTrailcam restarted\n```",
		"The pod is back after a restart of the node.",
		"I restarted the server.",
		"It catches me saying Trailcam restarted.",
		"The hook sends back a reply that wrongly says Trailcam restarted.",
		"When a reply says I'm back, the guard checks the start time.",
	])("finds none in %j", reply => {
		expect(restartClaim(reply)).toBeUndefined();
	});

	const stop = (text: string, active = false) => ({
		stop_hook_active: active,
		messages: [
			{ role: "user", timestamp: 500, attribution: "user", content: "Build it." },
			{ role: "assistant", timestamp: 1000, stopReason: "stop", content: [{ type: "text", text: "Building." }] },
			{ role: "user", timestamp: 2000, attribution: "user", content: "Status?" },
		],
		last_assistant_message: {
			role: "assistant",
			timestamp: 2100,
			stopReason: "stop",
			content: [{ type: "text", text }],
		},
	});

	test("sends a false claim back once and lets a true one pass", async () => {
		const ranThrough = bind(pi => restartClaimGuard(pi, dir.path(), 100));
		expect(await ranThrough.emit("session_stop", stop("I'm back."))).toMatchObject({
			continue: true,
			additionalContext: expect.stringContaining("I'm back"),
		});
		expect(await ranThrough.emit("session_stop", stop("I'm back.", true))).toBeUndefined();
		const restarted = bind(pi => restartClaimGuard(pi, dir.path(), 1500));
		expect(await restarted.emit("session_stop", stop("I'm back."))).toBeUndefined();
		await hooksYml("trailcam:\n  restart-claim-guard: off\n");
		expect(await ranThrough.emit("session_stop", stop("I'm back."))).toBeUndefined();
	});
});

describe("ai-credit", () => {
	const trailer = "Co-Authored-By: Claude <noreply@example.com>";
	const line = "Generated with [Claude Code](https://example.com)";
	const open = async () => {
		await hooksYml("trailcam:\n  ai-credit: on\n");
		return bind(pi => aiCredit(pi, dir.path()));
	};

	test("is off until switched on", async () => {
		const { call } = bind(pi => aiCredit(pi, dir.path()));
		expect(await call("bash", { command: `git commit -m "x\n\n${trailer}"` })).toBeUndefined();
	});

	test("blocks a credit given inline, by heredoc or by a file the command names", async () => {
		await Bun.write(dir.join("sub/message.txt"), `Fix it\n\n${trailer}\n`);
		await Bun.write(dir.join("clean.txt"), "Fix it\n\nCo-authored-by: Ada Example <ada@example.com>\n");
		const { call } = await open();
		for (const command of [
			`git commit -m "Fix it\n\n${trailer}"`,
			`git -C sub commit -am "Fix it" --trailer "Co-authored-by: Copilot <x@example.com>"`,
			`git commit -F - <<'EOF'\nFix it\n\n${line}\nEOF`,
			`gh pr create --title x --body "$(cat <<'EOF'\nIt's done\n\n${line}\nEOF\n)"`,
			`gh pr edit 3 --body "${line}"`,
			`gh api repos/acme/site/pulls -f title=x -f body="${line}"`,
			"git commit -F sub/message.txt",
			"git commit --file=sub/message.txt",
			"cd sub && git commit -F message.txt",
			"git -C sub commit -F message.txt",
			"git commit -F - < sub/message.txt",
			'git commit -m "$(cat sub/message.txt)"',
			"gh pr create --title x --body-file sub/message.txt",
			"gh pr merge 3 --squash -F sub/message.txt",
			"gh api repos/acme/site/pulls -F body=@sub/message.txt",
		])
			expect(await call("bash", { command }), command).toMatchObject({ block: true });
		expect(await call("bash", { command: "git commit -F message.txt", cwd: "sub" })).toMatchObject({ block: true });
		expect(await call("github", { op: "pr_create", title: "x", body: line })).toMatchObject({ block: true });
		expect(await call("eval", { code: `await d.commit("x", ["${trailer}"])` })).toMatchObject({ block: true });
		for (const command of [
			"git commit -F clean.txt",
			'git commit -m "Fix the Claude import"',
			`grep -r "${trailer}" .`,
			`echo "git commit: ${trailer}"`,
			"git log --grep Co-Authored-By",
		])
			expect(await call("bash", { command }), command).toBeUndefined();
	});
});
