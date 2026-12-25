import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { hooksFilePath } from "./file";
import { type RunCommand, runCommands, skipOptions, unreadable } from "./shell";
import { shippedHook } from "./shipped";
import { recordFired } from "./state";

const name = "repo-delete-guard";

/** Text that would delete a repository if a shell ran it. */
const couldDelete = (source: string) =>
	/\brepo["'\s\\]+(?:-\S+\s+)*["']?delete\b/i.test(source) || (/\bDELETE\b/i.test(source) && /\brepos\//.test(source));

interface Deletion {
	/** Undefined when no repository is named, and unreadable or empty when it cannot be told. */
	owner?: string;
	what: string;
}

function apiDeletions(tool: string, args: string[], source: string): Deletion[] {
	const deletes = args.some((arg, index) => {
		const [, attached] = /^(?:-[A-Za-z]*X|--(?:method|request)(?:=|$))(.*)$/.exec(arg) ?? [];
		const verb = attached === "" ? (args[index + 1] ?? "") : (attached ?? "");
		return verb.toUpperCase() === "DELETE" || unreadable.test(verb);
	});
	if (!deletes) return [];
	const found: Deletion[] = [];
	let named = false;
	for (const arg of args) {
		const [, owner, repo, below] =
			/(?:api\.github\.com\/|^\/?)repos\/([^/\s?#]+)\/([^/\s?#]+)(\/[^\s?#]*)?/.exec(arg) ?? [];
		if (!owner) continue;
		named = true;
		// A path below the repository, such as a branch or a label, is not the repository.
		if (!below?.replaceAll("/", "")) found.push({ owner, what: `${tool} DELETE repos/${owner}/${repo}` });
	}
	const hidden = (arg: string) =>
		unreadable.test(arg) &&
		(arg.includes("repos") || (/^\$(?:\w+|\{\w+\})?$/.test(arg) && source.includes("repos/")));
	if (!named && args.some(hidden)) found.push({ owner: "", what: `${tool} DELETE on a path that cannot be read` });
	return found;
}

function deletions({ name: tool, args }: RunCommand, source: string): Deletion[] {
	if (tool === "curl" || tool === "wget") return apiDeletions(tool, args, source);
	if (tool !== "gh") return [];
	const [group = "", ...rest] = skipOptions(args, ["-R", "--repo"]);
	if (group === "api") return apiDeletions("gh api", rest, source);
	const [verb = "", ...operands] = skipOptions(rest, ["-R", "--repo"]);
	const what = `gh ${[group, verb, ...operands].join(" ")}`;
	if (unreadable.test(group)) return rest.includes("delete") || couldDelete(source) ? [{ owner: "", what }] : [];
	if (group !== "repo" || operands.includes("--help") || operands.includes("-h")) return [];
	if (unreadable.test(verb)) return [{ owner: "", what }];
	if (verb !== "delete") return [];
	const target = operands.find(arg => !arg.startsWith("-"));
	if (target === undefined) return [{ what }];
	const owner = /github\.com[:/]+([^/\s]+)\/[^/\s]+/.exec(target)?.[1] ?? /^([^/\s]+)\/[^/\s]+$/.exec(target)?.[1];
	return [{ owner: owner ?? "", what }];
}

/** Why `command` may not run, or undefined when it deletes no repository outside the `allow`ed accounts. */
export async function repoDeleteProblem(command: string, allow: readonly string[]): Promise<string | undefined> {
	if (!/delete/i.test(command)) return undefined;
	const { commands, hidden } = await runCommands(command);
	const problems = commands
		.flatMap(run => deletions(run, command))
		.flatMap(({ owner, what }) => {
			if (owner === undefined) return [`${what} names no repository, so it would delete the one the shell is in`];
			if (!owner || unreadable.test(owner)) return [`${what}: the owner cannot be read; write it as OWNER/REPO`];
			return allow.includes(owner.toLowerCase()) ? [] : [`${what}: the account ${owner} is not allowed`];
		});
	if (!problems.length && hidden && couldDelete(command)) problems.push("part of the command cannot be read");
	return problems.length ? problems.join("; ") : undefined;
}

/** Blocks shell commands that delete a GitHub repository, except in the accounts the person allows. */
export function repoDeleteGuard(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async event => {
		if (event.toolName !== "bash") return;
		const { command } = event.input;
		if (typeof command !== "string") return;
		const { on, settings } = shippedHook(agentDir, name);
		if (!on) return;
		const allow = Array.isArray(settings.allow) ? settings.allow.map(account => String(account).toLowerCase()) : [];
		const problem = await repoDeleteProblem(command, allow);
		if (!problem) return;
		recordFired(agentDir, name);
		return {
			block: true,
			reason: `Blocked: this command can delete a GitHub repository (${problem}). Only the person allows an account, in the allow list of ${name} in ${hooksFilePath(agentDir)}.`,
		};
	});
}
