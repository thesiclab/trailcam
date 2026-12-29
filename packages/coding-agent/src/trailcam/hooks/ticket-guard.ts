import type { VcsGitRepo } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { isRecord, logger } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import type { ExtensionAPI, ToolCallEvent } from "../../extensibility/extensions/types";
import { askUser } from "./ask";
import { editUserHooks, readSwitch } from "./file";
import { type PullRequestCall, pullRequestCommands } from "./pull-request-commands";
import { shippedHook } from "./shipped";
import { recordFired } from "./state";

const hook = "ticket-guard";
type Rule = "required" | "no";

/** Words that look like a Linear or Jira id with a number behind them, such as UTF-8 and SHA-256. */
const notTickets = new Set(
	(
		"AES AMD ARM BASE COVID CP CRC CVE CWE EC ECMA ED ES FP GMT GPT HMAC HTTP IEEE INT IPV ISO LATIN MD MP PEP PKCS " +
		"RFC RSA SHA SSL TLS USB UTC UTF WCAG WIN WINDOWS X86"
	).split(" "),
);
/** Words that often stand before a number in a branch name in lower case, such as release-3 and fix-2. */
const branchWords =
	/(?<![a-z0-9])(?:build|bump|chore|day|docs|feat|feature|fix|hotfix|issue|node|part|patch|phase|pr|python|release|step|test|try|update|v|version|week|wip)-(?=\d)/g;
const githubIssue =
	/(?<![\w&#/.-])(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*(?!\w)|https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/issues\/[1-9]\d*/;
const trackerId = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9})-[1-9]\d{0,5}(?![A-Za-z0-9]|\.\d)/g;

/** The ticket a text names: a GitHub issue, or a Linear or Jira id. */
export function findTicket(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const issue = githubIssue.exec(text);
	if (issue) return issue[0];
	for (const [id, prefix] of text.matchAll(trackerId)) if (!notTickets.has(prefix)) return id;
	return undefined;
}

/** Linear writes ids in branch names in lower case, as in `name/eng-123-login`. */
const branchTicket = (branch: string | undefined) =>
	findTicket(branch) ?? findTicket(branch?.replace(branchWords, "").toUpperCase());

