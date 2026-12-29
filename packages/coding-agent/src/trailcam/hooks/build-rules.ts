import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { astMatch } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { logger } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "../../extensibility/extensions/types";
import { STOP_HOOK_MESSAGE_TYPE } from "../../session/transcript/messages";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../task/types";
import { isShellEnvironmentAssignment, tokenizeShellSegments } from "../../tools/shell-tokenize";
import { github } from "../../utils/github";
import { visibleText } from "../essence/transcript";
import { type Answer, issueIds, lookUp, parseRemote, type Place, placeAt, repoName } from "./build-rules-issue";
import {
	branchKey,
	type BranchRecords,
	needsReview,
	readRecords,
	recordEdit,
	recordReading,
	recordReviewEnd,
} from "./build-rules-record";
import { handedOver } from "./build-rules-reply";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "build-rules";
/** How long a lookup that did not work is left alone. */
const retryMs = 60_000;

const isReviewer = (agent: string) => /(?:^|[-_])reviewer$/i.test(agent);
const isDocs = (file: string) =>
	/\.(?:md|mdx|markdown|rst|adoc)$/i.test(file) || /(?:^|[\\/])docs?[\\/].*\.(?:png|jpe?g|gif|svg|webp)$/i.test(file);

interface GitCommand {
	/** Undefined when only the shell knows it, as in `cd "$DIR"`. */
	dir: string | undefined;
	/** The branch an earlier part of the same command switched to. */
	branch?: string;
	program: "git" | "gh";
	args: string[];
}

