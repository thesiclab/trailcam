import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@thesiclab/trailcam-omptype";
import { wrapTextWithAnsi } from "../../utils/text-width";
import { logger, prompt, untilAborted } from "@thesiclab/trailcam-utils";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { findScopedSettings } from "../../config/settings";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { AgentRegistry } from "../../registry/agent-registry";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { resolveToCwd } from "../../tools/path-utils";
import { insideRepository } from "../../utils/active-repo-context";
import { askModel, recentTurns } from "../essence/page-picker";
import { clip, masker, ownSmallModel } from "../small-model";
import { clearedFiles } from "./foreman-cleared";
import questionPrompt from "./foreman-question.md" with { type: "text" };
import toolDescription from "./foreman-tool.md" with { type: "text" };
import systemPrompt from "./foreman.md" with { type: "text" };
import { folderOf } from "./notes-guard";
import { prHelper } from "./pr-helper-guard";
import { targetPath, targetsOf, wildcard } from "./protected-files";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "foreman";
const limitMs = 120_000;
/** Many providers count the thinking in it. */
const answerTokens = 4_096;

const code = String.raw`(?:[cm]?[jt]sx?|py|go|rb|rs|sh|bats|java|kt|cs|swift|scala|php|c|cc|cpp|dart|exs?|lua)`;
/** `a.test.ts`, `a_test.go`, `a-spec.js`, `test_a.py` and `ATest.java`. */
const testFile = new RegExp(String.raw`^(?:(?:.*[._-])?(?:test|spec)s?|test_.*|.*[A-Za-z\d](?:Tests?|Spec))\.${code}$`);

export type Verdict = "do it" | "smaller" | "skip it";

