import { isRecord, logger, untilAborted } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import type { SessionEntry } from "../../session/session-entries";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../../session/async-job-delivery";
import { github } from "../../utils/github";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "second-review";
/** For all lookups of one call together. */
const lookupMs = 8000;

const isReviewer = (agent: unknown) => typeof agent === "string" && /(?:^|-)reviewer$/.test(agent);
const str = (value: unknown) => (typeof value === "string" ? value : "");
const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

const repoName = String.raw`(?<![\w./-])[\w-]+\/\.?[\w-]+(?:\.[\w-]+)*(?![\w/-]|\.\w)`;
const pull = String.raw`(?:PRs?|pull requests?)`;
const ghCommand = new RegExp(String.raw`\bgh pr \w+ (\d+)\b[^\n;|]*?\s(?:-R|--repo)[ =](${repoName})`, "gi");
const numberThenRepo = new RegExp(
	String.raw`(?<![\w/-])#(\d+)\s+(?:in|of|from|at)\s+(?:the\s+)?(?:repo(?:sitory)?\s+)?(${repoName})(?!#)`,
	"gi",
);
const repoThenNumber = new RegExp(String.raw`(${repoName}),?\s+(?:${pull}:?\s+)?#(\d+)\b`, "gi");
/** `owner/name#12`, or `#12` alone, with the word before it; or a repository named on its own. */
const mention = new RegExp(
	String.raw`(?:\b(${pull}|issues?|closes|fixes|refs|resolves):?\s+)?(?:(${repoName})|(?<![\w/-]))#(\d+)\b|\brepo(?:sitory)?:?\s+(${repoName})(?!#)`,
	"gi",
);
/** Words that make the pull request after them background, as in "built on #1". */
const background =
	/\b(?:on|onto|to|top of|after|before|since|until|with|without|than|from|like|by|base|follows|needs|see|not|except|extends|replaces|supersedes)\s+(?:the\s+)?$|\bfix(?:es)? (?:for|of)\b[^\n]*$/i;
/** What a sentence says before the pull request it asks to review, as in "Round 2 of #1". */
const asks = /^\W*$|\b(?:re-?)?(?:review|check|verify|audit|look|read)|\b(?:round|more|target|repo|repository)\b/i;

/** The text with every pull request that names its repository written as `owner/name#12`, and without asides. */
function normalize(text: string): string {
	return text
		.replace(/[`[\]]|\*\*/g, "")
		.replace(/\((?!https?:)[^()]*\)/g, "")
		.replace(
			/(?:https?:\/\/)?(?:www\.)?github\.com\/([\w-]+\/[\w.-]*[\w-])(?:\/pull\/(\d+)[\w/#-]*)?/gi,
			(_, repo, number) => (number ? `${repo}#${number}` : repo),
		)
		.replace(ghCommand, "$2#$1")
		.replace(new RegExp(String.raw`\b(${pull}|issues?)\s+(\d+)\b`, "gi"), "$1 #$2")
		.replace(numberThenRepo, "$2#$1")
		.replace(repoThenNumber, "$1#$2");
}

/** The repository a text is about, when it names only one. */
function onlyRepo(text: string): string {
	const repos = new Set<string>();
	for (const [, kind = "", repo, , alone] of normalize(text).matchAll(mention)) {
		const named = alone ?? (/^(?:PR|pull|$)/i.test(kind) ? repo : undefined);
		if (named) repos.add(named.toLowerCase());
	}
	return repos.size === 1 ? [...repos][0] : "";
}

/**
 * The pull requests a text asks to review, as `owner/name#12`: the first one it names and those listed with it. Any
 * other is background. One whose repository is not known is `#12`.
 */
function underReview(text: string, about: string): string[] {
	const plain = normalize(text);
	const found = new Set<string>();
	const aside = new Set<string>();
	let repo = onlyRepo(about);
	let end = 0;
	let listed = false;
	let last: { taken: boolean; issue: boolean } | undefined;
	for (const match of plain.matchAll(mention)) {
		const [whole, kind = "", ownRepo, number, alone] = match;
		if (alone) {
			repo = alone.toLowerCase();
			continue;
		}
		const gap = plain.slice(end, match.index);
		const joined = last !== undefined && /(?:[,&+]|\band)\s*$/i.test(gap) && !/[.;:]\s|\n/.test(gap);
		if (/^(?!PR|pull)./i.test(kind) || (!kind && joined && last?.issue)) {
			end = match.index + whole.length;
			last = { taken: last?.taken ?? false, issue: true };
			continue;
		}
		if (ownRepo) repo = ownRepo.toLowerCase();
		const pr = `${repo}#${number}`;
		const item = /(?:^|\n)[ \t]*(?:[-*•]|\d+[.)])[ \t]+$/.test(gap);
		let taken: boolean;
		if (found.size) {
			if (/\n\s*\n|\n#+ /.test(gap)) break;
			taken = (listed && item) || (joined && last!.taken);
		} else {
			// "After #1 and #2, review #3": the second belongs to the first.
			const lead = plain
				.slice(0, match.index)
				.split(/[.:;!?]\s|\n/)
				.at(-1)!;
			// "Review the fix for issue #9 in #1": the words before the issue are about the issue.
			const near = last?.issue ? lead.slice(-gap.length) : lead;
			taken =
				(asks.test(lead) || asks.test(near)) &&
				!background.test(near) &&
				!aside.has(pr) &&
				!(joined && !last!.issue);
			listed = /(?:^|\n)[ \t]*(?:[-*•]|\d+[.)])[ \t][^\n]*$/.test(plain.slice(0, match.index));
		}
		(taken ? found : aside).add(pr);
		end = match.index + whole.length;
		last = { taken, issue: false };
	}
	return [...found];
}