function folder(from: string | undefined, to: string): string | undefined {
	const target = to.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, os.homedir());
	if (/[$`*]/.test(target) || target === "-") return undefined;
	return path.isAbsolute(target) ? target : from && path.resolve(from, target);
}

async function isBranchAt(dir: string, ref: string): Promise<boolean> {
	const repo = fs.existsSync(dir) ? vcs.git(dir) : undefined;
	return (
		!!repo && ((await repo.refExists(`refs/heads/${ref}`)) || (await repo.refExists(`refs/remotes/origin/${ref}`)))
	);
}

/** The git and gh commands of a shell command, each with the folder it runs in. */
async function gitCommands(source: string, cwd: string): Promise<GitCommand[]> {
	if (!/\b(?:git|gh)\b/.test(source)) return [];
	// Parsed, so that text in a heredoc, a comment or quotes is not taken for a command.
	const { matches } = await astMatch({
		source,
		lang: "bash",
		limit: source.length,
		patterns: ["$COMMAND $$$"],
		selector: "command",
	});
	const found: GitCommand[] = [];
	const switched = new Map<string | undefined, string>();
	let dir: string | undefined = cwd;
	for (const { text } of matches.sort((a, b) => a.byteStart - b.byteStart)) {
		const words = tokenizeShellSegments(text)[0] ?? [];
		while (words[0] && (isShellEnvironmentAssignment(words[0]) || /^(?:command|env|sudo|time|nohup)$/.test(words[0])))
			words.shift();
		const program = path.basename(words.shift() ?? "");
		if (program === "cd" || program === "pushd") dir = folder(dir, words[0] ?? "~");
		if (program !== "git" && program !== "gh") continue;
		let at = dir;
		while (program === "git" && words[0]?.startsWith("-")) {
			const option = words.shift();
			if (option === "-C") at = folder(at, words.shift() ?? ".");
			else if (option === "-c" || option === "--git-dir" || option === "--work-tree") words.shift();
		}
		if (program === "git" && (words[0] === "switch" || words[0] === "checkout")) {
			const flag = words.findIndex(word => /^(?:-[bBcC]|--create|--force-create|--orphan)$/.test(word));
			const to = words[flag > 0 ? flag + 1 : 1];
			// `git checkout name` can also restore a file.
			if (to && !to.startsWith("-") && (flag > 0 || words[0] === "switch" || (at && (await isBranchAt(at, to)))))
				switched.set(at, to);
		}
		found.push({ dir: at, branch: switched.get(at), program, args: words });
	}
	return found;
}

/** What a reviewer reads with one command: a branch at a folder, or a pull request. */
type Reading = { dir: string; branch?: string; ref?: string } | { pull: string; repo?: string; dir: string };

function readingOf({ dir, branch, program, args }: GitCommand): Reading | undefined {
	if (!dir) return undefined;
	if (program === "gh") {
		if (args[0] !== "pr" || args[1] !== "diff") return undefined;
		const flag = args.findIndex(arg => arg === "-R" || arg === "--repo");
		const repo = flag > 0 ? args[flag + 1] : args.find(arg => arg.startsWith("--repo="))?.slice(7);
		const pull = args.slice(2).find((arg, index) => !arg.startsWith("-") && index + 2 !== flag + 1);
		return pull ? { pull, repo, dir } : { dir, branch };
	}
	if (args[0] !== "diff" && args[0] !== "show") return undefined;
	// `git diff main...523-login` reads that branch, whatever is checked out.
	const paths = args.indexOf("--");
	const revisions = args.slice(1, paths < 0 ? undefined : paths).filter(arg => !arg.startsWith("-"));
	const range = revisions.map(arg => /\.\.\.?(.+)$/.exec(arg)?.[1]).find(Boolean);
	const ref = range ?? revisions[args[0] === "show" ? 0 : 1];
	return { dir, branch, ref: ref?.replace(/^origin\//, "") };
}

interface Act {
	edits: { place: Place; files: string[] }[];
	commits: { dir: string; head: string | undefined }[];
	readings: Reading[];
}

/** A real issue before a build, and a separate review before it ships. */
export function buildRules(pi: ExtensionAPI, agentDir: string): void {
	const isOn = () => shippedHookOn(agentDir, name);
	/** Lookups of this session, each good until a time: a real issue stays, a failed lookup is tried again. */
	const asked = new Map<string, { answer: Promise<Answer>; until: number }>();
	const reported = new WeakSet<Answer>();
	const acts = new Map<string, Act>();
	/** A session that is not saved has no file to be known by. */
	const unsaved = `unsaved:${process.pid}`;
	const sessionOf = (ctx: ExtensionContext) => ctx.sessionManager.getSessionFile() ?? unsaved;
	const readerOf = (agent: string, file: string | undefined) => file ?? `${process.pid}:${agent}`;
	let lastEdit = "";
	/** The repository of the last `commit.draft()` in eval, which a later cell can commit. */
	let draftRepo: string | undefined;
	/** Branches a reply was sent back for since the person's last message. */
	const sentBack = new Set<string>();

	function ask(id: string, place: Place, ctx: ExtensionContext): Promise<Answer> {
		const key = `${place.repo} ${id}`;
		const known = asked.get(key);
		if (known && Date.now() < known.until) return known.answer;
		const entry = { answer: lookUp(id, place, ctx), until: Infinity };
		asked.set(key, entry);
		void entry.answer.then(({ is }) => {
			if (is !== "real") entry.until = is === "failed" ? Date.now() + retryMs : 0;
		});
		return entry.answer;
	}

	/** Why work on this branch must stop, or what could not be checked. */
	async function checkIssue(place: Place, ctx: ExtensionContext): Promise<{ stop?: string; note?: string }> {
		const { branch, repo } = place;
		const fix =
			"Open an issue first, or find the one this work belongs to. Then work on a branch that starts with its id, such as `git switch -c 523-short-name` for GitHub or `eng-123-short-name` for Linear; your changes come along.";
		if (!branch) return { stop: `${repo} is not on a branch, so no issue is named. ${fix}` };
		const ids = issueIds(branch).slice(0, 2);
		if (!ids.length) return { stop: `the branch ${branch} of ${repo} does not name an issue. ${fix}` };
		const problems: string[] = [];
		let unknown: Answer | undefined;
		for (const id of ids) {
			const answer = await ask(id, place, ctx);
			if (answer.is === "real") return {};
			// The second id of `523-part-2` does not excuse a first one that is made up.
			if (answer.is === "failed" && !problems.length) unknown = answer;
			problems.push(answer.is === "failed" ? `${id}: ${answer.why}` : answer.why);
		}
		if (!unknown) return { stop: `the branch ${branch} names no real issue: ${problems.join("; ")}. ${fix}` };
		if (reported.has(unknown)) return {};
		reported.add(unknown);
		return {
			note: `build-rules: the issue of branch ${branch} was NOT checked (${problems.join("; ")}). The work may go on, but do not call the issue confirmed. Trailcam tries again later.`,
		};
	}

	async function before(event: ToolCallEvent, ctx: ExtensionContext) {
		const tool = event.toolName.toLowerCase();
		const input = event.input as Record<string, unknown>;
		const act: Act = { edits: [], commits: [], readings: [] };
		const places: Place[] = [];
		const notes: string[] = [];
		const reviewer = ctx.agent.kind === "sub" && isReviewer(ctx.agent.name);

		async function commitAt(dir: string | undefined, branch?: string) {
			if (!dir || !fs.existsSync(dir)) {
				notes.push(
					"build-rules: this commit was NOT checked, because its folder is not known before the command runs.",
				);
				return;
			}
			const place = await placeAt(dir, branch);
			if (!place) return;
			places.push(place);
			act.commits.push({ dir, head: (await vcs.git(place.root)?.headSha()) ?? undefined });
		}

		if (tool === "edit" || tool === "write" || tool === "ast_edit") {
			const named = [input.path, ...(Array.isArray(input.paths) ? input.paths : [])];
			const targets = event.getApprovalTargets?.() ?? named.filter(target => typeof target === "string");
			for (const target of targets) {
				if (/^[a-z][\w+-]*:\/\//i.test(target)) continue;
				const file = path.resolve(ctx.cwd, target);
				const place = await placeAt(path.dirname(file));
				if (!place) continue;
				const known = act.edits.find(edit => edit.place.root === place.root);
				if (known) known.files.push(file);
				else {
					act.edits.push({ place, files: [file] });
					places.push(place);
				}
			}
		} else if (tool === "bash" && typeof input.command === "string") {
			for (const command of await gitCommands(input.command, ctx.cwd)) {
				if (command.program === "git" && command.args[0] === "commit") await commitAt(command.dir, command.branch);
				const reading = reviewer && readingOf(command);
				if (reading) act.readings.push(reading);
			}
		} else if (tool === "eval" && typeof input.code === "string") {
			if (/\bcommit\.draft\s*\(/.test(input.code))
				draftRepo = /\brepo["']?\s*[=:]\s*["'`]([^"'`]+)["'`]/.exec(input.code)?.[1];
			if (/\.commit\s*\(\s*[^)\s]/.test(input.code)) await commitAt(folder(ctx.cwd, draftRepo ?? "."));
		} else if (reviewer && tool === "read" && typeof input.path === "string") {
			const pull = /^pr:\/\/(?:([\w.-]+\/[\w.-]+)\/)?(\d+)\/diff/.exec(input.path);
			if (pull) act.readings.push({ pull: pull[2], repo: pull[1], dir: ctx.cwd });
			else if (/^git:\/\/(?:diff|commit)\b/.test(input.path)) act.readings.push({ dir: ctx.cwd });
		}

		for (const { stop, note } of await Promise.all(places.map(place => checkIssue(place, ctx)))) {
			if (stop) {
				recordFired(agentDir, name);
				return { block: true, reason: `Stopped by build-rules: ${stop}` };
			}
			if (note) notes.push(note);
		}
		if (act.edits.length || act.commits.length || act.readings.length) acts.set(event.toolCallId, act);
		if (!notes.length) return undefined;
		ctx.ui.notify(notes.join("\n"), "warning");
		return { additionalContext: notes.join("\n") };
	}

	function edited(ctx: ExtensionContext, { repo, branch }: Place, code: boolean) {
		if (!branch) return;
		const key = branchKey(repo, branch);
		// The file is written when something changes, not at every edit.
		const edit = `${sessionOf(ctx)} ${key} ${code}`;
		if (lastEdit === edit) return;
		recordEdit(agentDir, key, ctx.agent.id, sessionOf(ctx), code);
		lastEdit = edit;
	}

	async function after(act: Act, ctx: ExtensionContext) {
		for (const { place, files } of act.edits)
			edited(
				ctx,
				place,
				files.some(file => !isDocs(path.relative(place.root, file))),
			);
		for (const { dir, head } of act.commits) {
			const place = await placeAt(dir);
			const repo = place && vcs.git(place.root);
			const now = await repo?.headSha();
			if (!place || !repo || !now || now === head) continue;
			const files = head ? await repo.changedFiles({ base: head, head: now }) : undefined;
			edited(ctx, place, !files || files.some(file => !isDocs(file)));
		}
		for (const reading of act.readings) {
			const key = await branchRead(reading);
			const { id } = ctx.agent;
			if (key) recordReading(agentDir, key, id, readerOf(id, ctx.sessionManager.getSessionFile()));
		}
	}

	async function branchRead(reading: Reading): Promise<string | undefined> {
		if (!("pull" in reading)) {
			const { dir, ref } = reading;
			const place = await placeAt(dir, ref && (await isBranchAt(dir, ref)) ? ref : reading.branch);
			return place?.branch && branchKey(place.repo, place.branch);
		}
		const { pull, repo, dir } = reading;
		const fields = "headRefName,headRepository,headRepositoryOwner,url";
		const view = await github.json<{
			headRefName: string;
			headRepository?: { name?: string } | null;
			headRepositoryOwner?: { login?: string } | null;
			url: string;
		}>(dir, ["pr", "view", pull, ...(repo ? ["--repo", repo] : []), "--json", fields], AbortSignal.timeout(10_000));
		const remote = parseRemote(view.url.replace(/\/pull\/\d+$/, ""));
		if (!remote) return undefined;
		// A pull request from a fork is on the fork's branch.
		const owner = view.headRepositoryOwner?.login;
		const fork = view.headRepository?.name;
		if (owner && fork) remote.slug = `${owner}/${fork}`;
		return branchKey(repoName(remote), view.headRefName);
	}

	pi.on("tool_call", async (event, ctx) => {
		if (!isOn()) return;
		try {
			return await before(event, ctx);
		} catch (error) {
			logger.warn("build-rules could not check a tool call", { error: errorMessage(error) });
			return { additionalContext: `build-rules: this was NOT checked (${errorMessage(error)}).` };
		}
	});
	pi.on("tool_result", async (event, ctx) => {
		const act = acts.get(event.toolCallId);
		acts.delete(event.toolCallId);
		if (!act || event.isError) return;
		try {
			await after(act, ctx);
		} catch (error) {
			logger.warn("build-rules could not record who worked on a branch", { error: errorMessage(error) });
		}
	});

	// Trailcam announces how each started agent's run ended to the session that started it.
	const stopListening = pi.events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
		const { id, agent, status, sessionFile } = data as SubagentLifecyclePayload;
		if (status === "started" || !isReviewer(agent) || !isOn()) return;
		recordReviewEnd(agentDir, id, readerOf(id, sessionFile), status === "completed");
	});
	pi.on("session_shutdown", () => void stopListening());

	pi.on("input", event => {
		if (event.source !== "extension") sentBack.clear();
	});
	// Not session_stop: that one skips a reply given while a started agent is still at work.
	pi.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || (event.willContinue && !event.awaitingAsyncWork) || !isOn()) return;
		const last = event.messages.findLast(message => message.role === "assistant");
		if (!last || last.stopReason === "aborted" || last.stopReason === "error") return;
		const reply = visibleText(last.content)
			.map(part => part.text)
			.join("\n");
		try {
			const handed = handedOver(reply);
			if (!handed.length) return;
			const records = readRecords(agentDir);
			const place = await placeAt(ctx.cwd);
			const here = place?.branch && branchKey(place.repo, place.branch);
			for (const { what, near } of handed) {
				const open = shippedBranches(records, sessionOf(ctx), here, [near, reply]).filter(
					key => !sentBack.has(key) && needsReview(records[key]),
				);
				if (!open.length) continue;
				for (const key of open) sentBack.add(key);
				recordFired(agentDir, name);
				const answer =
					ctx.mode === "print"
						? "Only your last reply is printed, so write the whole reply again, with how the review ended and what changed."
						: "Your reply stays in the chat, so do not write it again: say how the review ended and what changed.";
				pi.sendMessage(
					{
						customType: STOP_HOOK_MESSAGE_TYPE,
						content: `Sent back by build-rules: this reply ${what}, but no reviewer that did not edit ${open.join(" and ")} has finished a review of it. Start an agent of type reviewer on that branch and fix what it finds. If the reply is not about that branch, or the person already chose to go without a review, skip the review and say so. ${answer}`,
						display: true,
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
				return;
			}
		} catch (error) {
			ctx.ui.notify(`build-rules: the review was NOT checked (${errorMessage(error)}).`, "warning");
		}
	});
}

