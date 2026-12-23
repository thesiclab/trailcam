import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isEnoent, logger, prompt } from "@oh-my-pi/pi-utils";
import { tryAcquireFileLock, withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import defaultBehaviorList from "../prompts/advisor/behavior-list.md" with { type: "text" };
import behaviorsTemplate from "../prompts/advisor/behaviors.md" with { type: "text" };
import synthesisPrompt from "../prompts/advisor/behavior-synthesis.md" with { type: "text" };

/** One behavior the advisor catches, e.g. `{ id: "B1", text: "lots of reading with nothing built" }`. */
export interface Behavior {
	id: string;
	text: string;
}

/** How the agent answered a catch: it changes course, or it says the catch is wrong. */
export type BehaviorVerdict = "fix" | "wrong";

/** What the catch log records: a catch, the agent's answer to it, or a follow-up message from the owner. */
export type BehaviorEvent =
	| { kind: "catch"; agent: "main" | "sub"; behavior: string; note: string }
	| { kind: "answer"; agent: "main" | "sub"; behavior: string; verdict: BehaviorVerdict; text: string }
	| { kind: "owner"; text: string };

/** A line of the catch log the synthesis reviews between sessions. */
export type BehaviorLogEntry = BehaviorEvent & { time: string; session: string };

const BEHAVIOR_LINE = /^(?:[-*]\s+)?(B\d+)\s*:\s*(\S.*)$/;
/** An answer to a catch: a line of the agent's reply starting `B1 fix:` or `B1 wrong:`. */
const ANSWER_LINE = /^\s*(?:[-*]\s+)?\**(B\d+)\s+(fix|wrong)\**\s*:\s*(\S.*)$/gim;
/** Characters of owner and answer text kept per log line; the synthesis needs the gist, not whole pastes. */
const LOG_TEXT_LIMIT = 1_000;
/** Newest log text sent to the synthesis, sized for a 32k-token model with room for the reply. */
const SYNTHESIS_INPUT_LIMIT = 60_000;

/** Parse a behavior list: one `B<n>: text` per line; any other text makes the list invalid. */
export function parseBehaviorList(text: string): Behavior[] | undefined {
	const behaviors: Behavior[] = [];
	const ids = new Set<string>();
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const match = BEHAVIOR_LINE.exec(line);
		if (!match) return undefined;
		const id = match[1]!.toUpperCase();
		if (ids.has(id)) return undefined;
		ids.add(id);
		behaviors.push({ id, text: match[2]!.trim() });
	}
	return behaviors;
}

export function formatBehaviorList(behaviors: readonly Behavior[]): string {
	return `${behaviors.map(b => `${b.id}: ${b.text}`).join("\n")}\n`;
}

/** The shipped starting list. */
export function defaultBehaviors(): Behavior[] {
	return parseBehaviorList(defaultBehaviorList)!;
}

/** Where the editable list, the catch log and its reviewed history live under the user config dir. */
export function behaviorPaths(configDir: string) {
	const dir = path.join(configDir, "advisor");
	return {
		dir,
		list: path.join(dir, "behaviors.md"),
		log: path.join(dir, "catches.jsonl"),
		reviewed: path.join(dir, "catches-reviewed.jsonl"),
	};
}

/** The user's list (an empty file turns catches off), or the shipped one when there is none or it cannot be read as a list. */
export function loadBehaviors(configDir: string | undefined): Behavior[] {
	if (!configDir) return defaultBehaviors();
	const file = behaviorPaths(configDir).list;
	try {
		const parsed = parseBehaviorList(fs.readFileSync(file, "utf8"));
		if (parsed) return parsed;
		logger.warn("advisor behavior list is not one `B<n>: text` per line; using the shipped list", { file });
	} catch (err) {
		if (!isEnoent(err)) logger.warn("advisor behavior list unreadable; using the shipped list", { file, err });
	}
	return defaultBehaviors();
}

/** The advisor system-prompt block that lists the behaviors to catch, or undefined for an empty list. */
export function formatBehaviorsPrompt(behaviors: readonly Behavior[]): string | undefined {
	if (behaviors.length === 0) return undefined;
	return prompt.render(behaviorsTemplate, { behaviors: formatBehaviorList(behaviors).trim() }).trim();
}

