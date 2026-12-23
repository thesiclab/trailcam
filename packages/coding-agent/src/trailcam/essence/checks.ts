import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { parseTextSignature } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { type AsyncJob, formatAsyncJobLabel } from "../../async/job-manager";
import type {
	ExtensionAPI,
	ExtensionUIContext,
	ToolCallEvent,
	ToolResultEvent,
} from "../../extensibility/extensions/types";
import type { SessionStopEvent } from "../../extensibility/shared-events";
import { AgentRegistry, type AgentRegistryApi } from "../../registry/agent-registry";
import { sanitizeAgentId } from "../../task/name-generator";
import { evaluateBuiltinChecks, listBuiltinChecks } from "./builtin-checks";
import type { Description, EssenceClient } from "./client";
import type { Consent, EssenceProfile } from "./consent";
import type { LearningOwners, OwnerChoice } from "./learning-owners";
import { boundCall, line, requireWire, type Bound } from "./review";
import { cfgEssenceBuiltinOff } from "./settings";

type Outcome = "requested" | "completed" | "interrupted" | "failed" | "blocked";
type Fired = { token: string; id: string; reason: string; outcome: Outcome };
/** Background work that ended, and when the agent was told. */
type Ended = { id: string; status: AsyncJob["status"]; told: number };
type Job = Pick<
	AsyncJob,
	"id" | "agentId" | "type" | "status" | "label" | "startTime" | "endTime" | "waveHeldUntil" | "request"
