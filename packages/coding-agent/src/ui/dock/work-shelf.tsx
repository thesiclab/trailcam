/** @jsxImportSource @thesiclab/trailcam-tui */
import { computed, type JSXNode, signal } from "@thesiclab/trailcam-tui";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import type { AgentRecordLike } from "../../registry/agent-hub-types";
import type { ObservableSession } from "../../task/session-observer-registry";
import { isClosedTodo } from "../../tools/details/todo";
import type { SubagentEntry, SubagentHudModel } from "./subagents";
import type { TodoHudModel } from "./todo";

const singleLine = (text: string) => sanitizeText(text).replace(/\s+/g, " ").trim();
type Outcome = "completed" | "failed" | "cancelled" | "settled";
interface Result {
	readonly status: Outcome;
	readonly description?: string;
	readonly observedAt: number;
}

/** One agent that works or worked for this chat. */
export interface HelperView {
	readonly id: string;
	readonly status: "running" | Outcome;
	readonly description?: string;
	/** The call a running one is in. */
	readonly doing?: string;
}

/** Render the current plan and observer roster, not a second log of work transitions. */
export class WorkShelf {
	readonly #roster = signal<{ sessions: readonly ObservableSession[]; refs: readonly AgentRecordLike[] } | undefined>(
		undefined,
	);
	readonly #plan = computed(() => this.todo.phases().flatMap(phase => phase.tasks));
	readonly #open = computed(() =>
		this.#plan()
			.filter(task => !isClosedTodo(task))
			.sort((a, b) => Number(b.status === "in_progress") - Number(a.status === "in_progress")),
	);
	readonly active = computed(() => this.#open().length > 0 || this.agents.entries().length > 0);
	readonly summary = computed(() => {
		if (this.active()) return "";
		const counts: Record<Outcome, number> = { completed: 0, failed: 0, cancelled: 0, settled: 0 };
		for (const task of this.#plan()) {
			if (task.status === "completed") counts.completed++;
			else if (task.status === "abandoned") counts.cancelled++;
		}
		for (const agent of this.#results().values()) counts[agent.status]++;
		return Object.entries(counts)
			.filter(([, n]) => n)
			.map(([status, n]) => `${n} ${status}`)
			.join(" · ");
	});

	constructor(
		readonly todo: TodoHudModel,
		readonly agents: SubagentHudModel,
	) {}

	/** Some message-woken agents have a registry run but no new task-observer start. */
	updateRoster(
		sessions: readonly ObservableSession[],
		entries: SubagentEntry[],
		refs: readonly AgentRecordLike[],
	): void {
		for (const ref of refs) {
			if (ref.status === "running" && !entries.some(entry => entry.id === ref.id)) {
				entries.push({ id: ref.id, description: ref.activity ?? ref.displayName });
			}
		}
		this.#roster.set({ sessions, refs });
	}

	// Progress can arrive many times per second. Resolve outcomes only for a summary or review.
	readonly #results = computed(() => {
		const results = new Map<string, Result>();
		const roster = this.#roster();
		if (!roster) return results;
		const { sessions, refs } = roster;
		for (const session of sessions) {
			if (session.kind !== "subagent" || session.status === "active") continue;
			results.set(session.id, {
				status: session.status === "aborted" ? "cancelled" : session.status,
				observedAt: session.lastUpdate,
				description:
					(session.status === "failed" && session.progress?.retryFailure?.errorMessage) || session.description,
			});
		}
		for (const ref of refs) {
			if (ref.status === "running") {
				results.delete(ref.id);
				continue;
			}
			const end = ref.lifecycle?.terminalAt;
			if (end === undefined || this.agents.entries().some(entry => entry.id === ref.id)) continue;
			const observed = results.get(ref.id);
			if (observed && end <= observed.observedAt) continue;
			const reply = ref.session?.agent?.state.messages.findLast(message => message.role === "assistant");
			// Do not replace an explicit task outcome with the later registry idle notification.
			if (observed && ref.status !== "aborted" && (!reply || reply.timestamp <= observed.observedAt)) continue;
			const status =
				ref.status === "aborted" || reply?.stopReason === "aborted"
					? "cancelled"
					: reply?.stopReason === "error"
						? "failed"
						: reply?.stopReason === "stop" || ref.lifecycle?.acceptedAt !== undefined
							? "completed"
							: "settled";
			results.set(ref.id, { status, description: reply?.errorMessage ?? ref.displayName, observedAt: end });
		}
		return results;
	});

	/** The running agents, then the ones that ended. */
	readonly helpers = computed((): readonly HelperView[] => [
		...this.agents.entries().map(({ id, description, preview, call }) => ({
			id,
			status: "running" as const,
			description: description ?? preview,
			...(call ? { doing: `${call.tool}${call.detail ? `: ${singleLine(call.detail)}` : ""}` } : {}),
		})),
		...[...this.#results()].map(([id, { status, description }]) => ({ id, status, description })),
	]);

	report(): string {
		const rows: string[] = [];
		for (const phase of this.todo.phases()) {
			for (const task of phase.tasks) {
				const status = task.status === "abandoned" ? "cancelled" : task.status.replace("_", " ");
				rows.push(`${status} · ${singleLine(phase.name)}: ${singleLine(task.content)}`);
			}
		}
		for (const agent of this.agents.entries()) {
			rows.push(`running · ${singleLine(agent.id)}${agent.description ? `: ${singleLine(agent.description)}` : ""}`);
		}
		for (const [id, result] of this.#results()) {
			rows.push(
				`${result.status} · ${singleLine(id)}${result.description ? `: ${singleLine(result.description)}` : ""}`,
			);
		}
		return rows.join("\n");
	}

	view({ rows, columns }: { rows: number; columns: number }): JSXNode {
		const key = this.agents.hubKey();
		const hint = key ? ` · ${key} review` : "";
		if (!this.active()) {
			const summary = this.summary();
			if (!summary) return undefined;
			const label = ` ${summary}${hint}`;
			// On a phone-width pane keep the review key in sight, even if counts must truncate.
			const compact = key && visibleWidth(label) > columns ? ` ${key} · ${summary}` : label;
			return <text text={compact} wrap="none" truncate="end" />;
		}
		const tasks = this.#open();
		const agents = this.agents.entries();
		// A long plan never pushes out the composer. Share the preview between the two kinds of work.
		const limit = Math.max(2, Math.min(8, Math.floor(rows / 3) - 1));
		const taskRows = Math.min(tasks.length, Math.max(Math.floor(limit / 2), limit - agents.length));
		const agentRows = Math.min(agents.length, limit - taskRows);
		const more = tasks.length + agents.length - taskRows - agentRows;
		return (
			<col>
				<text
					spans={[
						{ t: " Work", s: "accent strong" },
						{ t: `${more ? ` · ${more} more` : ""}${hint}`, s: "dim" },
					]}
					wrap="none"
					truncate="end"
				/>
				{tasks.slice(0, taskRows).map(task => (
					<text
						spans={[
							{ t: `   ${task.status === "in_progress" ? "Doing" : "Todo"} · `, s: "muted" },
							{ t: singleLine(task.content) },
						]}
						wrap="none"
						truncate="end"
					/>
				))}
				{agents.slice(0, agentRows).map(agent => {
					const call = this.agents.livePreview() && agent.call;
					const detail =
						call && (call.live || call.error)
							? `${call.error ? "failed: " : ""}${call.tool}${call.detail ? ` · ${call.detail}` : ""}`
							: (agent.description ?? agent.preview);
					return (
						<text
							spans={[
								{ t: `   ${agent.waiting ? "Waiting" : "Agent"} · `, s: "muted" },
								{ t: singleLine(agent.id), s: "accent strong" },
								...(detail ? [{ t: `: ${singleLine(detail)}` }] : []),
							]}
							wrap="none"
							truncate="end"
							actions={{ click: `subagents.focus=${agent.id}` }}
						/>
					);
				})}
			</col>
		);
	}
}
