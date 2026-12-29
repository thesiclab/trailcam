import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { isRecord } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { YAML } from "bun";
import type { CustomToolContext } from "../../extensibility/custom-tools/types";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import { MCPManager } from "../../mcp/manager";
import { defaultGhHost } from "../../tools/gh-common";
import { github } from "../../utils/github";

export interface Remote {
	host: string;
	/** `owner/name` on GitHub. */
	slug: string;
}

/** A branch of a repository on this machine. */
export interface Place {
	root: string;
	remotes: Remote[];
	/** The repository in messages and in the record: `host/owner/name`, or its git folder when it has no remote. */
	repo: string;
	/** Undefined on a detached HEAD. */
	branch: string | undefined;
}

export type Answer = { is: "real" } | { is: "missing" | "failed"; why: string };
const missing = (why: string): Answer => ({ is: "missing", why });
const failed = (why: string): Answer => ({ is: "failed", why });

/** The host and path of a remote address, without any sign-in in it. */
export function parseRemote(url: string): Remote | undefined {
	const match =
		/^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(url) ??
		/^(?:[^@/:]+@)?([^/:]{2,}):(?!\/\/)\/?(.+?)(?:\.git)?\/?$/.exec(url);
	if (!match) return undefined;
	const host = match[1].toLowerCase().replace(/^(?:ssh|www)\.(?=github\.com$)/, "");
	// A host without a dot is an alias from the SSH settings; only gh's own host can stand for it.
	return { host: host.includes(".") ? host : defaultGhHost(), slug: match[2] };
}

/** One spelling per repository, however its address is written. */
export const repoName = ({ host, slug }: Remote) => `${host}/${slug.toLowerCase()}`;

/** The repository and branch at `dir`, which may not exist yet; undefined outside a git repository. */
export async function placeAt(dir: string, branch?: string): Promise<Place | undefined> {
	while (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	const repo = vcs.git(dir);
	if (!repo) return undefined;
	const { repoRoot, commonDir, gitDir } = repo.info();
	const names = await repo.remoteList();
	const first = ["origin", "upstream"].filter(name => names.includes(name));
	const remotes: Remote[] = [];
	for (const name of new Set([...first, ...names])) {
		// The address as stored: git's own rewriting (insteadOf) can point it at a gateway that is not GitHub.
		const url = await repo.configGet(`remote.${name}.url`);
		const remote = url ? parseRemote(url) : undefined;
		if (remote) remotes.push(remote);
	}
	return {
		root: repoRoot,
		remotes,
		repo: remotes[0] ? repoName(remotes[0]) : commonDir,
		branch: branch ?? (await repo.currentBranch()) ?? rebasedBranch(gitDir),
	};
}

/** A rebase works on a detached HEAD and keeps the branch's name in a file. */
function rebasedBranch(gitDir: string): string | undefined {
	for (const kind of ["rebase-merge", "rebase-apply"]) {
		try {
			return fs
				.readFileSync(path.join(gitDir, kind, "head-name"), "utf8")
				.trim()
				.replace("refs/heads/", "");
		} catch {
			// No rebase of this kind.
		}
	}
	return undefined;
}

/** The ids a branch name holds: `523` for GitHub, `ENG-123` for Linear. */
export function issueIds(branch: string): string[] {
	const ids: string[] = [];
	for (const [, word, number] of branch.matchAll(/(?<![a-z0-9.])(?:([a-z][a-z0-9]*)-)?#?(\d+)(?![a-z0-9.])/gi)) {
		const own = !word || /^(?:issues?|gh|fix|hotfix|bug|feat|feature|chore)$/i.test(word);
		ids.push(own ? number : `${word.toUpperCase()}-${number}`);
	}
	return ids;
}

/** Look one id up. Never throws: a lookup that did not work is `failed`. */
export async function lookUp(id: string, place: Place, ctx: ExtensionContext): Promise<Answer> {
	// Under the 30 seconds a tool_call handler has, after which the call would be blocked.
	const signal = AbortSignal.timeout(10_000);
	try {
		return await (/^\d/.test(id) ? inGitHub(id, place, signal) : inLinear(id, ctx, signal));
	} catch (error) {
		return failed(signal.aborted ? "no answer in time" : errorMessage(error).split("\n")[0].slice(0, 200));
	}
}

async function inGitHub(number: string, { root, remotes }: Place, signal: AbortSignal): Promise<Answer> {
	const api = (host: string, endpoint: string) => github.run(root, ["api", "--hostname", host, endpoint], signal);
	let no: Answer | undefined;
	let unknown: Answer | undefined;
	// A fork's issues are often in the repository it came from, so every remote may hold the issue.
	for (const { host, slug } of remotes) {
		if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) continue;
		const { exitCode, stdout, stderr } = await api(host, `repos/${slug}/issues/${number}`);
		if (exitCode === 0) {
			const issue: unknown = JSON.parse(stdout);
			if (!isRecord(issue) || typeof issue.number !== "number")
				unknown ??= failed("gh gave an answer without an issue");
			else if (issue.pull_request) no ??= missing(`#${number} in ${slug} is a pull request, not an issue`);
			else return { is: "real" };
		} else if (!/HTTP 4(?:04|10)/.test(stderr)) {
			unknown ??= failed(stderr.split("\n").at(-1)?.slice(0, 200) || `gh ended with code ${exitCode}`);
		} else if (/disabled/i.test(stderr)) {
			unknown ??= failed(`${slug} has no issues of its own`);
		} else if ((await api(host, `repos/${slug}`)).exitCode === 0) {
			no ??= missing(`${slug} has no issue #${number}`);
		} else {
			// GitHub also says "not found" for a repository this login may not see.
			unknown ??= failed(`gh cannot see ${slug} with this login`);
		}
	}
	return no ?? unknown ?? failed("this repository has no GitHub remote");
}

async function inLinear(id: string, ctx: ExtensionContext, signal: AbortSignal): Promise<Answer> {
	const manager = MCPManager.instance();
	const readers = () => manager?.getTools().filter(tool => tool.mcpToolName === "RetrieveEntities") ?? [];
	if (manager && !readers().length) {
		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		await Promise.race([manager.waitForPendingConnections(), promise]);
	}
	const tools = readers();
	if (!manager || !tools.length) return failed("Trailcam has no Linear connection");
	const context: CustomToolContext = {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		isIdle: () => ctx.isIdle(),
		hasQueuedMessages: () => ctx.hasPendingMessages(),
		abort: () => ctx.abort(),
	};
	const query = { entities: [{ type: "Issue", id }], selectByType: { Issue: { identifier: true } } };
	let problem: string | undefined;
	// One connection per Linear workspace.
	for (const tool of tools) {
		const { content, details, isError } = await tool.execute(`build-rules-${id}`, query, undefined, context, signal);
		const text = content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		if (isError || details?.isError) {
			problem = text.split("\n")[0].slice(0, 200) || "Linear refused the lookup";
			continue;
		}
		// Linear answers a made-up id normally, with an empty list.
		const answer: unknown = details?.structuredContent ?? YAML.parse(text);
		const entities = isRecord(answer) ? answer.entities : undefined;
		if (!Array.isArray(entities)) problem = "Linear gave an answer Trailcam cannot read";
		else if (entities.some(issue => isRecord(issue) && issue.identifier === id && issue.trashed !== true))
			return { is: "real" };
	}
	const away = manager.listServers().find(({ name, status }) => /linear/i.test(name) && status !== "connected");
	if (away) problem ??= `the connection ${away.name} is not connected`;
	return problem ? failed(problem) : missing(`Linear has no issue ${id}`);
}