/** How a catch tells the agent to answer it; shared by the delivered advisory and every hold. */
export function behaviorAnswerGuidance(id: string): string {
	return `answer before you continue: a line starting "${id} fix:" with what you change, or "${id} wrong:" with why the catch is wrong`;
}

/** Trim a log text to its gist. */
export function clipLogText(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > LOG_TEXT_LIMIT ? `${trimmed.slice(0, LOG_TEXT_LIMIT)}…` : trimmed;
}

function visibleReplyText(message: AssistantMessage): string {
	let text = "";
	for (const part of message.content) if (part.type === "text") text += `${part.text}\n`;
	return text;
}

/** One answer to a catch. */
export interface BehaviorAnswer {
	behavior: string;
	verdict: BehaviorVerdict;
	text: string;
}

/** The answers to catches in one assistant message, first answer per ID. */
export function parseBehaviorAnswers(message: AssistantMessage): BehaviorAnswer[] {
	const answers = new Map<string, BehaviorAnswer>();
	for (const match of visibleReplyText(message).matchAll(ANSWER_LINE)) {
		const behavior = match[1]!.toUpperCase();
		if (answers.has(behavior)) continue;
		answers.set(behavior, {
			behavior,
			verdict: match[2]!.toLowerCase() as BehaviorVerdict,
			text: match[3]!.trim(),
		});
	}
	return [...answers.values()];
}

interface OpenCatch {
	note: string;
	raisedAt: number;
	restated: boolean;
}

/**
 * Catches the agent has not answered yet. While one is open the agent's tool
 * calls are refused and its final reply is held once, until a reply line
 * answers it (`B1 fix: …` or `B1 wrong: …`).
 */
export class BehaviorCatches {
	#open = new Map<string, OpenCatch>();

