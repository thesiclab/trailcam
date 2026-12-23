import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isEnoent, logger, prompt } from "@oh-my-pi/pi-utils";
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

/** A line of the catch log the synthesis reviews between sessions. */
export type BehaviorLogEntry =
	| { kind: "catch"; time: string; session: string; agent: "main" | "sub"; behavior: string; note: string }
	| {
			kind: "answer";
			time: string;
			session: string;
			agent: "main" | "sub";
			behavior: string;
			verdict: BehaviorVerdict;
			text: string;
	  }
	| { kind: "owner"; time: string; session: string; text: string };

const BEHAVIOR_LINE = /^(?:[-*]\s+)?(B\d+)\s*:\s*(\S.*)$/;
/** An answer to a catch: a line of the agent's reply starting `B1 fix:` or `B1 wrong:`. */
const ANSWER_LINE = /^\s*(?:[-*]\s+)?\**(B\d+)\s+(fix|wrong)\**\s*:\s*(\S.*)$/gim;
/** Owner and answer text kept per log line; the synthesis needs the gist, not whole pastes. */
const LOG_TEXT_LIMIT = 1_000;
/** Newest log text sent to the synthesis, sized for a 32k-token model with room for the reply. */
const SYNTHESIS_INPUT_LIMIT = 60_000;
/** A synthesis lock older than this is left over from a crashed process. */
const STALE_LOCK_MS = 10 * 60_000;

/** Parse a behavior list: one `B<n>: text` per line; anything else makes the list invalid. */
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
	return behaviors.length > 0 ? behaviors : undefined;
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
		lock: path.join(dir, "synthesis.lock"),
	};
}

/** The user's list, or the shipped one when there is none or it cannot be read as a list. */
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

/** The advisor system-prompt block that lists the behaviors to catch. */
export function formatBehaviorsPrompt(behaviors: readonly Behavior[]): string {
	return prompt.render(behaviorsTemplate, { behaviors: formatBehaviorList(behaviors).trim() }).trim();
}

/** How a catch tells the agent to answer it; shared by the delivered advisory and every hold. */
export function behaviorAnswerGuidance(id: string): string {
	return `answer before you continue: a line starting "${id} fix:" with what you change, or "${id} wrong:" with why the catch is wrong`;
}

function clip(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > LOG_TEXT_LIMIT ? `${trimmed.slice(0, LOG_TEXT_LIMIT)}…` : trimmed;
}

function visibleReplyText(message: AssistantMessage): string {
	let text = "";
	for (const part of message.content) if (part.type === "text") text += `${part.text}\n`;
	return text;
}

