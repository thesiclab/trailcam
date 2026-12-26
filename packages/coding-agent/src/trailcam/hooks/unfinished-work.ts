import { type AsyncJob, formatAsyncJobLabel } from "../../async/job-manager";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { getLatestTodoPhasesFromEntries } from "../../tools/todo";
import { finalText, typedMessage } from "../essence/transcript";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "unfinished-work";

/** Work that failed or was cancelled. */
interface Ended {
	id: string;
	status: AsyncJob["status"];
	/** When the agent hears of it, in milliseconds since 1970. */
	told: number;
	/** A reply named it, or was checked for it. */
	reported?: boolean;
}

const line = (text: string) => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();

/**
 * Sends a reply back once when it does not name each background agent or job that failed or was cancelled since the
 * last reply. What the reply says about them is not judged. Until such work is done, a hidden note with each typed
 * message names it, and the open todo items.
 */
export function unfinishedWork(pi: ExtensionAPI, agentDir: string): void {
	/** The runs that ended short, by what a new run shares: the agent's first ID or the command. */
	const open = new Map<string, Ended[]>();
	/** Jobs started before this belong to a session that was left. */
	let since = 0;
	let typed = false;
	/** When the typed message whose reply was checked last was sent. */
	let checked: number | undefined;
	let stopWatching: (() => void) | undefined;

	const leave = () => {
		open.clear();
		since = Date.now();
		checked = undefined;
	};
	pi.on("session_start", (_event, ctx) => {
		stopWatching?.();
		stopWatching = ctx.watchBackgroundJobs?.((job, retired) => {
			// A `/tan` job is the person's own request, not work this agent started.
			if (retired || job.endTime === undefined || job.request !== undefined || job.startTime < since) return;
			const id = job.agentId ?? job.id;
			// A second agent named Builder gets the ID Builder-2.
			const first = id.replace(/-\d+$/, "");
			const key = job.type === "task" ? (open.has(first) ? first : id) : job.label;
			if (job.status === "completed") open.delete(key);
			else {
				const others = open.get(key)?.filter(work => work.id !== id) ?? [];
				open.set(key, [...others, { id, status: job.status, told: job.waveHeldUntil ?? job.endTime }]);
			}
		});
	});
	pi.on("session_shutdown", () => stopWatching?.());
	// These cancel the agent's background work, which the new context never saw. A fork keeps it running.
	pi.on("session_clear", leave);
	pi.on("session_branch", leave);
	pi.on("session_switch", event => {
		if (event.reason !== "fork") leave();
	});
	pi.on("tool_result", event => {
		// A command that ended short and then succeeded in the foreground is done.
		if (event.toolName === "bash" && !event.isError && typeof event.input.command === "string")
			open.delete(formatAsyncJobLabel(event.input.command));
	});

	pi.on("input", event => {
		typed = event.source === "interactive";
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (event.reason !== "prompt" || !typed) return;
		typed = false;
		if (!shippedHookOn(agentDir, name)) return;
		const left = [...[...open.values()].map(runs => runs.at(-1)!.id), ...openTodos(ctx)];
		if (!left.length) return;
		const content = `[Trailcam reminder] This note comes from Trailcam, not from the person; do not mention it unless asked.\nNot finished, unless done since or dropped by the person: ${left.map(line).join("; ")}.`;
		return { message: { customType: name, content, display: false, attribution: "agent" } };
	});

	pi.on("session_stop", (event, ctx) => {
		const reply = event.last_assistant_message;
		if (ctx.mode !== "tui" || event.signal.aborted || reply?.role !== "assistant" || reply.stopReason !== "stop")
			return;
		const text = finalText(reply);
		if (!text.trim()) return;
		// Work that ended while this reply was being written is for the next one.
		const missing = [...open.values()].flat().filter(work => {
			if (work.reported || work.told > reply.timestamp) return false;
			work.reported = new RegExp(`(?<![\\w.-])${RegExp.escape(work.id)}(?![\\w-])`, "i").test(text);
			return !work.reported;
		});
		// Only the first reply to a typed message is sent back.
		const asked = event.stop_hook_active ? undefined : typedMessage(event.messages)?.timestamp;
		if (asked === undefined || asked === checked) return;
		checked = asked;
		for (const work of missing) work.reported = true;
		if (!missing.length || !shippedHookOn(agentDir, name)) return;
		recordFired(agentDir, name);
		const hit = `${missing.map(({ id, status }) => `${id} (${status})`).join(", ")} not named`.slice(0, 512);
		return {
			continue: true,
			textOnly: true,
			additionalContext: `Revise the preceding answer once. Do not take external actions. Do not mention this check unless the person asks about it. Work you started ended short since you last reported it: ${hit}. Name each agent or job and say what happened to it. It stays on your open list until it is done or the person drops it.`,
		};
	});
}

const openTodos = (ctx: ExtensionContext) =>
	getLatestTodoPhasesFromEntries(ctx.sessionManager.getBranch()).flatMap(phase =>
		phase.tasks.filter(task => task.status === "pending" || task.status === "in_progress").map(task => task.content),
	);
