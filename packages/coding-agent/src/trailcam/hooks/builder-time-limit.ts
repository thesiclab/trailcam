import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { untilAborted } from "@thesiclab/trailcam-utils";
import { handlerScope } from "../../extensibility/extensions/handler-scope";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { IrcBus } from "../../irc/bus";
import { USER_AWAIT_ID } from "../../registry/agent-awaits";
import { AgentRegistry } from "../../registry/agent-registry";
import type { AskToolDetails } from "../../tools/details/ask";
import { visibleText } from "../essence/transcript";
import { askUser } from "./ask";
import { prHelper } from "./pr-helper-guard";
import { shippedHook, shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "builder-time-limit";
const goOn = "Let it go on";
const stop = "Stop it";

function limits(agentDir: string): { limit: number; extra: number } {
	const { settings } = shippedHook(agentDir, name);
	const minutes = (value: unknown, standard: number) => (typeof value === "number" && value > 0 ? value : standard);
	return { limit: minutes(settings.minutes, 30), extra: minutes(settings["extra-minutes"], 5) };
}

interface Popup {
	answer?: string;
	closed: boolean;
}

const inWords = (minutes: number) => `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;

/**
 * Whether the person was told about the agent `id`, in a reply or an `ask` form that names it, and whether they
 * wrote or answered a form after that. A form that ran out of time was shown, but not answered.
 */
function readReport(messages: readonly AgentMessage[], id: string): { reported: boolean; answered: boolean } {
	const named = new RegExp(`(?<![\\w.-])${RegExp.escape(id)}(?![\\w-])`, "i");
	const forms = new Set<string>();
	let reportedAt: number | undefined;
	let answered = false;
	for (const message of messages) {
		if (message.role === "assistant") {
			if (visibleText(message.content).some(({ text }) => named.test(text))) reportedAt ??= message.timestamp;
			for (const part of message.content) {
				if (part.type === "toolCall" && part.name === "ask" && named.test(String(part.arguments.html)))
					forms.add(part.id);
			}
		} else if (message.role === "toolResult" && message.toolName === "ask" && !message.isError) {
			const { answers = [], timedOut = false } = (message.details ?? {}) as Partial<AskToolDetails>;
			// Without either the form was refused and never shown.
			if (!answers.length && !timedOut) continue;
			if (forms.has(message.toolCallId)) reportedAt ??= message.timestamp;
			if (reportedAt !== undefined && !timedOut) answered = true;
		} else if (
			message.role === "user" &&
			message.attribution === "user" &&
			!message.synthetic &&
			!message.parentIrc
		) {
			// One typed before the report can arrive after it.
			if (reportedAt !== undefined && message.timestamp >= reportedAt) answered = true;
		}
	}
	return { reported: reportedAt !== undefined, answered };
}

/**
 * Pauses an agent that can edit files and that another agent started, once it has worked for `minutes`: its next tool
 * call waits, so the session and its work stay as they are. The main agent has to tell the person how the build
 * stands and then write to the builder. When it cannot, or has not after `silentMs`, the person is asked directly.
 */
export function builderTimeLimit(
	pi: ExtensionAPI,
	agentDir: string,
	{ pollMs = 1_000, silentMs = 5 * 60_000 } = {},
): void {
	/** When the run being timed started. */
	let run: number | undefined;
	let due = 0;
	let stopped = false;
	/** Calls made at the same time wait for the same pause. */
	let pause: Promise<void> | undefined;

	async function hold(id: string, parentId: string, start: number): Promise<void> {
		const registry = AgentRegistry.global();
		const bus = IrcBus.global();
		const { limit, extra } = limits(agentDir);
		const allow = (minutes: number) => {
			due = Date.now() + minutes * 60_000;
		};
		const working = () => registry.get(id)?.session?.runStartedAt === start && shippedHookOn(agentDir, name);
		/** Only the main agent talks to the person, and not while it waits for this builder and no message ends that. */
		const canReport = () => {
			const parent = registry.get(parentId);
			return parent?.kind === "main" && !!parent.session && !registry.awaits.blocksOn(parentId, id, toldAt);
		};
		const pausedAt = Date.now();
		const worked = inWords(Math.round((pausedAt - start) / 6_000) / 10);
		let toldAt = pausedAt;
		const tell = async (body: string) => {
			toldAt = Date.now();
			return (await bus.send({ from: id, to: parentId, body })).outcome !== "failed";
		};
		recordFired(agentDir, name);

		const over = new AbortController();
		let popup: Popup | undefined;
		const askPerson = (why: string) => {
			if (popup) return;
			const shown: Popup = { closed: false };
			popup = shown;
			void askUser(`${id} has worked for ${worked} and is paused. ${why}`, [goOn, stop], over.signal)
				.catch(() => undefined)
				.then(answer => {
					shown.answer = answer;
					shown.closed = true;
				});
		};

		let told =
			canReport() &&
			(await tell(
				`[Trailcam] This note comes from Trailcam, not from ${id}. ${id} has worked for ${worked} and is paused at its next step. Its work is kept.
1. Look at how far it is: history://${id} and the files it changed.
2. Tell the user in this chat or in an ask form, naming ${id}: what is done, what is left and how long that takes.
3. If it is almost finished, write to agent://${id} after that. It goes on for ${inWords(extra)}, then it is paused again. If not, leave it paused and ask the user. Once they answered, a message to agent://${id} lets it go on for ${inWords(limit)}. If they want it stopped, cancel it.
Do not wait for ${id}: it cannot finish while it is paused.`,
			));
		const report = () =>
			readReport(
				(registry.get(parentId)?.session?.messages ?? []).filter(message => message.timestamp >= pausedAt),
				id,
			);
		try {
			while (working()) {
				if (popup?.closed) {
					stopped = popup.answer === stop;
					return allow(popup.answer === goOn ? limit : extra);
				}
				if (!told || !canReport()) askPerson("The agent that started it cannot report to you now.");
				else if ((bus.lastMessageAt(parentId, id) ?? 0) > toldAt) {
					const { reported, answered } = report();
					if (reported) return allow(answered ? limit : extra);
					told = await tell(
						`[Trailcam] ${id} is still paused: you wrote to it, but have not told the user how it stands. Tell them first, naming ${id}, then write to agent://${id} again.`,
					);
				} else if (
					!popup &&
					Date.now() - pausedAt >= silentMs &&
					// A form of the main agent that is open now can be the report.
					!registry.awaits.blocksOn(parentId, USER_AWAIT_ID, Infinity) &&
					!report().reported
				)
					askPerson("The agent that started it has not told you how it stands.");
				await Bun.sleep(pollMs);
			}
		} finally {
			// Closes a popup that is no longer needed.
			over.abort();
		}
	}

	pi.on("tool_call", async (event, ctx) => {
		const { id, parentId, depth, name: type } = ctx.agent;
		// At depth 0 are the main session, its advisor and the person's own /tan copies. `yield` ends the work.
		if (depth === 0 || !parentId || type === prHelper || event.toolName === "yield") return;
		if (!shippedHookOn(agentDir, name) || !pi.getActiveTools().includes("edit")) return;
		const start = AgentRegistry.global().get(id)?.session?.runStartedAt;
		if (start === undefined) return;
		if (run !== start) {
			run = start;
			due = start + limits(agentDir).limit * 60_000;
			stopped = false;
		}
		if (!stopped && Date.now() >= due) {
			pause ??= hold(id, parentId, start).finally(() => {
				pause = undefined;
			});
			const handler = handlerScope.getStore();
			handler?.budget?.pause();
			try {
				await untilAborted(handler?.signal, pause);
			} finally {
				handler?.budget?.resume();
			}
		}
		if (!stopped) return;
		return {
			block: true,
			reason:
				"The person stopped this build. Do nothing else: finish now, and report what is done and what is left.",
		};
	});
}