/** The pull requests of a new reviewer: from its target, else from what the call says to all its agents. */
function taskReviews(task: string, context: string): string[] {
	const target = /^#+[ \t]*Target\b.*\n([\s\S]*?)(?=\n#+[ \t]|$(?![\s\S]))/im.exec(task)?.[1] ?? task;
	const named = underReview(target, context);
	return named.length ? named : underReview(context, "");
}

interface Reviewer {
	pulls: string[];
	running: boolean;
}

/** The reviewers this session started, and the pull requests whose review finished. */
function readSession(entries: readonly SessionEntry[]) {
	const reviewers = new Map<string, Reviewer>();
	const reviewed = new Set<string>();
	const calls = new Map<string, Record<string, unknown>>();
	const settle = (id: unknown, status: unknown) => {
		const reviewer = reviewers.get(str(id));
		if (!reviewer || status === "running" || status === "pending") return;
		reviewer.running = false;
		if (status === "completed") for (const pr of reviewer.pulls) reviewed.add(pr);
	};
	for (const entry of entries) {
		if (entry.type === "custom_message") {
			if (entry.customType !== ASYNC_RESULT_MESSAGE_TYPE || !isRecord(entry.details)) continue;
			for (const job of records(entry.details.jobs)) settle(job.agentId, job.status);
		}
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "assistant") {
			for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part.arguments);
		}
		if (message.role !== "toolResult" || message.isError || !isRecord(message.details)) continue;
		const { details } = message;
		const call = calls.get(message.toolCallId);
		if (message.toolName === "task") {
			for (const { id, agent, assignment, status } of records(details.progress)) {
				if (!isReviewer(agent)) continue;
				reviewers.set(str(id), { pulls: taskReviews(str(assignment), str(call?.context)), running: true });
				settle(id, status);
			}
		} else if (message.toolName === "write" && isRecord(details.message)) {
			const reviewer = reviewers.get(str(details.message.to));
			if (!reviewer) continue;
			const named = underReview(str(call?.content), reviewer.pulls.join(" "));
			if (named.length) reviewer.pulls = named;
			reviewer.running = true;
		}
		// `wait` hands over the jobs that finished meanwhile.
		for (const job of records(details.jobs)) settle(job.agentUrlId, job.status);
	}
	return { reviewers, reviewed };
}

/** What GitHub says of a pull request; undefined when it does not answer. */
async function pullState(pr: string, cwd: string, signal: AbortSignal): Promise<string | undefined> {
	const [repo, number] = pr.split("#");
	const args = ["pr", "view", number, "-R", repo, "--json", "state", "-q", ".state"];
	try {
		const { exitCode, stdout, stderr } = await untilAborted(signal, github.run(cwd, args, signal));
		if (exitCode === 0) return stdout;
		return /Could not resolve to a PullRequest/i.test(stderr) ? "NONE" : undefined;
	} catch {
		return undefined;
	}
}

/** The reviewed pull requests that have to be merged before this call. */
async function waitingForMerge(
	tool: string,
	input: Record<string, unknown>,
	entries: () => readonly SessionEntry[],
	cwd: string,
): Promise<string[]> {
	const to = tool === "write" ? /^agent:\/\/([^/?#]+)/.exec(str(input.path))?.[1] : undefined;
	const tasks =
		tool === "task"
			? records(Array.isArray(input.tasks) ? input.tasks : [input]).filter(t => isReviewer(t.agent))
			: [];
	if (!to && !tasks.length) return [];
	const { reviewers, reviewed } = readSession(entries());
	const reviewer = to ? reviewers.get(to) : undefined;
	const asked = reviewer
		? reviewer.running
			? []
			: [underReview(str(input.content), reviewer.pulls.join(" "))]
		: tasks.map(({ task, steps }) =>
				taskReviews(Array.isArray(steps) ? steps.join("\n") : str(task), str(input.context)),
			);
	const again = asked.filter(pulls => pulls.some(pr => reviewed.has(pr)) && !pulls.some(pr => pr.startsWith("#")));
	const signal = AbortSignal.timeout(lookupMs);
	const states = new Map(
		await Promise.all([...new Set(again.flat())].map(async pr => [pr, await pullState(pr, cwd, signal)] as const)),
	);
	// One that had no review yet, and may be open, makes this its first review.
	const first = (pr: string) => !reviewed.has(pr) && !/^(?:MERGED|CLOSED|NONE)$/.test(states.get(pr) ?? "");
	const open = again
		.filter(pulls => !pulls.some(first))
		.flatMap(pulls => pulls.filter(pr => states.get(pr) === "OPEN"));
	return [...new Set(open)];
}

/** Blocks a second review of a pull request that is not merged yet. Whatever it cannot tell goes through. */
export function secondReview(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event, ctx) => {
		if ((event.toolName !== "task" && event.toolName !== "write") || !shippedHookOn(agentDir, name)) return;
		try {
			const input = event.input as Record<string, unknown>;
			const open = await waitingForMerge(event.toolName, input, () => ctx.sessionManager.getBranch(), ctx.cwd);
			if (!open.length) return;
			recordFired(agentDir, name);
			return {
				block: true,
				reason: `Already reviewed and not merged yet: ${open.join(", ")}. The order for a pull request is one build, one review, one fix, merge, then the second review. Merge first, then start this review. If something stops the merge, tell the user what it is. If the user asked for this review before the merge, they can switch off second-review in /hooks.${Array.isArray(input.tasks) && input.tasks.length > 1 ? " No agent of this call was started: start the others in a separate call." : ""}`,
			};
		} catch (error) {
			// An error here would block the call.
			logger.warn("second-review could not check a call", { error: errorMessage(error) });
		}
	});
}
