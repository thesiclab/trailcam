import * as path from "node:path";
import { astMatch } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { isShellEnvironmentAssignment } from "../../tools/shell-tokenize";
import { parseShell, type RunCommand, runCommands, skipOptions, unreadable } from "./shell";
import { recordFired } from "./state";

/** The bundled agent that gets a pull request ready to merge. */
export const prHelper = "pr-helper";

interface Job {
	url: string;
	branch: string;
	remote: string;
}

/** The helper's task. The guard reads the pull request, branch and remote back from it. */
export const prHelperTask = ({ url, branch, remote }: Job) =>
	`Pull request: ${url}\nBranch: ${branch}\nRemote: ${remote}\n\nGet this pull request ready to merge.`;

function jobOf(ctx: Pick<ExtensionContext, "sessionManager">): Job | undefined {
	const init = ctx.sessionManager.getEntries().find(entry => entry.type === "session_init");
	const found =
		init && /^Pull request: (https:\/\/github\.com\/\S+\/pull\/\d+)\nBranch: (\S+)\nRemote: (\S+)$/m.exec(init.task);
	return found ? { url: found[1], branch: found[2], remote: found[3] } : undefined;
}

const tools = new Set(["read", "grep", "glob", "edit", "write", "bash", "wait"]);
/** Programs that start another agent, or run text this guard does not read. */
const refused = new Set("trailcam omp o2ctl claude codex eval ssh su sudo doas hub alias".split(" "));
const wrappers = new Set("env xargs nohup time command exec builtin coproc nice setsid timeout find".split(" "));
const shell = /^(?:ba|z|da|k)?sh$/;
/** Variables that change what git and gh do. The shell keeps them for later calls. */
const variables = /(?<![\w$])(?:HUSKY|GIT_\w+|GH_\w+)\+?=/;
/** Words after a redirect, such as `gh >file pr merge`: the parser leaves them out of the command. */
const cutOff =
	/^(?:[ \t]*\d*(?:&>>?|<<<|<<-?|<>|>[>|&]?|<&?)[ \t]*(?:"[^"]*"|'[^']*'|[^\s;&|()<>`"']+))+[ \t]+(?!\d*[<>])[^\s;&|()<>`#]/;

const base = (word: string) => path.posix.basename(word);
/** Whether an option is one of `names`; git also takes the start of a long name. */
const isOption = (arg: string, names: string[]) => {
	const name = arg.split("=", 1)[0];
	return name.length > 2 && name.startsWith("--") && names.some(option => option.startsWith(name));
};

/** Names of files that often hold a secret. */
const secretName =
	/^\.env(?:$|\.)|\.(?:pem|p12|pfx)$|key|credential|secret|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:netrc|npmrc|pypirc)$|service[-_]?account.*\.json$/i;
const secretLike = (file: string) =>
	secretName.test(base(file)) && !/^\.env\.(?:example|sample|template|dist)$/i.test(base(file));
const secretProblem = (file: string) =>
	`the name of ${file} looks like a secret. Leave it out of the commit (\`git restore --staged <file>\`) and report it`;

/** A file with a secret-looking name that a commit would take from what is staged in `folder`. */
async function stagedSecret(folder: string): Promise<string | undefined> {
	const repository = vcs.git(folder);
	if (!repository) return;
	const found = (await repository.changedFiles({ cached: true })).filter(secretLike);
	if (!found.length) return;
	// Files that a merge brings in unchanged are in the base branch already. Without a merge this fails.
	const own = await repository.changedFiles({ cached: true, base: "MERGE_HEAD" }).catch(() => found);
	return found.find(file => own.includes(file));
}

const readOnly = new Set(
	"status log diff show rev-parse rev-list ls-files ls-tree ls-remote grep blame merge-base describe cat-file shortlog".split(
		" ",
	),
);