	/** Open the catch for `behavior`; false when it is already waiting for an answer. */
	open(behavior: string, note: string, now = Date.now()): boolean {
		if (this.#open.has(behavior)) return false;
		this.#open.set(behavior, { note, raisedAt: now, restated: false });
		return true;
	}

	/** Close every open catch `message` answers; only a message started after the catch counts. */
	answer(message: AssistantMessage): BehaviorAnswer[] {
		if (this.#open.size === 0) return [];
		return parseBehaviorAnswers(message).filter(answer => {
			const open = this.#open.get(answer.behavior);
			return open !== undefined && message.timestamp >= open.raisedAt && this.#open.delete(answer.behavior);
		});
	}

	/** Why the agent may not go on, or undefined when no catch is open. */
	holdReason(): string | undefined {
		if (this.#open.size === 0) return undefined;
		const lines = Array.from(
			this.#open,
			([id, open]) => `- ${open.note}\n  To go on, ${behaviorAnswerGuidance(id)}.`,
		);
		return `Held by the advisor: answer ${this.#open.size === 1 ? "this catch" : "these catches"} in your visible reply text first. You may answer and make the fix in the same message.\n${lines.join("\n")}`;
	}

	/**
	 * Why `reply` may not be the agent's last word: it was started after a catch
	 * and does not answer it. Each catch holds a final reply once; it stays open,
	 * so tool calls keep being refused.
	 */
	holdFinalReply(reply: AssistantMessage): string | undefined {
		let due = false;
		for (const open of this.#open.values()) {
			if (open.restated || open.raisedAt > reply.timestamp) continue;
			open.restated = true;
			due = true;
		}
		return due ? this.holdReason() : undefined;
	}

	clear(): void {
		this.#open.clear();
	}
}

/** Append-only catch log under the user config dir; failures are logged, never thrown. */
export class BehaviorLog {
	readonly #file: string;
	#writes: Promise<void> = Promise.resolve();

	constructor(configDir: string) {
		this.#file = behaviorPaths(configDir).log;
	}

	append(entry: BehaviorLogEntry): void {
		const line = `${JSON.stringify(entry)}\n`;
		this.#writes = this.#writes.then(async () => {
			try {
				await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
				await withFileLock(this.#file, () => fs.promises.appendFile(this.#file, line, { mode: 0o600 }));
			} catch (err) {
				logger.warn("advisor catch log write failed", { file: this.#file, err: String(err) });
			}
		});
	}

	/** Resolves once every append so far has landed. */
	flushed(): Promise<void> {
		return this.#writes;
	}
}

function parseLog(text: string): BehaviorLogEntry[] {
	const entries: BehaviorLogEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as BehaviorLogEntry);
		} catch {
			// A torn last line from a crashed writer: skip it.
		}
	}
	return entries;
}

function formatLog(entries: readonly BehaviorLogEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

function renderLog(entries: readonly BehaviorLogEntry[]): string {
	const sessions = new Map<string, string[]>();
	for (const entry of entries) {
		const lines = sessions.get(entry.session) ?? [];
		if (entry.kind === "catch")
			lines.push(`[catch ${entry.behavior}${entry.agent === "sub" ? ", subagent" : ""}] ${entry.note}`);
		else if (entry.kind === "answer") lines.push(`[agent answered ${entry.behavior} ${entry.verdict}] ${entry.text}`);
		else lines.push(`[owner] ${entry.text}`);
		sessions.set(entry.session, lines);
	}
	const blocks: string[] = [];
	let n = 0;
	for (const lines of sessions.values()) blocks.push(`Session ${++n}:\n${lines.join("\n")}`);
	let text = blocks.join("\n\n");
	if (text.length > SYNTHESIS_INPUT_LIMIT) text = `…\n${text.slice(text.length - SYNTHESIS_INPUT_LIMIT)}`;
	return text;
}

export interface BehaviorSynthesisOptions {
	configDir: string;
	/** Entries from this session stay in the log for a later synthesis. */
	currentSession: string;
	/** One model call: system prompt and input in, reply text out. */
	complete(systemPrompt: string, input: string): Promise<string>;
}

/** What one synthesis did. */
export type BehaviorSynthesisResult =
	| { status: "skipped"; reason: "locked" | "no-past-sessions" | "list-edited" }
	| { status: "rejected"; reply: string }
	| { status: "updated"; before: Behavior[]; after: Behavior[] };

/**
 * Review the catch log from past sessions and rewrite the behavior list.
 * Reviewed entries move to the history file; a reply that is not a valid list,
 * or a list edited while the model ran, leaves the list and the log as they were.
 */
export async function synthesizeBehaviors(options: BehaviorSynthesisOptions): Promise<BehaviorSynthesisResult> {
	const paths = behaviorPaths(options.configDir);
	if (!fs.existsSync(paths.log)) return { status: "skipped", reason: "no-past-sessions" };
	const lock = tryAcquireFileLock(paths.list);
	if (!lock) return { status: "skipped", reason: "locked" };
	try {
		const raw = await fs.promises.readFile(paths.log);
		const isPast = (entry: BehaviorLogEntry) => entry.session !== options.currentSession;
		const entries = parseLog(raw.toString("utf8"));
		const past = entries.filter(isPast);
		const before = loadBehaviors(options.configDir);
		if (past.length === 0 || before.length === 0) return { status: "skipped", reason: "no-past-sessions" };
		const input = `Current list:\n${formatBehaviorList(before)}\nLog:\n${renderLog(past)}`;
		const reply = await options.complete(synthesisPrompt, input);
		const after = parseBehaviorList(reply.replace(/^```\w*\s*$/gm, ""));
		if (!after?.length) return { status: "rejected", reply };
		if (formatBehaviorList(loadBehaviors(options.configDir)) !== formatBehaviorList(before)) {
			return { status: "skipped", reason: "list-edited" };
		}
		await fs.promises.writeFile(paths.list, formatBehaviorList(after));
		await withFileLock(paths.log, async () => {
			// Keep this session's entries and anything appended while the model ran.
			const appended = (await fs.promises.readFile(paths.log)).subarray(raw.length).toString("utf8");
			await fs.promises.appendFile(paths.reviewed, formatLog(past), { mode: 0o600 });
			await fs.promises.writeFile(paths.log, formatLog(entries.filter(entry => !isPast(entry))) + appended);
		});
		return { status: "updated", before, after };
	} finally {
		lock.release();
	}
}
