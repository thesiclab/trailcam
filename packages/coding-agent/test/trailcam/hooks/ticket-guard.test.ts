import { afterAll, afterEach, beforeAll, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { TempDir } from "@thesiclab/trailcam-utils";
import * as ask from "../../../src/trailcam/hooks/ask";
import { hooksFilePath, readUserHooks } from "../../../src/trailcam/hooks/file";
import { findTicket, repoName, ticketGuard } from "../../../src/trailcam/hooks/ticket-guard";

type Answer = { block?: boolean; reason?: string } | undefined;
const required = "trailcam:\n  ticket-guard:\n    repos:\n      acme/*: required\n      pat-doe/*: no\n";
const create = "gh pr create -R acme/app --title x";
const none = `${create} --body none`;

let dir: TempDir;
let asked: Mock<typeof ask.askUser>;
beforeAll(() => {
	asked = spyOn(ask, "askUser");
});
afterAll(() => asked.mockRestore());
beforeEach(async () => {
	dir = TempDir.createSync("trailcam-ticket-guard-");
	asked.mockReset();
	asked.mockResolvedValue(undefined);
	await fs.mkdir(dir.join("work"));
	await write(required);
});
afterEach(() => dir.remove());

const write = (text: string) => Bun.write(hooksFilePath(dir.path()), text);
const settings = async () => (await readUserHooks(dir.path())).trailcam["ticket-guard"];
/** Answer the question with the choice at this place. */
const answer = (index: number) => asked.mockImplementationOnce(async (_title, options) => options[index]);

/** Run a tool call past the guard, with a stand-in for `gh` that knows one pull request. */
async function call(toolName: string, input: object, cwd = dir.join("work"), pr?: object) {
	const bin = dir.join("bin");
	const reply = pr ? `echo "$@" >>'${dir.join("gh-calls")}'\ncat <<'JSON'\n${JSON.stringify(pr)}\nJSON\n` : "exit 1\n";
	await Bun.write(path.join(bin, "gh"), `#!/bin/sh\n${reply}`);
	await fs.chmod(path.join(bin, "gh"), 0o755);
	let handler: ((event: object, ctx: object) => Promise<Answer>) | undefined;
	const pi = { on: (_name: string, added: typeof handler) => (handler = added) };
	ticketGuard(pi as unknown as ExtensionAPI, dir.path(), { ...process.env, PATH: `${bin}:${process.env.PATH}` });
	return handler!({ type: "tool_call", toolName, toolCallId: "t", input }, { cwd });
}
const bash = (command: string, cwd?: string, pr?: object) => call("bash", { command }, cwd, pr);

async function repo(remote: string, ...config: string[][]) {
	const cwd = dir.join("repo");
	for (const args of [
		["init", "-q", "-b", "main", cwd],
		["-C", cwd, "remote", "add", "origin", remote],
		...config.map(entry => ["-C", cwd, "config", ...entry]),
	])
		expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
	return cwd;
}

test("a pull request with a ticket passes and one without is refused", async () => {
	for (const body of ["Refs ABC-5088", "Closes #12", "See acme/other#4", "https://github.com/acme/app/issues/9"])
		expect(
			await bash(`gh pr create -R acme/app --title "fix(ledger): price" --body "${body}"`),
			body,
		).toBeUndefined();
	for (const command of [none, `${create} --fill`, `${create} --body ""`, `${create} -b "UTF-8 and SHA-256"`])
		expect((await bash(command))?.reason, command).toContain("needs a ticket");
	expect(await bash(`${create} --title "ABC-12 fix" --body none`)).toBeUndefined();
	expect(await bash(`${none} --head pat/abc-12-login`)).toBeUndefined();
	expect(await bash(`${create} --body "Refs DOCS-12"`)).toBeUndefined();
	expect((await bash(`${none} --head release-3`))?.reason).toContain("needs a ticket");
	expect(await bash("gh pr create -R pat-doe/notes --title x --body none")).toBeUndefined();
	expect(asked).not.toHaveBeenCalled();
});

test("the body is read from a heredoc, a pipe or a file", async () => {
	await Bun.write(dir.join("work", "body.md"), "Summary\n\nCloses OPS-939\n");
	await Bun.write(dir.join("work", "empty.md"), "Summary\n");
	for (const command of [
		`cd /tmp && ${create} --body "$(cat <<'EOF'\nIt's "why".\n\nRefs ABC-570\nEOF\n)"`,
		`${create} -F - <<EOF\nCloses #1\nEOF`,
		`${create} --body-file - <<< 'Closes #1'`,
		`echo "Closes #1" | ${create} -F -`,
		`${create} --body-file body.md`,
		`${create} --body "$(cat body.md)"`,
		`cat > new.md <<'EOF'\nRefs ABC-1\nEOF\n${create} --body-file new.md`,
		`text="Refs ABC-1"; ${create} --body "$text"`,
	])
		expect(await bash(command), command).toBeUndefined();
	expect((await bash(`${create} -F empty.md`))?.reason).toContain("needs a ticket");
	expect((await bash(`${create} -F missing.md`))?.reason).toContain("cannot be read");
});

test("in-title: refuse keeps ticket ids out of titles", async () => {
	const titled = `gh pr create -R acme/app --title "fix: thing (ABC-2410)" --body "Refs ABC-2410"`;
	expect(await bash(titled)).toBeUndefined();
	await write(`${required}    in-title: refuse\n`);
	expect((await bash(titled))?.reason).toContain("ABC-2410");
	expect(await bash(`${create} --body "Refs ABC-2410"`)).toBeUndefined();
});

test("text that only mentions the command is not a command", async () => {
	const readme = `# Tool\n\n\`\`\`\n${none}\ngh pr merge 5\n\`\`\`\n`;
	for (const command of [
		"grep -rnliE 'co-authored-by|gh pr create' .. --include=*.ts",
		"grep -n 'gh pr create' notes.md",
		`echo "remember to run ${none} later"`,
		`cat > README.md <<'EOF'\n${readme}EOF`,
		`cd /tmp/x && cat <<EOF > README.md\n${readme}EOF\ngit add README.md`,
		`cat > README.md <<"EOF"\n${readme}EOF\n`,
		`cat > README.md <<-EOF\n${readme}\tEOF\n`,
		`tee docs/x.md >/dev/null <<'MD'\n${readme}MD\nbash build.sh >/dev/null`,
		`python3 - <<'EOF'\nopen('README.md','w').write('''\n${readme}''')\nEOF\n`,
		`git commit -m "docs: README\n\n${none}\ngh pr merge 5\n"`,
		`git -C /tmp/r commit -am 'docs\n${none}'`,
		`git tag -a v1 --message="notes\ngh pr merge 9"`,
		`git commit -m "$(cat <<'EOF'\ndocs: README\n\n${none}\nEOF\n)"`,
		`git commit -F - <<'EOF'\ndocs\n${none}\nEOF`,
		`ls # ${none}`,
		`${none} --help`,
		`${none} --dry-run`,
		"gh pr view 5 -R acme/app",
		"git status",
	])
		expect(await bash(command), command).toBeUndefined();
	expect(await call("read", { path: "/tmp/x" })).toBeUndefined();
});

test("a command that a shell or a wrapper runs is checked", async () => {
	const body = `\n${none}\nEOF`;
	const shells = [
		"bash",
		"sh",
		"zsh",
		"dash",
		"sudo bash",
		"ssh host",
		"ssh host bash -s",
		"/bin/bash",
		"docker exec -i c sh",
		'eval "$(cat)" ',
		"kubectl exec -i p -- bash",
	];
	for (const command of [
		...shells.map(shell => `${shell} <<'EOF'\ncd /tmp${body}`),
		`cat <<'EOF' | bash${body}`,
		`cat <<'EOF' | tr a a | sh -s${body}`,
		`bash -c "$(cat <<'EOF'${body}\n)"`,
		`eval "$(cat <<EOF${body}\n)"`,
		`source <(cat <<'EOF'${body}\n)`,
		`(cat <<'EOF'${body}\n) | bash`,
		`cat > /tmp/p.sh <<'EOF'${body}\nbash /tmp/p.sh`,
		`cat > p.sh <<'EOF'${body}\nchmod +x p.sh && ./p.sh`,
		`cat > p.sh <<'EOF'${body}\nsh < p.sh`,
		`cat > p.sh <<'EOF'${body}\nbash -c "$(cat p.sh)"`,
		`$X <<'EOF'${body}`,
		`bash -c "${none}"`,
		`sh -lc '${none}'`,
		`echo x && ${none}`,
		`FOO=1 ${none}`,
		"GH_REPO=acme/app gh pr create --title x --body none",
		`echo "$(${none})"`,
		`echo \`${none}\``,
		`echo 1 | xargs ${create} --body`,
		`timeout 60 ${none}`,
		`git commit -m "x" && ${none}`,
		`git commit -m "$(${none})"`,
		`cat > R.md <<'EOF'\ngh pr create -R pat-doe/x --title y\nEOF\n${none}`,
		// Not readable as shell, so every line counts as a command.
		`cat > R.md <<'EOF'\n${none}\n`,
		`git commit -m "oops\n${none}`,
		`cat <<'EOF' 'x${body}\n'`,
	])
		expect((await bash(command))?.reason, command).toContain("ticket");
});

test("a merge reads the pull request with gh", async () => {
	const merge = "gh pr merge 141 -R acme/app --squash";
	expect(await bash(merge, undefined, { title: "fix", body: "Refs OPS-570" })).toBeUndefined();
	expect(await bash(merge, undefined, { title: "feat: x (ABC-4810)", body: "" })).toBeUndefined();
	expect(await bash(merge, undefined, { title: "x", body: "", headRefName: "pat/abc-9-x" })).toBeUndefined();
	const without = { title: "fix(ledger): restate", body: "What and why." };
	expect((await bash(merge, undefined, without))?.reason).toContain("names no ticket");
	expect((await bash("ssh host 'gh pr merge 5 -R acme/app'", undefined, without))?.reason).toContain(
		"names no ticket",
	);
	const url = "https://github.com/acme/app/pull/252";
	expect((await bash(`gh pr merge ${url} --squash`, undefined, without))?.reason).toContain("names no ticket");
	expect(await Bun.file(dir.join("gh-calls")).text()).toContain("pr view 141 -R acme/app");
	expect((await bash(merge))?.reason).toContain("could not be read");
	expect(await bash("gh pr merge 3 -R pat-doe/scripts --squash")).toBeUndefined();
	expect(await bash("gh pr merge 3 -R someone/else --squash")).toBeUndefined();
});

test("GitHub tools of a tool server are checked", async () => {
	const input = { owner: "acme", repo: "app", title: "fix: x", body: "Refs ABC-1", head: "a", base: "main" };
	for (const tool of ["mcp__github_create_pull_request", "mcp__github__create_pull_request"]) {
		expect(await call(tool, input)).toBeUndefined();
		expect((await call(tool, { ...input, body: "none" }))?.reason).toContain("needs a ticket");
		expect(await call(tool, { ...input, owner: "pat-doe", body: "none" })).toBeUndefined();
	}
	const merge = { owner: "acme", repo: "app", pullNumber: 7 };
	expect((await call("mcp__github_merge_pull_request", merge, undefined, { title: "x" }))?.block).toBe(true);
	expect(await call("mcp__github_merge_pull_request", merge, undefined, { title: "x", body: "#3" })).toBeUndefined();
});

test("the repo comes from the stored remote address of the folder the command runs in", async () => {
	const cwd = await repo("https://github.com/acme/app.git", [
		"url.https://gateway.example/x/.insteadOf",
		"https://github.com/",
	]);
	const shown = Bun.spawnSync(["git", "-C", cwd, "remote", "get-url", "origin"]).stdout.toString();
	expect(shown).toContain("gateway.example");
	const command = "gh pr create --title x --body none";
	expect((await bash(command, cwd))?.reason).toContain("acme/app");
	expect(await bash("gh pr create --title x --body '#7'", cwd)).toBeUndefined();
	for (const inside of [
		`cd ${cwd} && ${command}`,
		`cd '${dir.path()}'; cd repo && ${command}`,
		`(cd ${cwd} && ${command})`,
	])
		expect((await bash(inside))?.reason, inside).toContain("acme/app");
	// A folder changed in a subshell does not reach the command after it.
	expect((await bash(`(cd ${cwd} && ls); ${command}`))?.reason).toContain("cannot tell which repo");
	Bun.spawnSync(["git", "-C", cwd, "checkout", "-q", "-b", "abc-12-login"]);
	expect(await bash(command, cwd)).toBeUndefined();
	await write("");
	expect(await bash(command)).toBeUndefined();
	expect(asked).not.toHaveBeenCalled();
});

test("repo addresses and ticket ids", () => {
	for (const address of [
		"https://github.com/Acme/App.git",
		"https://user@github.com/acme/app",
		"ssh://git@github.com:22/acme/app.git",
		"git@github.com:acme/app.git",
		"work-alias:acme/app",
		"github.com/acme/app",
		"https://github.com/acme/app/pull/3",
	])
		expect(repoName(address), address).toBe("acme/app");
	expect(repoName("/srv/git/app.git")).toBeUndefined();
	for (const text of ["UTF-8", "SHA-256 and ISO-8601", "GEAR-5x", "ABC-", "abc-12", "color &#123;", "app#12x", ""])
		expect(findTicket(text), text).toBeUndefined();
});

test("each answer is saved and judges the same call", async () => {
	const own = "gh pr create -R pat-doe/notes --title x --body none";
	const company = "gh pr create -R globex/site --title x --body none";
	await write("# mine\ntrailcam:\n  ticket-guard:\n    in-title: refuse\n");

	answer(0);
	expect((await bash(own))?.reason).toContain("needs a ticket");
	expect(asked.mock.calls[0][0]).toContain("pat-doe/notes");
	expect(await settings()).toEqual({ "in-title": "refuse", repos: { "pat-doe/notes": "required" } });

	answer(1);
	expect((await bash(company))?.reason).toContain("needs a ticket");
	expect((await bash(company.replace("site", "shop")))?.reason).toContain("needs a ticket");
	expect(asked).toHaveBeenCalledTimes(2);

	answer(2);
	expect(await bash("gh pr create -R initech/tool --title x --body none")).toBeUndefined();
	expect(await settings()).toEqual({
		"in-title": "refuse",
		repos: { "pat-doe/notes": "required", "globex/*": "required", "initech/tool": "no" },
	});

	answer(3);
	expect(await bash("gh pr create -R umbrella/lab --title x --body none")).toBeUndefined();
	expect(await bash("gh pr create -R hooli/box --title x --body none")).toBeUndefined();
	expect(asked).toHaveBeenCalledTimes(4);
	expect((await bash(own))?.block).toBe(true);
	expect(await Bun.file(hooksFilePath(dir.path())).text()).toContain("# mine");
});

test("the exact repo wins over its owner", async () => {
	await write("trailcam:\n  ticket-guard:\n    repos:\n      Acme/*: required\n      acme/Notes: no\n");
	expect(await bash("gh pr create -R acme/notes --title x --body none")).toBeUndefined();
	expect((await bash(none))?.block).toBe(true);
});

test("without an answer an unknown repo passes, and is asked about again", async () => {
	const unknown = "gh pr create -R globex/site --title x --body none";
	expect(await bash(unknown)).toBeUndefined();
	expect(await bash(unknown)).toBeUndefined();
	expect(asked).toHaveBeenCalledTimes(2);
	expect((await bash(none))?.block).toBe(true);
	expect(await settings()).toEqual({ repos: { "acme/*": "required", "pat-doe/*": "no" } });
});

test("an answer for an owner settles the question that waits behind it", async () => {
	const second = Promise.withResolvers<void>();
	asked.mockImplementationOnce(async (_title, options) => {
		await second.promise;
		return options[1];
	});
	asked.mockImplementationOnce((_title, _options, signal) => {
		second.resolve();
		const closed = Promise.withResolvers<undefined>();
		signal!.addEventListener("abort", () => closed.resolve(undefined));
		return closed.promise;
	});
	const both = await Promise.all(["a", "b"].map(name => bash(`gh pr create -R globex/${name} --title x --body none`)));
	expect(both.map(result => result?.block)).toEqual([true, true]);
});

test("the switch turns it off", async () => {
	await write(`${required}    switch: off\n`);
	expect(await bash(none)).toBeUndefined();
});
