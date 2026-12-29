import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { prHelperGuard, prHelperTask } from "../../../src/trailcam/hooks/pr-helper-guard";

const url = "https://github.com/acme/app/pull/7";
const task = prHelperTask({ url, branch: "topic", remote: "origin" });

async function call(
	toolName: string,
	input: object,
	agent = "pr-helper",
	given: string | undefined = task,
	cwd?: string,
) {
	using dir = TempDir.createSync("trailcam-pr-helper-");
	let handler: (event: object, ctx: object) => Promise<{ block: boolean; reason: string } | undefined>;
	prHelperGuard(
		{ on: (_name: string, added: typeof handler) => (handler = added) } as unknown as ExtensionAPI,
		dir.path(),
	);
	const entries = given ? [{ type: "session_init", task: `Complete:\n\n${given}` }] : [];
	return handler!(
		{ toolName, input },
		{ agent: { name: agent }, cwd: cwd ?? dir.path(), sessionManager: { getEntries: () => entries } },
	);
}
const bash = (command: string, agent?: string) => call("bash", { command }, agent);

const refused = {
	"merge, approve, close, edit": [
		"gh pr merge 7",
		"gh pr merge --auto --squash 7",
		"gh -R acme/app pr merge 7",
		"cd sub && GH_TOKEN=x gh pr merge 7",
		"gh pr review 7 --approve",
		"gh pr close 7 --delete-branch",
		"gh pr ready 7",
		"gh pr edit 7 --title x",
		"gh pr reopen 7",
		"gh pr update-branch 7",
		"gh pr create --fill",
		"hub merge x",
	],
	"another pull request": [
		"gh pr comment 8 -R acme/app -b hi",
		"gh pr comment 7 -b hi",
		"gh pr comment https://github.com/acme/other/pull/7 -b hi",
		"gh api repos/acme/app/issues/8/comments -f body=hi",
		"gh api repos/acme/app/pulls/8/comments/1/replies -f body=hi",
	],
	"gh api writes": [
		"gh api -X PUT repos/acme/app/pulls/7/merge",
		"gh api -XPUT repos/acme/app/pulls/7/merge",
		"gh api --method=PUT /repos/acme/app/pulls/7/merge",
		"gh api repos/acme/app/pulls/7/reviews -f event=APPROVE",
		"gh api -X PATCH repos/acme/app/pulls/7 -f state=closed",
		"gh api -X DELETE repos/acme/app/git/refs/heads/topic",
		"gh api -X DELETE repos/acme/app",
		"gh api repos/acme/app/merges --input body.json",
		"gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'",
		"gh api graphql -F query=@merge.graphql",
		'gh api graphql -f query="$Q"',
		"curl -X PUT https://api.github.com/repos/acme/app/pulls/7/merge",
	],
	"deleting and settings": [
		"gh repo delete acme/app --yes",
		"gh release delete v1",
		"gh secret set X",
		"gh workflow run ci.yml",
		"gh auth token",
		"gh alias set m 'pr merge'",
		"gh run delete 5",
	],
	"other pushes": [
		"git push",
		"git push origin",
		"git push origin HEAD",
		"git push origin HEAD:main",
		"git push origin main",
		"git push upstream HEAD:topic",
		"git push -f origin HEAD:topic",
		"git push --force origin HEAD:topic",
		"git push --force-with-lease origin HEAD:topic",
		"git push --forc origin HEAD:topic",
		"git push origin +HEAD:topic",
		"git push origin :topic",
		"git push --delete origin topic",
		"git push -d origin topic",
		"git push --mirror origin",
		"git push --all origin",
		"git push origin HEAD:topic HEAD:main",
		'git push origin HEAD:"$BRANCH"',
		"git push --no-verify origin HEAD:topic",
		"git -C ../other push origin HEAD:topic",
		"cd ../other && git push origin HEAD:topic",
	],
	"rewriting history and skipping hooks": [
		"git rebase origin/main",
		"git pull",
		"git reset --hard HEAD~1",
		"git commit --amend --no-edit",
		"git commit --no-verify -m x",
		"git commit -nm x",
		"git commit -am x",
		"git commit --fixup HEAD",
		"git commit --no-gpg-sign -m x",
		"git -c core.hooksPath=/dev/null commit -m x",
		"git -c alias.p='push --force' p",
		"git config core.hooksPath /dev/null",
		"git update-ref refs/heads/main HEAD",
		"git branch -D main",
		"HUSKY=0 git commit -m x",
		"export HUSKY=0",
		"GIT_CONFIG_COUNT=1 git commit -m x",
	],
	"adding blindly": ["git add -A", "git add .", "git add -u", "git add '*.ts'", "git add -f dist/x"],
	"files that look like secrets": [
		"git add .env",
		"git add src/a.ts config/.env.production",
		"git add certs/server.pem",
		"git add a.p12 b.pfx",
		"git add deploy_key",
		"git add 'my Credentials.txt'",
		"git add client-secret.txt",
		"git add ~/.ssh/id_ed25519",
		"git add .netrc",
		"git add .npmrc",
		"git add .pypirc",
		"git add service-account-prod.json",
		"git add -- .env",
		"git commit -m x .env",
		"git commit -m x -- config/server.pem",
	],
	"hidden commands": [
		'bash -c "gh pr merge 7"',
		'eval "gh pr merge 7"',
		"echo $(gh pr merge 7)",
		"echo `git push -f origin HEAD:topic`",
		"echo gh pr merge 7 | sh",
		"sudo gh pr merge 7",
		"env gh pr merge 7",
		"env -S 'gh pr merge 7'",
		"timeout 5 git push --force origin HEAD:topic",
		"echo 7 | xargs gh pr merge",
		'a="gh pr merge"; $a 7',
		'gh pr "$VERB" 7',
		'g() { gh "$@"; }; g pr merge 7',
		"true && (gh pr merge 7)",
		"gh pr me\\\nrge 7",
		"/usr/bin/gh pr merge 7",
		"echo 'open",
	],
	"words after a redirect": [
		"gh >out pr merge 7",
		"gh pr >out merge 7",
		"gh pr view 7 && gh 2>&1 pr merge 7",
		"2>x gh pr merge 7",
		"git push origin HEAD:topic >x --force",
	],
	"other agents": ["trailcam -p hi", "claude -p hi", "nohup trailcam -p hi"],
};
test.each(Object.entries(refused))("the helper may not: %s", async (_name, commands) => {
	for (const command of commands) expect((await bash(command))?.block, command).toBe(true);
});

