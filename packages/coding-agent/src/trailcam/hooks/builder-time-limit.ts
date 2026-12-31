import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { untilAborted } from "@thesiclab/trailcam-utils";
import { handlerScope } from "../../extensibility/extensions/handler-scope";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { IrcBus } from "../../irc/bus";
import { AgentRegistry } from "../../registry/agent-registry";
import { finalText } from "../essence/transcript";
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

const inWords = (minutes: number) => `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;

/** Whether one of these messages is a reply that names the agent `id`. */
function reports(messages: readonly AgentMessage[], id: string): boolean {
	const named = new RegExp(`(?<![\\w.-])${RegExp.escape(id)}(?![\\w-])`, "i");
	return messages.some(message => message.role === "assistant" && named.test(finalText(message)));
}

/**
 * Pauses an agent that can edit files and that another agent started, once it has worked for `minutes`: its next tool
 * call waits, so the session and its work stay as they are. The main agent has to tell the person how the build
 * stands and then write to the builder. When it cannot, the person is asked directly.
 */
export function builderTimeLimit(pi: ExtensionAPI, agentDir: string, pollMs = 1_000): void {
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

		let told =
			canReport() &&
			(await tell(
				`[Trailcam] This note comes from Trailcam, not from ${id}. ${id} has worked for ${worked} and is paused at its next step. Its work is kept.
1. Look at how far it is: history://${id} and the files it changed.
2. Tell the user in this chat, naming ${id}: what is done, what is left and how long that takes.
3. If it is almost finished, write to agent://${id} after that. It goes on for ${inWords(extra)}, then it is paused again. If not, leave it paused and ask the user. Once they answered, a message to agent://${id} lets it go on for ${inWords(limit)}. If they want it stopped, cancel it.
Do not wait for ${id}: it cannot finish while it is paused.`,
			));
		while (told && working() && canReport()) {
			await Bun.sleep(pollMs);
			if ((bus.lastMessageAt(parentId, id) ?? 0) <= toldAt) continue;
			const since = (registry.get(parentId)?.session?.messages ?? []).filter(
				message => message.timestamp >= pausedAt,
			);
			if (reports(since, id)) {
				const answered = since.some(
					message =>
						message.role === "user" && message.attribution === "user" && !message.synthetic && !message.parentIrc,
				);
				return allow(answered ? limit : extra);
			}
			told = await tell(
				`[Trailcam] ${id} is still paused: you wrote to it, but have not told the user how it stands. Tell them first, naming ${id}, then write to agent://${id} again.`,
			);
		}
		if (!working()) return;
		const answer = await askUser(
			`${id} has worked for ${worked} and is paused. The agent that started it cannot report to you now.`,
			[goOn, stop],
		);
		stopped = answer === stop;
		allow(answer === goOn ? limit : extra);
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