>;
export type CheckSettings = {
	enabled: boolean;
	owners: Record<string, OwnerChoice>;
	last?: Fired;
};
/** A binding with checks on. */
type Checked = Extract<Bound, { mode: "fresh" }> & { checks: CheckSettings };
/** A rule or hook as the companion lists it. */
type Rule = { id: string; reason: string; enabled: boolean; examples: string[]; shipped: boolean };
/** What is saved and reminded when an action hook fires. The companion's reason can quote the command or a file. */
const ACTION_SAVED = {
	"spawn-guard": "An agent was already working on this.",
	"repo-delete": "A command that would delete a GitHub repository was blocked.",
	"brush-rules": "An edit broke the brush rules.",
};
/** Work reported to the companion at once: its facts are limited to 16 KB. */
const ENDED_LIMIT = 64;
export function validChecks(v: unknown): v is CheckSettings {
	return (
		isRecord(v) &&
		typeof v.enabled === "boolean" &&
		isRecord(v.owners) &&
		Object.entries(v.owners).every(
			([key, c]) => /^[a-f0-9]{64}$/.test(key) && (c === "replace" || c === "compatibility" || c === "unrelated"),
		) &&
		(v.last === undefined ||
			(isRecord(v.last) &&
				typeof v.last.token === "string" &&
				typeof v.last.id === "string" &&
				typeof v.last.reason === "string" &&
				["requested", "completed", "failed", "interrupted", "blocked"].includes(String(v.last.outcome))))
	);
}
function rules(v: unknown): { baseHash: string; items: Rule[] } {
	// The person's own rules (up to 64) and the hooks the companion ships.
	requireWire(isRecord(v) && Array.isArray(v.rules) && v.rules.length <= 128 && typeof v.baseHash === "string");
	return {
		baseHash: v.baseHash,
		items: v.rules.map((r: unknown) => {
			requireWire(
				isRecord(r) &&
					typeof r.id === "string" &&
					typeof r.enabled === "boolean" &&
					typeof r.reason === "string" &&
					(r.examples === undefined ||
						(Array.isArray(r.examples) && r.examples.every(x => typeof x === "string"))),
			);
			return {
				id: r.id,
				reason: r.reason,
				enabled: r.enabled,
				examples: (r.examples ?? []) as string[],
				shipped: r.shipped === true,
			};
		}),
	};
}
/** Markdown files a task names that exist: the briefs an agent works from. */
function briefs(text: string, cwd: string) {
	return [...text.matchAll(/(?<![\w.~/-])(?:~|\.{0,2})?\/?(?:[\w.-]+\/)*[\w.-]+\.md(?![\w/-])/g)].flatMap(([p]) => {
		const file = path.resolve(cwd, expandTilde(p));
		return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? [file] : [];
	});
}
function finalText(msg: AssistantMessage) {
	return msg.content
		.filter(
			p =>
				p.type === "text" &&
				(!p.textSignature || (parseTextSignature(p.textSignature)?.phase ?? "final_answer") === "final_answer"),
		)
		.map(p => (p.type === "text" ? p.text : ""))
		.join("\n");
}
/** The landscapes and brushes of `store` that a finished edit or write changed. */
function editedDocuments(event: ToolResultEvent, cwd: string, store: string) {
	const details: Record<string, unknown> = isRecord(event.details) ? event.details : {};
	const files = Array.isArray(details.perFileResults)
		? details.perFileResults.flatMap(f => (isRecord(f) && !f.isError ? [f.path] : []))
		: [details.resolvedPath ?? details.path ?? event.input.path];
	const documents = files.flatMap(file => {
		if (typeof file !== "string") return [];
		const inside = path.relative(store, path.resolve(cwd, expandTilde(file)));
		const [, folder, slug] = /^(landscapes|brushes)\/([A-Za-z0-9][\w-]*)\.md$/.exec(inside) ?? [];
		return slug ? [`${folder === "brushes" ? "brush" : "landscape"}:${slug}`] : [];
	});
	return [...new Set(documents)];
}
export function checkStatus(saved: Bound) {
	const last = saved.checks?.last;
	return `Checks: ${saved.checks?.enabled ? "on" : "off"} · Last fired: ${last ? `${line(last.id)} — ${line(last.reason)} (${last.outcome})` : "none"}`;
}
export function onNewCheckInput(pi: ExtensionAPI, current: () => NativeChecks | undefined) {
	// before_agent_start also prepares hidden, agent-authored continuations.
	// Interrupt only when a real user message enters the conversation.
	pi.on("message_start", ({ message }) => {
		if (
			(message.role === "user" && message.attribution === "user" && !message.synthetic) ||
			(message.role === "custom" && message.attribution === "user")
		)
			return current()?.interrupt();
	});
}
export class NativeChecks {
	#active?: string;
	#choices?: string;
	/** The companion ships hooks that read host facts (Essence `hooks: 1`). */
	#hooks = false;
	#briefs = new Map<string, Set<string>>();
	/** The companion's rules and hooks as last listed, for the reminder. */
	#listed?: Rule[];
	/** Background work that ended and that no reply has reported yet. */
	#ended: Ended[] = [];
	/** Work that ended short, by what a new run of it shares: the agent's first ID or the command. */
	#unfinished = new Map<string, string>();
	/** Jobs started before this belong to a session that was left. */
	#since = 0;
	#closed = false;
	#generation = 0;
	#lastUser?: { session: string; timestamp: number };
	#pending?: {
		path: string;
		token: string;
		signal: AbortSignal;
		abort: () => void;
	};
	constructor(
		readonly profile: EssenceProfile,
		readonly client: EssenceClient,
		readonly owners: LearningOwners,
		readonly settings: Settings,
		/** When this process started: a reply that claims a restart is checked against it. */
		readonly started = performance.timeOrigin,
		readonly agents: Pick<AgentRegistryApi, "list"> = AgentRegistry.global(),
	) {}
	activate(saved?: Consent, engine?: Description) {
		if (this.#closed) return;
		const active = saved?.mode === "fresh" && engine?.capabilities.check === 1 && saved.checks?.enabled;
		this.#active = active ? saved.path : undefined;
		this.#choices = active ? JSON.stringify(saved.checks!.owners) : undefined;
		this.#hooks = !!active && engine.capabilities.hooks === 1;
		this.#listed = undefined;
		this.owners.activateEvents(["Stop"], active ? saved.checks!.owners : undefined);
	}
	async menu(ui: ExtensionUIContext, saved: Bound, engine: Description) {
		if (engine.capabilities.check !== 1) return ui.notify("Checks unavailable: companion lacks check v1.", "warning");
		const settings = saved.checks ?? { enabled: false, owners: {} };
		const list = rules(await boundCall(this.profile, saved, this.client, "check.list", {}));
		this.#listed = undefined;
		const items = [...listBuiltinChecks(cfgEssenceBuiltinOff.get(this.settings)), ...list.items];
		const master = settings.enabled ? "Turn all checks off" : "Enable native checks…";
		const labels = items.map(
			(r, i) =>
				`${i + 1}. ${r.enabled ? "On" : "Off"} · ${line(r.id)}${"builtin" in r ? " (built-in)" : r.shipped ? " (hook)" : ""}`,
		);
		const choice = await ui.select(
			[
				"Essence • Checks",
				checkStatus(saved),
				`Stop owner: ${this.owners.status("Stop")}`,
				"The first answer may already have streamed. At most one correction.",
			].join("\n"),
			[
				...(saved.mode === "fresh" ? [master, ...(settings.enabled ? ["Choose Stop owner…"] : [])] : []),
				...labels,
				"Back",
			],
		);
		if (saved.mode === "fresh" && (choice === master || choice === "Choose Stop owner…")) {
			const enabled = choice !== "Turn all checks off";
			const owners = enabled ? await this.owners.choose(ui, ["Stop"]) : settings.owners;
			if (!owners) return;
			const next = { ...saved, checks: { ...settings, enabled, owners } };
			await this.profile.save(saved, next);
			this.activate(next, engine);
			return;
		}
		const item = items[labels.indexOf(choice ?? "")];
		if (!item) return;
		const toggle = item.enabled ? "Turn rule off" : "Turn rule on";
		const decision = await ui.select(
			[
				line(item.id),
				line(item.reason),
				...item.examples.map(e => `Example: ${line(e)}`),
				...(saved.mode === "read-only" ? ["Read-only store"] : []),
			].join("\n"),
			saved.mode === "fresh" ? [toggle, "Back"] : ["Back"],
		);
		if (decision !== toggle || saved.mode !== "fresh") return;
		if ("builtin" in item) {
			cfgEssenceBuiltinOff.setMember(this.settings, item.id, { member: item.enabled });
			ui.notify(`${line(item.id)} ${item.enabled ? "disabled" : "enabled"}.`, "info");
			return;
		}
		const set = await boundCall(this.profile, saved, this.client, "check.set", {
			id: item.id,
			enabled: !item.enabled,
			baseHash: list.baseHash,
		});
		requireWire(
			isRecord(set) && set.id === item.id && set.enabled === !item.enabled && typeof set.baseHash === "string",
		);
		ui.notify(`${line(item.id)} ${set.enabled ? "enabled" : "disabled"}.`, "info");
	}
	shutdown() {
		// A queued agent_end may still reach the imported hook. Keep its Stop owner in force.
		this.#closed = true;
		return this.interrupt();
	}
	interrupt() {
		this.#generation++;
		return this.finish("interrupted");
	}
	async finish(outcome: Outcome) {
		const p = this.#pending;
		if (!p) return;
		this.#pending = undefined;
		p.signal.removeEventListener("abort", p.abort);
		const saved = this.profile.read();
		if (saved?.mode !== "fresh" || saved.path !== p.path || saved.checks?.last?.token !== p.token) return;
		await this.profile.save(saved, {
			...saved,
			checks: { ...saved.checks, last: { ...saved.checks.last, outcome } },
		});
	}
	async settle(e: SessionStopEvent, ui: Pick<ExtensionUIContext, "notify">) {
		if (this.#closed) return;
		const generation = this.#generation;
		if (e.stop_hook_active) {
			const last = e.last_assistant_message;
			this.#reported(last);
			await this.finish(
				e.signal.aborted || last?.role !== "assistant" || last.stopReason === "aborted"
					? "interrupted"
					: last.stopReason === "stop" && last.content.some(p => p.type === "text" && p.text.trim())
						? "completed"
						: "failed",
			);
			return;
		}
		if (!this.#active || !e.session_file || e.signal.aborted) return;
		const msg = e.last_assistant_message;
		if (msg?.role !== "assistant" || msg.stopReason !== "stop") return;
		const user = e.messages.findLast(m => m.role === "user" || (m.role === "custom" && m.attribution === "user"));
		if (
			user?.role !== "user" ||
			user.attribution !== "user" ||
			user.synthetic ||
			user.parentIrc ||
			(this.#lastUser?.session === e.session_id && this.#lastUser.timestamp === user.timestamp)
		) {
			this.#reported(msg);
			return;
		}
		this.#lastUser = { session: e.session_id, timestamp: user.timestamp };
		const saved = this.profile.read();
		if (saved?.mode !== "fresh" || saved.path !== this.#active || !saved.checks?.enabled) {
			this.activate();
			return;
		}
		if (JSON.stringify(saved.checks.owners) !== this.#choices) return;
		if (!this.owners.native("Stop")) return;
		const reply = finalText(msg);
		const userText = user.richText
			? user.richText.map(p => (typeof p === "string" ? p : p.type === "md" ? p.data : " ")).join("")
			: typeof user.content === "string"
				? user.content
				: user.content
						.filter(p => p.type === "text")
						.map(p => p.text)
						.join("\n");
		if (!reply.trim()) return;
		if (reply.length > 65536 || userText.length > 65536) return;
		if (e.signal.aborted || generation !== this.#generation) return;
		// The companion's restart-claim hook needs to know whether this process started after the previous reply.
		const before = e.messages.slice(0, e.messages.lastIndexOf(user)).findLast(m => m.role === "assistant");
		const restarted = this.#hooks && before ? this.started > before.timestamp : undefined;
		// Work that ended while this reply was being written is for the next one.
		const ended = this.#ended.filter(job => job.told <= msg.timestamp).slice(0, ENDED_LIMIT);
		const builtin = evaluateBuiltinChecks(reply, userText, cfgEssenceBuiltinOff.get(this.settings));
		const f =
			builtin ?? (await this.#evaluateCompanion(saved, reply, userText, e.signal, generation, restarted, ended));
		if (e.signal.aborted || generation !== this.#generation) return;
		// Another rule fires before unfinished-work is judged: the work then waits for the next reply.
		if (!f || f.id === "unfinished-work") this.#ended = this.#ended.filter(job => !ended.includes(job));
		if (!f) return;
		// Saving the request compares the exact consent generation again under the profile lock.
		const last: Fired = {
			id: f.id,
			reason: f.reason,
			token: crypto.randomUUID(),
			outcome: "requested",
		};
		await this.profile.save(saved, {
			...saved,
			checks: { ...saved.checks, last },
		});
		const abort = () => {
			void this.finish("interrupted").catch(() => ui.notify("Could not record interrupted correction.", "warning"));
		};
		this.#pending = {
			path: saved.path,
			token: last.token,
			signal: e.signal,
			abort,
		};
		if (e.signal.aborted || generation !== this.#generation) {
			await this.finish("interrupted");
			return;
		}
		e.signal.addEventListener("abort", abort, { once: true });
		return {
			continue: true,
			textOnly: true,
			additionalContext: `Revise the preceding answer once to address this local style check. Do not take external actions. Do not mention the check unless the person asks about it. Check: ${JSON.stringify({ id: last.id, reason: last.reason })}`,
		};
	}
	/**
	 * The spawn guard: refuse a `task` call that starts an agent on the name or brief file of one this agent started
	 * that is still running, or that names one twice. The companion is asked only when something matches, and decides.
	 */
	async spawn(event: ToolCallEvent, parent: string, cwd: string) {
		if (event.toolName !== "task" || !this.#active || !this.#hooks) return;
		const input = event.input as Record<string, unknown>;
		const context = typeof input.context === "string" ? input.context : "";
		const keys = (Array.isArray(input.tasks) ? input.tasks : [input]).flatMap(item => {
			if (!isRecord(item)) return [];
			const name = typeof item.name === "string" ? sanitizeAgentId(item.name)?.toLowerCase() : undefined;
			return [...new Set([...(name ? [name] : []), ...briefs(`${context}\n${JSON.stringify(item)}`, cwd)])];
		});
		const twice = keys.find((key, i) => keys.indexOf(key) !== i);
		const running = this.agents
			.list()
			.filter(r => r.status === "running" && r.kind === "sub" && (r.parentId ?? parent) === parent);
		const held = [...new Set(keys)].flatMap(key => {
			const ref = running.find(
				r => r.id.split(".").pop()!.toLowerCase().replace(/-\d+$/, "") === key || this.#briefs.get(r.id)?.has(key),
			);
			return ref ? [{ key, agent: ref.id }] : [];
		});
		if (!twice && !held.length) return;
		const saved = this.#bound();
		if (!saved) return;
		const reason = await this.#evaluateAction(saved, "spawn-guard", twice ? { twice } : { held }, "blocked");
		return reason === undefined ? undefined : { block: true, reason };
	}
	/** The repo-delete hook: a shell command that says "delete" runs only when the companion lets it. */
	async command(event: ToolCallEvent) {
		if (event.toolName !== "bash" || !this.#hooks) return;
		const { command } = event.input;
		if (typeof command !== "string" || !/delete/i.test(command)) return;
		const saved = this.#bound();
		if (!saved || !(await this.#shippedOn(saved, "repo-delete"))) return;
		const reason = await this.#evaluateAction(saved, "repo-delete", { command }, "blocked");
		return reason === undefined ? undefined : { block: true, reason };
	}
	/** The brush-rules hook: what an edit or write to a landscape or brush of the bound store broke. */
	async edited(event: ToolResultEvent, cwd: string) {
		if (!this.#hooks || event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const saved = this.#bound();
		if (!saved) return;
		const documents = editedDocuments(event, cwd, saved.path);
		if (!documents.length || !(await this.#shippedOn(saved, "brush-rules"))) return;
		const reasons = new Set<string>();
		for (const document of documents) {
			const reason = await this.#evaluateAction(saved, "brush-rules", { document }, "requested");
			if (reason !== undefined) reasons.add(reason);
		}
		return reasons.size ? { additionalContext: [...reasons].join("\n") } : undefined;
	}
	/**
	 * Record background work of this session as it ends. An agent's every end is reported; a shell or eval job only
	 * when it ended short.
	 */
	jobEnded(job: Job) {
		// A `/tan` job is the person's own request, not work this agent started.
		if (!this.#hooks || job.endTime === undefined || job.request !== undefined || job.startTime < this.#since) return;
		const agent = job.type === "task";
		const id = job.agentId ?? job.id;
		// A second agent named Builder gets the ID Builder-2.
		const first = id.replace(/-\d+$/, "");
		const key = agent ? (this.#unfinished.has(first) ? first : id) : job.label;
		if (job.status === "completed") this.#unfinished.delete(key);
		else this.#unfinished.set(key, id);
		this.#ended = this.#ended.filter(other => other.id !== id);
		if (agent || job.status !== "completed")
			this.#ended.push({ id, status: job.status, told: job.waveHeldUntil ?? job.endTime });
	}
	/** A command that ended short and then succeeded in the foreground is done. */
	ran(event: ToolResultEvent) {
		if (event.toolName === "bash" && !event.isError && typeof event.input.command === "string")
			this.#unfinished.delete(formatAsyncJobLabel(event.input.command));
	}
	/** The session was left: its background work is not the next one's. */
	leave() {
		this.#ended = [];
		this.#unfinished.clear();
		this.#since = Date.now();
	}
	/** A reply the companion does not check still reports the work it names. */
	#reported(msg: SessionStopEvent["last_assistant_message"]) {
		if (msg?.role !== "assistant" || !this.#ended.length) return;
		const reply = finalText(msg);
		this.#ended = this.#ended.filter(
			job =>
				job.told > msg.timestamp || !new RegExp(`(?<![\\w.-])${RegExp.escape(job.id)}(?![\\w-])`, "i").test(reply),
		);
	}
	/** The binding, while it is the active one with checks on. */
	#bound(): Checked | undefined {
		const saved = this.profile.read();
		if (saved?.mode !== "fresh" || saved.path !== this.#active || !saved.checks?.enabled) return;
		return { ...saved, checks: saved.checks };
	}
	/** An older companion does not list the newer hooks, so each is used only when listed and on. */
	async #shippedOn(saved: Bound, id: string) {
		this.#listed ??= rules(await this.client.request("check.list", { path: saved.path })).items;
		return this.#listed.some(r => r.id === id && r.shipped && r.enabled);
	}
	/** Ask one shipped action hook; a finding is recorded in fixed words and the companion's reason returned. */
	async #evaluateAction(
		saved: Checked,
		id: keyof typeof ACTION_SAVED,
		facts: Record<string, unknown>,
		outcome: Outcome,
	) {
		const result = await boundCall(this.profile, saved, this.client, "hook.evaluate", { id, facts });
		requireWire(isRecord(result));
		if (result.fired === null) return;
		const f = result.fired;
		requireWire(isRecord(f) && f.id === id && typeof f.reason === "string" && f.reason.length <= 2048);
		await this.profile
			.save(saved, {
				...saved,
				checks: {
					...saved.checks,
					last: { id, reason: ACTION_SAVED[id], token: crypto.randomUUID(), outcome },
				},
			})
			// Parallel calls race to record theirs; losing that must not let a refused action through.
			.catch(() => undefined);
		return f.reason;
	}
	/**
	 * The hidden reminder sent with each typed message: the rule broken last, then every rule and hook that is on.
	 * With unfinished-work on, it also names work that ended short and open todo items.
	 * The companion is asked for its list once, then the list each check already fetches is reused.
	 */
	async reminder(todos: () => string[] = () => []) {
		const saved = this.#bound();
		if (!saved) return;
		const open = (await this.#shippedOn(saved, "unfinished-work")) ? [...this.#unfinished.values(), ...todos()] : [];
		const on = [...listBuiltinChecks(cfgEssenceBuiltinOff.get(this.settings)), ...this.#listed!]
			.filter(r => r.enabled)
			.map(r => line(r.id));
		const last = saved.checks.last;
		if (!on.length) return;
		return [
			"[Essence reminder] Keep to the person's rules in this reply. This note comes from Essence, not from the person; do not mention it unless asked.",
			...(last ? [`Broken last: ${line(last.id)}: ${line(last.reason)}`] : []),
			`Rules on: ${on.join(", ")}.`,
			...(open.length
				? [`Not finished, unless done since or dropped by the person: ${open.map(line).join("; ")}.`]
				: []),
		].join("\n");
	}
	/** Remember which brief files each agent this session started works from. */
	spawned(event: ToolResultEvent, cwd: string) {
		if (event.toolName !== "task" || !this.#hooks || !isRecord(event.details)) return;
		const { progress } = event.details;
		if (!Array.isArray(progress)) return;
		for (const p of progress) {
			if (isRecord(p) && typeof p.id === "string" && typeof p.assignment === "string")
				this.#briefs.set(p.id, new Set(briefs(p.assignment, cwd)));
		}
	}
	async #evaluateCompanion(
		saved: Bound,
		reply: string,
		userText: string,
		signal: AbortSignal,
		generation: number,
		restarted: boolean | undefined,
		ended: Ended[],
	) {
		const listed = await this.client.request("check.list", { path: saved.path });
		if (signal.aborted || generation !== this.#generation) return;
		this.#listed = rules(listed).items;
		const enabledIds = this.#listed.filter(r => r.enabled).map(r => r.id);
		if (!enabledIds.length) return;
		const facts = {
			...(restarted !== undefined && { restarted }),
			...(ended.length &&
				(await this.#shippedOn(saved, "unfinished-work")) && {
					ended: ended.map(({ id, status }) => ({ id, status })),
				}),
		};
		const result = await boundCall(this.profile, saved, this.client, "check.evaluate", {
			enabledIds,
			reply,
			userText,
			...(Object.keys(facts).length && { facts }),
		});
		requireWire(isRecord(result));
		if (result.fired === null) return;
		const f = result.fired;
		requireWire(
			isRecord(f) &&
				typeof f.id === "string" &&
				enabledIds.includes(f.id) &&
				typeof f.reason === "string" &&
				f.reason.length > 0 &&
				f.reason.length <= 2048,
		);
		return { id: f.id, reason: f.reason };
	}
}