/** `owner/name` in lower case, from that form or from an https, ssh or scp-like address. */
export function repoName(address: string): string | undefined {
	if (/^(?:[/.~]|file:)/.test(address)) return undefined;
	const repo = /(?:^|[/:])([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/pull\/.*)?\/*$/.exec(address.trim());
	return repo?.[1].toLowerCase();
}

/** The repo `gh` would pick in a folder, from the addresses as git stores them, before git's own rewriting. */
async function storedRepo(repository: VcsGitRepo): Promise<string | undefined> {
	const names = await repository.remoteList();
	let chosen = ["upstream", "github", "origin"].find(name => names.includes(name)) ?? names[0];
	for (const name of names) {
		const resolved = await repository.configGet(`remote.${name}.gh-resolved`);
		if (resolved && resolved !== "base") return repoName(resolved);
		if (resolved) chosen = name;
	}
	const address = chosen && (await repository.configGet(`remote.${chosen}.url`));
	return address ? repoName(address) : undefined;
}

function rules(settings: Record<string, unknown>): Map<string, Rule> {
	const repos = isRecord(settings.repos) ? Object.entries(settings.repos) : [];
	return new Map(
		repos.map(([repo, rule]) => [
			repo.toLowerCase(),
			readSwitch(rule) === false || rule === "no" ? "no" : "required",
		]),
	);
}

function ruleFor(settings: Record<string, unknown>, repo: string): Rule | undefined {
	const known = rules(settings);
	return known.get(repo) ?? known.get(`${repo.split("/")[0]}/*`);
}

/** The questions that are open or wait their turn. An answer can settle the ones behind it. */
const waiting = new Set<{ repo: string; settled: AbortController }>();

async function askRule(agentDir: string, repo: string): Promise<Rule | undefined> {
	if (readSwitch(shippedHook(agentDir, hook).settings.ask) === false) return undefined;
	const owner = `${repo.split("/")[0]}/*`;
	const options = ["Yes, in this repo", `Yes, in all of ${owner.slice(0, -2)}'s repos`, "No", "Never ask again"];
	const question = { repo, settled: new AbortController() };
	waiting.add(question);
	let answer: string | undefined;
	try {
		answer = await askUser(`${repo}: should pull requests here need a ticket?`, options, question.settled.signal);
	} finally {
		waiting.delete(question);
	}
	const choice = options.indexOf(answer ?? "");
	if (choice < 0) return ruleFor(shippedHook(agentDir, hook).settings, repo);
	recordFired(agentDir, hook);
	const rule = choice < 2 ? "required" : "no";
	try {
		await editUserHooks(agentDir, file => {
			const current = file.trailcam[hook];
			const saved: Record<string, unknown> = isRecord(current)
				? current
				: current === undefined
					? {}
					: { switch: current };
			file.trailcam[hook] = saved;
			if (choice === 3) saved.ask = "off";
			else saved.repos = { ...(isRecord(saved.repos) ? saved.repos : {}), [choice === 1 ? owner : repo]: rule };
		});
		const { settings } = shippedHook(agentDir, hook);
		for (const other of waiting) if (choice === 3 || ruleFor(settings, other.repo)) other.settled.abort();
	} catch (error) {
		logger.warn("Could not save the answer about tickets", { repo, error: errorMessage(error) });
	}
	return rule;
}

/** The title, body and branch of the pull request a merge names, found by `gh` the way the merge itself will. */
async function readPullRequest(
	{ target, repo, cwd }: PullRequestCall,
	env: NodeJS.ProcessEnv | undefined,
): Promise<string[] | undefined> {
	if (!env) return undefined;
	const args = [...(target ? [target] : []), ...(repo ? ["-R", repo] : [])];
	try {
		const child = Bun.spawn(["gh", "pr", "view", ...args, "--json", "title,body,headRefName"], {
			cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: 20_000,
		});
		const [text, status] = await Promise.all([child.stdout.text(), child.exited]);
		if (status !== 0) return undefined;
		const { title, body, headRefName } = JSON.parse(text) as Record<string, string | undefined>;
		return [title ?? "", body ?? "", headRefName ?? ""];
	} catch {
		return undefined;
	}
}

const howTo =
	"Find the real ticket, or create it, and name it in the body: a GitHub issue (#123) or a Linear or Jira id (ABC-123). If the person wants no tickets here, they change ticket-guard in hooks.yml.";

/** Why a pull request may not be opened or merged, or undefined when it may. */
async function refusal(
	agentDir: string,
	call: PullRequestCall,
	env: NodeJS.ProcessEnv | undefined,
): Promise<string | undefined> {
	const repository = call.cwd ? vcs.git(call.cwd) : null;
	const named = call.verb === "merge" && call.target?.includes("/pull/") ? call.target : call.repo;
	const repo = named !== undefined ? repoName(named) : repository ? await storedRepo(repository) : undefined;
	const { settings } = shippedHook(agentDir, hook);
	if (!repo) {
		return [...rules(settings).values()].includes("required")
			? "Trailcam cannot tell which repo this pull request is for, so its ticket could not be checked. Name the repo with -R owner/name."
			: undefined;
	}
	if ((ruleFor(settings, repo) ?? (await askRule(agentDir, repo))) !== "required") return undefined;

	if (call.verb === "merge") {
		const texts = await readPullRequest(call, env);
		if (!texts) {
			return `the pull request in ${repo} could not be read with gh, so its ticket could not be checked. Check its number and \`gh auth status\`, then try again.`;
		}
		const [title, body, branch] = texts;
		if (findTicket(title) ?? findTicket(body) ?? branchTicket(branch)) return undefined;
		return `this pull request in ${repo} names no ticket. ${howTo}`;
	}

	const inTitle = findTicket(call.title);
	if (inTitle && settings["in-title"] === "refuse") {
		return `the title names a ticket (${inTitle}). Take it out of the title and name it in the body.`;
	}
	const branch = call.head ?? (await repository?.currentBranch()) ?? undefined;
	if (inTitle ?? findTicket(call.body) ?? branchTicket(branch)) return undefined;
	if (call.bodyFile) {
		const file = Bun.file(call.bodyFile);
		if (!(await file.exists()))
			return `the body file ${call.bodyFile} cannot be read, so its ticket could not be checked.`;
		if (findTicket(await file.text())) return undefined;
	}
	return `a pull request in ${repo} needs a ticket, and none was found in its title, body or branch name. ${howTo}`;
}

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : undefined);

async function pullRequestCalls(event: ToolCallEvent, cwd: string): Promise<PullRequestCall[]> {
	const tool = event.toolName.toLowerCase();
	const input = event.input as Record<string, unknown>;
	if (tool === "bash") return typeof input.command === "string" ? pullRequestCommands(input.command, cwd) : [];
	const verb = /(?:^|_)(create|merge)_pull_request$/.exec(tool)?.[1] as PullRequestCall["verb"] | undefined;
	if (!verb) return [];
	const [owner, name] = [text(input.owner), text(input.repo)];
	return [
		{
			verb,
			repo: owner && name && `${owner}/${name}`,
			title: text(input.title),
			body: text(input.body),
			head: text(input.head),
			target: text(input.pullNumber ?? input.pull_number),
		},
	];
}

/** Checks that a pull request names a ticket, in the repos where the user wants one. `env` is what `gh` runs with. */
export function ticketGuard(pi: ExtensionAPI, agentDir: string, env: NodeJS.ProcessEnv | undefined): void {
	pi.on("tool_call", async (event, ctx) => {
		if (!shippedHook(agentDir, hook).on) return;
		for (const call of await pullRequestCalls(event, ctx.cwd)) {
			const reason = await refusal(agentDir, call, env);
			if (!reason) continue;
			recordFired(agentDir, hook);
			return { block: true, reason: `Blocked: ${reason}` };
		}
	});
}