/** The verdict and its reason; undefined for an answer that cannot be read. */
export function readVerdict(answer: string): { verdict: Verdict; reason: string } | undefined {
	const match = /^\W*(do it|smaller|skip it)\b[\s*`:.–—-]*(.*)/i.exec(answer.trim());
	return match ? { verdict: match[1]!.toLowerCase() as Verdict, reason: clip(match[2]!, 300) } : undefined;
}

const schema = type({
	check: type("string").describe("the test or check you want to add"),
	target: type("string").describe("what it is applied to, and how important that is"),
	failure: type("string").describe("the failure it would catch, and how bad that would really be"),
	minutes: type("number >= 0").describe("minutes it adds to this build, writing and running it"),
	covered: type("string").describe("what already checks this, or nothing"),
	"files?": type("string[]").describe("every new test file you would write for it"),
	"asked?": type("string").describe("the person's own words, when they asked for this check or overruled the foreman"),
});

async function weigh(
	ctx: ExtensionContext,
	request: typeof schema.infer,
	signal: AbortSignal | undefined,
): Promise<{ verdict: Verdict; reason: string } | undefined> {
	const deadline = AbortSignal.timeout(limitMs);
	const either = signal ? AbortSignal.any([signal, deadline]) : deadline;
	try {
		const model = ownSmallModel(ctx, findScopedSettings(), name);
		if (!model) return;
		const mask = masker(ctx);
		const shown = (text: string) => clip(mask(text), 2_000);
		const person = recentTurns(ctx.sessionManager.getBranch(), mask).findLast(turn => turn.role === "user");
		const question = prompt.render(questionPrompt, {
			person: person && clip(person.text, 2_000),
			check: shown(request.check),
			target: shown(request.target),
			failure: shown(request.failure),
			minutes: request.minutes,
			covered: shown(request.covered),
			files: shown((request.files ?? []).join(", ")),
		});
		const answer = await untilAborted(either, () =>
			askModel(ctx, model, name, systemPrompt, question, either, answerTokens),
		);
		return readVerdict(answer ?? "");
	} catch (error) {
		// The person stopped the turn; anything else must not hold up the build.
		signal?.throwIfAborted();
		logger.debug("The foreman did not answer", { error: errorMessage(error) });
	}
}

const next: Record<Verdict, string> = {
	"do it":
		"A small test of what you just changed: go ahead. Anything bigger, such as another round of testing or a security check, still needs the person's yes: ask them in one line.",
	smaller:
		"Do only the smaller part. If even that is more than a small test of what you just changed, it still needs the person's yes: ask them in one line.",
	"skip it": "Leave it out and go on with the build. Only the person can overrule this.",
};

/** The session of the chat that this agent works for; a chat's own session for the chat itself. */
const rootOf = ({ agent, sessionManager }: ExtensionContext): string =>
	(agent.kind === "sub" ? AgentRegistry.global().get(agent.id)?.history?.rootSessionId : undefined) ??
	sessionManager.getSessionId();

/**
 * The `foreman` tool, which weighs whether an extra check is worth its time, and the stop for a new test file it has
 * not seen. Without an answer from the model the build goes on.
 */
export function foreman(pi: ExtensionAPI, agentDir: string): void {
	// Switched on later, it starts with the next session.
	if (!shippedHookOn(agentDir, name)) return;
	/** Undefined where extensions cannot act, as in a `/tan` chat: the foreman stays out of those. */
	const activeTools = () => {
		try {
			return pi.getActiveTools();
		} catch {
			return undefined;
		}
	};

	pi.registerMessageRenderer(name, ({ content }) =>
		typeof content === "string" ? { render: width => wrapTextWithAnsi(content, width) } : undefined,
	);
	pi.registerTool({
		name,
		label: "Foreman",
		description: toolDescription.trim(),
		parameters: schema,
		approval: "read",
		loadMode: "essential",
		async execute(_id, params, signal, _update, ctx) {
			if (!activeTools()) {
				const text = "The foreman does not work in this chat. Go on under the normal rules.";
				return { content: [{ type: "text", text }] };
			}
			const answer = (line: string, then: string) => {
				// The chat folds a tool's result away, and the person must see the verdict.
				pi.sendMessage({ customType: name, content: line, display: true }, { deliverAs: "aside" });
				return { content: [{ type: "text" as const, text: `${line}\n${then}` }] };
			};
			const clear = () =>
				clearedFiles.add(
					rootOf(ctx),
					(params.files ?? []).map(file => approvalCacheKeyForPath(resolveToCwd(file, ctx.cwd))),
				);
			if (!shippedHookOn(agentDir, name)) return answer("Foreman: off.", "Go on under the normal rules.");
			if (params.asked?.trim()) {
				await clear();
				return answer(`Foreman: not weighed, the person said "${clip(params.asked, 200)}".`, "Go ahead.");
			}
			const found = await weigh(ctx, params, signal);
			if (found?.verdict !== "skip it") await clear();
			if (!found) return answer("Foreman: no answer, so the normal rules apply.", "Go on with the build.");
			const { verdict, reason } = found;
			return answer(`Foreman: ${verdict} (${clip(params.check, 100)}). ${reason}`.trim(), next[verdict]);
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		// An agent that cannot ask the foreman is not stopped.
		if (ctx.agent.name === prHelper || !shippedHookOn(agentDir, name) || !activeTools()?.includes(name)) return;
		try {
			const created = (await targetsOf(event, ctx.cwd, agentDir))
				.filter(target => !target.removes && !target.moved && !target.git && !target.address)
				.filter(target => testFile.test(path.basename(target.path)))
				// In a shell command these can stand for another name; a file tool writes exactly this path.
				.filter(target => !target.pattern || !(wildcard.test(target.path) || /[$`]/.test(target.path)))
				.map(targetPath)
				.filter(file => !fs.existsSync(file) && insideRepository(folderOf(file)));
			const files = created.length ? await clearedFiles.missing(rootOf(ctx), created) : [];
			if (!files.length) return;
			recordFired(agentDir, name);
			return {
				block: true,
				reason: `Stopped by the foreman: ${[...new Set(files)].join(", ")} would be a new test file that it has not cleared. Ask first with the foreman tool and name the file in \`files\`. If the person asked for this test, put their words in \`asked\`. If the foreman said skip it, leave the test out.`,
			};
		} catch (error) {
			// An error here would block the call.
			logger.warn("The foreman could not check a call", { error: errorMessage(error) });
		}
	});
}