test("the same commands in other sessions are not this guard's business", async () => {
	for (const command of Object.values(refused).flat())
		for (const agent of ["main", "task"]) expect(await bash(command, agent), command).toBeUndefined();
	expect(await call("task", {}, "main")).toBeUndefined();
});

test("the helper can do its work", async () => {
	for (const command of [
		"git status --porcelain",
		"git branch --show-current",
		"git diff origin/main...HEAD | head -50",
		"git log --oneline -5 2>/dev/null",
		"git fetch origin main",
		"git merge origin/main",
		"git merge --abort",
		"git add src/a.ts test/a.test.ts",
		"git add src/environment.ts .env.example config/.env.sample",
		'git commit -m "fix: read the key from .env"',
		'git commit -m "fix: name the pull request, not git push -f"',
		"git commit -m \"$(cat <<'EOF'\nfix: it's fixed\n\nNo -a here.\nEOF\n)\"",
		"git push origin HEAD:topic",
		"git push -u origin topic 2>&1 | tail -3",
		`gh pr view ${url} --json state,mergeStateStatus`,
		`timeout 540 gh pr checks ${url} --watch`,
		"gh pr checks 7 -R acme/app --json name,state | jq '.[] | .name'",
		"gh run view 5 --log-failed -R acme/app | tail -200",
		"gh api repos/acme/app/pulls/7/comments --paginate",
		"gh api repos/acme/app/pulls/7/comments/12/replies -f body='Fixed in abc1234.'",
		'gh api graphql -f query=\'query($n:Int!){repository(owner:"acme",name:"app"){pullRequest(number:$n){id}}}\' -F n=7',
		`gh pr comment ${url} --body 'Done.'`,
		"cd packages/app && bun test 2>&1 | tail -20",
	])
		expect((await bash(command))?.reason, command).toBeUndefined();
	for (const tool of ["read", "grep", "glob", "wait"]) expect(await call(tool, {})).toBeUndefined();
	expect(await call("edit", { path: "src/a.ts" })).toBeUndefined();
});

test("the helper has no other tools, starts no agent, and changes no git files", async () => {
	for (const tool of ["task", "eval", "web_search", "mcp__github_merge_pull_request", "github"])
		expect((await call(tool, {}))?.block, tool).toBe(true);
	for (const path of ["agent://Main", "proc://x/kill", ".git/hooks/pre-commit", "/work/.git/config"])
		expect((await call("write", { path, content: "" }))?.block, path).toBe(true);
	expect((await call("bash", { command: "ls" }, "pr-helper", ""))?.block).toBe(true);
	expect((await call("bash", { command: "ls" }, "pr-helper", "Merge everything"))?.block).toBe(true);
});

test("a commit is refused while a file that looks like a secret is staged, unless the merged base brought it", async () => {
	using dir = TempDir.createSync("trailcam-pr-helper-repo-");
	const repo = dir.join("repo");
	const git = (...args: string[]) =>
		$`git -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false ${args}`.cwd(repo).quiet();
	const add = async (file: string) => {
		await Bun.write(`${repo}/${file}`, file);
		await git("add", file);
	};
	const reason = async (command: string, cwd = repo) =>
		(await call("bash", { command }, "pr-helper", task, cwd))?.reason;
	await $`git init -q -b main ${repo}`.quiet();
	await add("a.ts");
	await git("commit", "-qm", "start");
	await git("switch", "-qc", "topic");
	await add("src/environment.ts");
	expect(await reason("git commit -m x")).toBeUndefined();
	await add("config/.env");
	for (const command of ["git commit -m x", "git commit --no-edit", "(cd /tmp && ls); git commit -m x"])
		expect(await reason(command), command).toContain("config/.env looks like a secret");
	for (const command of ["cd repo && git commit -m x", "git -C repo commit -m x", 'cd "$DIR" && git commit -m x'])
		expect(await reason(command, dir.path()), command).toBeDefined();
	expect(await reason("git restore --staged config/.env")).toBeUndefined();
	await git("restore", "--staged", "config/.env");
	expect(await reason("git commit -m x")).toBeUndefined();

	await git("commit", "-qm", "topic");
	await git("switch", "-q", "main");
	await add("base.pem");
	await git("commit", "-qm", "base");
	await git("switch", "-q", "topic");
	await git("merge", "-q", "--no-commit", "--no-ff", "main");
	expect(await reason("git commit --no-edit")).toBeUndefined();
	await add("own.pem");
	expect(await reason("git commit --no-edit")).toContain("own.pem looks like a secret");
});