/** The answers to catches in one assistant message, first answer per ID. */
export function parseBehaviorAnswers(
	message: AssistantMessage,
): { behavior: string; verdict: BehaviorVerdict; text: string }[] {
	const answers = new Map<string, { behavior: string; verdict: BehaviorVerdict; text: string }>();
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
	behavior: string;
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

	get size(): number {
		return this.#open.size;
	}

	/** Open (or re-open) the catch for `behavior`. */
	open(behavior: string, note: string, now = Date.now()): void {
		this.#open.set(behavior, { behavior, note, raisedAt: now, restated: false });
	}

	/** Close every open catch `message` answers; only a message written after the catch counts. */
	answer(message: AssistantMessage): { behavior: string; verdict: BehaviorVerdict; text: string }[] {
		if (this.#open.size === 0) return [];
		const closed: { behavior: string; verdict: BehaviorVerdict; text: string }[] = [];
		for (const answer of parseBehaviorAnswers(message)) {
			const open = this.#open.get(answer.behavior);
			if (!open || message.timestamp < open.raisedAt) continue;
			this.#open.delete(answer.behavior);
			closed.push(answer);
		}
		return closed;
	}

	/** Why a tool call is refused while catches are open, or undefined when none are. */
	holdReason(): string | undefined {
		if (this.#open.size === 0) return undefined;
		const lines = [...this.#open.values()].map(
			c => `- ${c.behavior}: ${c.note}\n  To go on, ${behaviorAnswerGuidance(c.behavior)}.`,
		);
		return `Held by the advisor: answer ${this.#open.size === 1 ? "this catch" : "these catches"} in your reply text first. You may answer and make the fix in the same message.\n${lines.join("\n")}`;
	}

	/** Open catches the agent had a chance to answer and has not been reminded of; marks them reminded. */
	takeUnrestated(before: number): { behavior: string; note: string }[] {
		const due: { behavior: string; note: string }[] = [];
		for (const c of this.#open.values()) {
			if (c.restated || c.raisedAt > before) continue;
			c.restated = true;
			due.push({ behavior: c.behavior, note: c.note });
		}
		return due;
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
		if (entry.kind !== "catch") entry = { ...entry, text: clip(entry.text) };
		const line = `${JSON.stringify(entry)}\n`;
		this.#writes = this.#writes.then(async () => {
			try {
				await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
				await fs.promises.appendFile(this.#file, line);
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

function renderLog(entries: readonly BehaviorLogEntry[]): string {
	const sessions = new Map<string, string[]>();
	for (const entry of entries) {
		const lines = sessions.get(entry.session) ?? [];
		if (entry.kind === "catch") lines.push(`[catch ${entry.behavior}${entry.agent === "sub" ? ", subagent" : ""}] ${entry.note}`);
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
	| { status: "skipped"; reason: "no-log" | "locked" | "no-past-sessions" }
	| { status: "rejected"; reply: string }
	| { status: "updated"; before: Behavior[]; after: Behavior[] };

async function takeLock(file: string): Promise<boolean> {
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	try {
		await (await fs.promises.open(file, "wx")).close();
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	const stat = await fs.promises.stat(file).catch(() => undefined);
	if (!stat || Date.now() - stat.mtimeMs < STALE_LOCK_MS) return false;
	await fs.promises.rm(file, { force: true });
	return takeLock(file);
}

/**
 * Review the catch log from past sessions and rewrite the behavior list.
 * Reviewed entries move to the history file; a reply that is not a valid list
 * leaves the list and the log as they were.
 */
export async function synthesizeBehaviors(options: BehaviorSynthesisOptions): Promise<BehaviorSynthesisResult> {
	const paths = behaviorPaths(options.configDir);
	let raw: string;
	try {
		raw = await fs.promises.readFile(paths.log, "utf8");
	} catch (err) {
		if (isEnoent(err)) return { status: "skipped", reason: "no-log" };
		throw err;
	}
	if (!(await takeLock(paths.lock))) return { status: "skipped", reason: "locked" };
	try {
		const consumed = Buffer.byteLength(raw);
		const past = parseLog(raw).filter(entry => entry.session !== options.currentSession);
		if (past.length === 0) return { status: "skipped", reason: "no-past-sessions" };
		const before = loadBehaviors(options.configDir);
		const input = `Current list:\n${formatBehaviorList(before)}\nLog:\n${renderLog(past)}`;
		const reply = await options.complete(synthesisPrompt, input);
		const after = parseBehaviorList(reply.replace(/^```\w*\n?|```\s*$/gm, ""));
		if (!after) return { status: "rejected", reply };
		await fs.promises.writeFile(paths.list, formatBehaviorList(after));
		await fs.promises.appendFile(paths.reviewed, past.map(entry => `${JSON.stringify(entry)}\n`).join(""));
		// Keep this session's entries and anything appended while the model ran.
		const now = await fs.promises.readFile(paths.log);
		const kept = parseLog(raw)
			.filter(entry => entry.session === options.currentSession)
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await fs.promises.writeFile(paths.log, kept + now.subarray(consumed).toString("utf8"));
		return { status: "updated", before, after };
	} finally {
		await fs.promises.rm(paths.lock, { force: true });
	}
}