function gitProblem(args: string[], job: Job, moved: boolean): string | undefined {
	let rest = args;
	let elsewhere = moved;
	while (rest[0]?.startsWith("-")) {
		if (rest[0] === "-C") elsewhere = true;
		else if (rest[0] !== "--no-pager" && rest[0] !== "-P") return `git ${rest[0]} is not allowed`;
		rest = rest.slice(rest[0] === "-C" ? 2 : 1);
	}
	const [verb, ...words] = rest;
	if (!verb || unreadable.test(verb)) return "this git command cannot be read";
	if (words.some(word => isOption(word, ["--no-verify", "--no-gpg-sign"]))) return "commit hooks and signing stay on";
	if (readOnly.has(verb)) return;
	if (verb === "branch" && words.every(word => /^(?:--show-current|--list|-a|-r|-vv?)$/.test(word))) return;
	if (verb === "remote" && (!words.length || words[0] === "-v" || words[0] === "get-url")) return;
	if (verb === "commit") {
		for (let i = 0; i < words.length; i++) {
			const word = words[i];
			if (isOption(word, ["--amend", "--all", "--include", "--only", "--fixup", "--squash"]))
				return `git commit ${word} is not allowed. Add the exact files and make a new commit`;
			const flags = /^-([a-zA-Z]+)/.exec(word)?.[1] ?? "";
			const valued = flags.search(/[mFCct]/);
			if (/[anio]/.test(valued < 0 ? flags : flags.slice(0, valued)))
				return `git commit ${word} is not allowed. Add the exact files, and let the hooks run`;
			if (valued === flags.length - 1 && flags) i++;
			else if (/^--(?:message|file)$/.test(word)) i++;
			else if (!word.startsWith("-")) {
				if (unreadable.test(word)) return "this commit cannot be read";
				if (secretLike(word)) return secretProblem(word);
			}
		}
		return;
	}
	if (words.some(word => unreadable.test(word))) return `git ${verb} needs its names written out`;
	if (verb === "add") {
		const blind = words.find(
			word =>
				isOption(word, ["--all", "--update", "--force", "--no-ignore-removal", "--pathspec-from-file"]) ||
				/^-[a-zA-Z]*[Auf]|^:|[*?[]|^\.{1,2}\/*$|\/\.$/.test(word),
		);
		if (blind) return `git add ${blind} is not allowed. Add the exact files`;
		const secret = words.find(secretLike);
		return secret && secretProblem(secret);
	}
	if (verb === "fetch") {
		return words.some(word => /^\+|:/.test(word)) ? "git fetch may not change a local branch" : undefined;
	}
	if (["merge", "restore", "rm", "mv"].includes(verb)) return;
	if (verb !== "push") return `git ${verb} is not allowed`;
	const names = words.filter(word => !/^(?:-u|-q|-v|--set-upstream|--quiet|--verbose|--porcelain)$/.test(word));
	const { branch, remote } = job;
	const own = [branch, `HEAD:${branch}`, `HEAD:refs/heads/${branch}`].includes(names[1]);
	if (elsewhere || names.length !== 2 || names[0] !== remote || !own)
		return `the only push allowed is \`git push ${remote} HEAD:${branch}\`, from the folder you work in`;
}

function apiProblem(args: string[], source: string, repo: string, number: string): string | undefined {
	const valued: Record<string, string> = { X: "method", f: "field", F: "field", H: "header", q: "jq", t: "template" };
	const long = ["method", "field", "raw-field", "header", "jq", "template", "input", "hostname", "preview", "cache"];
	const given: [name: string, value: string][] = [];
	const names: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const [, option, value] = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(args[i]) ?? [];
		const short = /^-([a-zA-Z])([\s\S]*)$/.exec(args[i]);
		if (option) given.push([option.replace("raw-", ""), value ?? (long.includes(option) ? (args[++i] ?? "") : "")]);
		else if (short) {
			const name = valued[short[1]];
			given.push([name ?? short[1], short[2].replace(/^=/, "") || (name ? (args[++i] ?? "") : "")]);
		} else names.push(args[i]);
	}
	const all = (name: string) => given.flatMap(([key, value]) => (key === name ? [value] : []));
	if (names.length !== 1 || /[$`]/.test(names[0])) return "write the address of this gh api call out";
	if (all("header").some(header => /override/i.test(header)) || all("hostname").length)
		return "this gh api call is not allowed";
	const fields = all("field");
	const input = all("input").length > 0;
	const method = (all("method").at(-1) ?? (fields.length || input ? "POST" : "GET")).toUpperCase();
	const address = names[0].replace(/^\//, "").toLowerCase();
	if (address === "graphql") {
		const query = fields.find(field => field.startsWith("query="))?.slice("query=".length);
		// In single quotes the shell changes nothing in it.
		const literal = source.includes(`'${query}'`) || source.includes(`'query=${query}'`);
		return input ||
			!query ||
			!literal ||
			query.startsWith("@") ||
			!/^\s*(?:query\b|\{)/.test(query) ||
			/\bmutation\b/.test(query)
			? "gh api graphql may only read, with its query written out in single quotes"
			: undefined;
	}
	if (method === "GET") return;
	const replies = new RegExp(`^pulls/${number}/comments/\\d+/replies$`);
	const target = address.startsWith(`repos/${repo}/`) ? address.slice(`repos/${repo}/`.length) : "";
	return method === "POST" && (replies.test(target) || target === `issues/${number}/comments`)
		? undefined
		: "gh api may only read, and write comments on your own pull request";
}

function ghProblem(args: string[], source: string, { url }: Job): string | undefined {
	const [, repo, number] = /github\.com\/(.+)\/pull\/(\d+)$/.exec(url.toLowerCase())!;
	const [group, ...rest] = skipOptions(args, ["-R", "--repo"]);
	if (group === "api") return apiProblem(rest, source, repo, number);
	const [verb, ...words] = skipOptions(rest, ["-R", "--repo"]);
	if (!group || !verb || unreadable.test(group + verb)) return "this gh command cannot be read";
	const reads = ["view", "list", "status", "checks", "diff", "watch"];
	if (["pr", "run", "issue", "repo", "workflow", "release"].includes(group) && reads.includes(verb)) return;
	if (group === "pr" && verb === "comment") {
		const names: string[] = [];
		let named = "";
		for (let i = 0; i < words.length; i++) {
			if (/^(?:-R|--repo)$/.test(words[i])) named = words[++i] ?? "";
			else if (/^(?:-b|--body|-F|--body-file)$/.test(words[i])) i++;
			else if (!/^--body(?:-file)?=/.test(words[i])) names.push(words[i]);
		}
		const target = names[0]?.toLowerCase();
		if (names.length === 1 && (target === url.toLowerCase() || (target === number && named.toLowerCase() === repo)))
			return;
		return `you may only comment on ${url}, named by that address`;
	}
	return `gh ${group} ${verb} is not allowed. A person merges, approves, closes and deletes`;
}

/** Whether words of a git or gh command stand after a redirect, where the parser does not see them. */
async function hasCutOff(source: string): Promise<boolean> {
	const { matches } = await astMatch({
		source,
		lang: "bash",
		patterns: ["$COMMAND"],
		selector: "command",
		limit: source.length,
	});
	const bytes = Buffer.from(source);
	return matches.some(
		({ text, byteEnd }) => /\b(?:git|gh)\b/.test(text) && cutOff.test(bytes.toString("utf8", byteEnd)),
	);
}

async function shellProblem(source: string, job: Job, cwd: string): Promise<string | undefined> {
	const [{ commands: written }, { commands, hidden }, cut] = await Promise.all([
		parseShell(source),
		runCommands(source),
		hasCutOff(source),
	]);
	if (hidden) return "this command cannot be read. Write it out plainly";
	if (cut) return "put redirects after all the words of a git or gh command";
	if (variables.test(source)) return "variables that change git, gh or the commit hooks may not be set";
	if (/api\.github\.com/i.test(source)) return "use gh for GitHub, with a path and not a full address";
	for (const words of written) {
		const run = words.slice(words.findIndex(word => !isShellEnvironmentAssignment(word))).map(base);
		if (/[<>]/.test(run[0] ?? "")) return "put redirects after all the words of a command";
		const names = wrappers.has(run[0]) ? run : run.slice(0, 1);
		const bad = names.find(name => refused.has(name));
		if (bad) return `${bad} is not allowed`;
		if (names.some(name => shell.test(name)) && run.some(word => /^-[a-z]*c[a-z]*$/.test(word)))
			return "run the command itself, not through a shell";
		if (
			names.length > 1 &&
			(run.includes("-S") || (/^(?:xargs|find)$/.test(run[0]) && /\b(?:git|gh)\b/.test(run.join(" "))))
		)
			return "run git and gh with their words written out";
	}
	const moved = commands.some(({ name }) => /^(?:cd|pushd|popd)$/.test(name));
	const problem = ({ name, args }: RunCommand) =>
		name === "git" ? gitProblem(args, job, moved) : name === "gh" ? ghProblem(args, source, job) : undefined;
	const hiddenMove = commands.some(
		({ name, args }) => /^(?:pushd|popd)$/.test(name) || (name === "cd" && /^-|[$`]/.test(args[0] ?? "")),
	);
	let folder = cwd;
	for (const command of commands) {
		const found = problem(command);
		if (found) return found;
		const { name, args } = command;
		if (name === "cd") folder = path.resolve(folder, expandTilde(args[0] ?? "~"));
		if (name !== "git" || skipOptions(args, ["-C"])[0] !== "commit") continue;
		const places = args.slice(0, args.indexOf("commit")).filter(word => !word.startsWith("-"));
		if (hiddenMove || places.some(place => unreadable.test(place))) return "write out the folder of this commit";
		const target = places.reduce((at, place) => path.resolve(at, expandTilde(place)), folder);
		// A `cd` in a subshell does not move the commit, so the folder the call starts in counts too.
		for (const at of new Set([target, cwd])) {
			const secret = await stagedSecret(at);
			if (secret) return secretProblem(secret);
		}
	}
}

/** Keeps the pull request helper to its own pull request and branch. Other sessions are not touched. */
export function prHelperGuard(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent.name !== prHelper) return;
		const tool = event.toolName.toLowerCase();
		const input = event.input as Record<string, unknown>;
		const job = jobOf(ctx);
		let problem: string | undefined;
		if (!job) problem = "it was started without a pull request, a branch and a remote";
		else if (!tools.has(tool)) problem = `the tool ${tool} is not allowed`;
		else if (tool === "bash") {
			problem =
				typeof input.command === "string"
					? await shellProblem(input.command, job, ctx.cwd)
					: "this command cannot be read";
		} else if (tool === "edit" || tool === "write") {
			const targets = [
				...(event.getApprovalTargets?.() ?? []),
				...(typeof input.path === "string" ? [input.path] : []),
			];
			if (targets.some(target => /^[a-z][\w+.-]*:\/\/|(?:^|[\\/])\.git(?:[\\/]|$)/i.test(target)))
				problem = "only files of the project may be changed";
		}
		if (!problem) return;
		recordFired(agentDir, "pr-opened");
		return { block: true, reason: `Blocked for the pull request helper: ${problem}.` };
	});
}
