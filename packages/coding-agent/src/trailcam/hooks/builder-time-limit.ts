import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { untilAborted } from "@thesiclab/trailcam-utils";
import { handlerScope } from "../../extensibility/extensions/handler-scope";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { IrcBus } from "../../irc/bus";
import { USER_AWAIT_ID } from "../../registry/agent-awaits";
import { AgentRegistry } from "../../registry/agent-registry";
import { ASK_INTERRUPTED, type AskToolDetails } from "../../tools/details/ask";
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
	/** Shown because the main agent did not report, so a report closes it. */
	silent: boolean;
	close: AbortController;
	answer?: string;
	closed: boolean;
	done: Promise<void>;
}

/** What the main chat showed so far. Kept outside the chat, because a compaction can drop the messages. */
interface Report {
	/** When the person could read it. */
	at?: number;
	/** They wrote or answered a form after that. */
	answered: boolean;
	/** A form of the main agent has no result yet. */
	open: boolean;
}

const inWords = (minutes: number) => `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;

/**
 * Adds to `known` whether the person was told about the agent `id`, in a reply or an `ask` form that names it, and
 * whether they wrote or answered a form after that. A form that ran out of time, or that a typed message closed, was
 * shown but not answered.
 */
function readReport(messages: readonly AgentMessage[], id: string, known: Report): Report {
	const named = new RegExp(`(?<![\\w.-])${RegExp.escape(id)}(?![\\w-])`, "i");
	/** The forms without a result yet, with the time of those that name the agent. */
	const forms = new Map<string, number | undefined>();
	let { at, answered } = known;
	for (const message of messages) {
		if (message.role === "assistant") {
			// `timestamp` is when the reply began.
			const written = message.completedAt ?? message.timestamp + (message.duration ?? 0);
			if (visibleText(message.content).some(({ text }) => named.test(text))) at ??= written;
			for (const part of message.content) {
				if (part.type === "toolCall" && part.name === "ask")
					forms.set(part.id, named.test(String(part.arguments.html)) ? written : undefined);
			}
		} else if (message.role === "toolResult" && message.toolName === "ask") {
			const askedAt = forms.get(message.toolCallId);
			forms.delete(message.toolCallId);
			const { answers = [], timedOut = false } = (message.details ?? {}) as Partial<AskToolDetails>;
			const submitted = !message.isError && !timedOut && answers.length > 0;
			const interrupted =
				message.isError && visibleText(message.content).some(({ text }) => text.startsWith(ASK_INTERRUPTED));
			// Any other form was refused and never shown.
			if (submitted || timedOut || interrupted) at ??= askedAt;
			if (submitted && at !== undefined && message.timestamp >= at) answered = true;
		} else if (
			message.role === "user" &&
			message.attribution === "user" &&
			!message.synthetic &&
			!message.parentIrc
		) {
			// One typed before the report can arrive after it.
			if (at !== undefined && message.timestamp >= at) answered = true;
		}
	}
	return { at, answered, open: forms.size > 0 };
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

		let popup: Popup | undefined;
		const askPerson = (why: string, silent: boolean): Popup => {
			const close = new AbortController();
			const title = `${id} has worked for ${worked} and is paused. ${why}`;
			const shown: Popup = { silent, close, closed: false, done: Promise.resolve() };
			// The first choice is selected when the popup opens, so a stray Enter gives only the extra minutes.
			const more = `${extra} more ${extra === 1 ? "minute" : "minutes"}`;
			shown.done = askUser(title, [more, goOn, stop], close.signal)
				.catch(() => undefined)
				.then(answer => {
					shown.answer = answer;
					shown.closed = true;
				});
			return shown;
		};
		const decide = (answer: string | undefined) => {
			stopped = answer === stop;
			allow(answer === goOn ? limit : extra);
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
		let report: Report = { answered: false, open: false };
		const read = () => {
			const messages = registry.get(parentId)?.session?.messages ?? [];
			report = readReport(
				messages.filter(message => message.timestamp >= pausedAt),
				id,
				report,
			);
		};
		/** The chat can have changed since the last look. */
		let changed = true;
		try {
			while (working()) {
				if (popup?.closed) return decide(popup.answer);
				// The popup of this hook counts as a dialog of the main agent too.
				const waiting = !popup && registry.awaits.blocksOn(parentId, USER_AWAIT_ID, Infinity);
				const active = !waiting && registry.get(parentId)?.session?.runStartedAt !== undefined;
				if ((active || changed) && !report.answered) read();
				// Esc on a form ends the run at once, so the chat needs one more look after a form too.
				changed = active || waiting;
				if (popup?.silent && (report.at !== undefined || report.open)) {
					// Its place is for the report, or for the form that waits behind it.
					popup.close.abort();
					await popup.done;
					if (popup.answer !== undefined) return decide(popup.answer);
					popup = undefined;
				}
				if (!told || !canReport())
					popup ??= askPerson("The agent that started it cannot report to you now.", false);
				else if ((bus.lastMessageAt(parentId, id) ?? 0) > toldAt) {
					read();
					if (report.at !== undefined) return allow(report.answered ? limit : extra);
					told = await tell(
						`[Trailcam] ${id} is still paused: you wrote to it, but have not told the user how it stands. Tell them first, naming ${id}, then write to agent://${id} again.`,
					);
				} else if (
					!popup &&
					Date.now() - pausedAt >= silentMs &&
					// A form of the main agent that is open now can be the report.
					!waiting &&
					!report.open &&
					report.at === undefined
				) {
					// A short reply can begin and end between two looks.
					read();
					if (!report.open && report.at === undefined)
						popup = askPerson("The agent that started it has not told you how it stands.", true);
				}
				await Bun.sleep(pollMs);
			}
		} finally {
			// Closes a popup that is no longer needed.
			popup?.close.abort();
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