/** The branches a reply is about: those it names, else the one this session and its agents edited last, else `here`. */
function shippedBranches(records: BranchRecords, session: string, here: string | undefined, texts: string[]): string[] {
	const started = `${session.replace(/\.jsonl$/, "")}${path.sep}`;
	const own: { key: string; at: number }[] = [];
	for (const [key, { sessions }] of Object.entries(records)) {
		const times = Object.entries(sessions).flatMap(([file, at]) =>
			file === session || file.startsWith(started) ? [at] : [],
		);
		if (times.length) own.push({ key, at: Math.max(...times) });
	}
	const has = (text: string, word: string) =>
		new RegExp(`(?<![\\w-])${RegExp.escape(word)}(?![\\w-])`, "i").test(text);
	const branchOf = (key: string) => key.slice(key.indexOf("#") + 1);
	for (const text of texts) {
		const named = own.filter(
			({ key }) =>
				has(text, branchOf(key)) || issueIds(branchOf(key)).some(id => has(text, /^\d/.test(id) ? `#${id}` : id)),
		);
		if (named.length) return named.map(({ key }) => key);
		const others = Object.keys(records).filter(key => has(text, branchOf(key)));
		if (others.length) return others;
	}
	const last = own.sort((a, b) => b.at - a.at)[0];
	if (last) return [last.key];
	return here && records[here] ? [here] : [];
}
