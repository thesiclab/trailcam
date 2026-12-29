import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@thesiclab/trailcam-ai";
import { isEnoent, logger, prompt } from "@thesiclab/trailcam-utils";
import { tryAcquireFileLock, withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import defaultBehaviorList from "../prompts/advisor/behavior-list.md" with { type: "text" };
import behaviorsTemplate from "../prompts/advisor/behaviors.md" with { type: "text" };
import synthesisPrompt from "../prompts/advisor/behavior-synthesis.md" with { type: "text" };
import { writeFileAtomically } from "../utils/atomic-file";

/** Source of the notice that shows what the review between sessions changed in the list. */
export const BEHAVIOR_LIST_NOTICE_SOURCE = "advisor-behaviors";

/** One behavior the advisor catches, e.g. `{ id: "B1", text: "lots of reading with nothing built" }`. */
export interface Behavior {
	id: string;
	text: string;
}

/** How the agent answered a catch: it changes course, or it says the catch is wrong. */
export type BehaviorVerdict = "fix" | "wrong";

/** What the catch log records: a catch, the agent's answer to it or that none came, or a follow-up the owner typed. */
export type BehaviorEvent =
	| { kind: "catch"; agent: "main" | "sub"; behavior: string; note: string }
	| { kind: "answer"; agent: "main" | "sub"; behavior: string; verdict: BehaviorVerdict; text: string }
	| { kind: "unanswered"; agent: "main" | "sub"; behavior: string }
	| { kind: "owner"; text: string };

/** A line of the catch log the synthesis reviews between sessions. */
export type BehaviorLogEntry = BehaviorEvent & { time: string; session: string };

const BEHAVIOR_LINE = /^(?:[-*]\s+)?(B\d+)\s*:\s*(\S.*)$/;
/** Markdown and quoting an agent may put around the parts of an answer line. */
const DECOR = "[ \\t*_`\"'>#()\\[\\]]{0,8}";
/** An answer to a catch: a line of the agent's reply such as `B1 fix: …`, `**B1 wrong:** …` or `B1: fixed - …`. */
const ANSWER_LINE = new RegExp(
	`^${DECOR}(?:(?:[-•]|\\d+[.)])[ \\t]+)?${DECOR}(B\\d+)${DECOR}[:,–—-]?${DECOR}(fix|wrong)(?:ed)?${DECOR}[:,–—-]${DECOR}(\\S.*)$`,
	"gim",
);
/** Characters of owner and answer text kept per log line; the synthesis needs the gist, not whole pastes. */
const LOG_TEXT_LIMIT = 1_000;
/** Newest log text sent to the synthesis, sized for a 32k-token model with room for the reply. */
const SYNTHESIS_INPUT_LIMIT = 60_000;
/** Log size that drops the older half: far more than one review reads. */
const LOG_FILE_LIMIT = 256 * 1024;
/** Refused messages after which an unanswered catch is dropped. */
const MAX_REFUSED_MESSAGES = 3;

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

/** Where the editable list and the catch log live under the user config dir. */
export function behaviorPaths(configDir: string) {
	const dir = path.join(configDir, "advisor");
	return {
		dir,
		list: path.join(dir, "behaviors.md"),
		log: path.join(dir, "catches.jsonl"),
	};
}

/** The user's list file as text, undefined when there is none. */
function readListFile(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** The user's list (an empty file turns catches off), or the shipped one when there is none or it cannot be read as a list. */
export function loadBehaviors(configDir: string | undefined): Behavior[] {
	if (!configDir) return defaultBehaviors();
	const file = behaviorPaths(configDir).list;
	try {
		const text = readListFile(file);
		if (text === undefined) return defaultBehaviors();
		const parsed = parseBehaviorList(text);
		if (parsed) return parsed;
		logger.warn("advisor behavior list is not one `B<n>: text` per line; using the shipped list", { file });
	} catch (err) {
		logger.warn("advisor behavior list unreadable; using the shipped list", { file, err: String(err) });
	}
	return defaultBehaviors();
}

/** The advisor system-prompt block that lists the behaviors to catch, or undefined for an empty list. */
export function formatBehaviorsPrompt(behaviors: readonly Behavior[]): string | undefined {
	if (behaviors.length === 0) return undefined;
	return prompt.render(behaviorsTemplate, { behaviors: formatBehaviorList(behaviors).trim() }).trim();
}

/**
 * How a catch tells the agent to answer it; shared by the delivered advisory and
 * every hold. A catch can land after the final reply, and callers deliver only
 * the last message, so the answer must carry that reply again.
 */
export function behaviorAnswerGuidance(id: string): string {
	return `answer before you continue: a line starting "${id} fix:" with what you change, or "${id} wrong:" with why the catch is wrong. If you had already given your final reply, write that whole reply again below the line, in the same message: only your last message is delivered`;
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
	refused: number;
	restated: boolean;
}

/**
 * Catches the agent has not answered yet. While one is open the agent's tool
 * calls are refused and its final reply is held once, until a reply line
 * answers it (`B1 fix: …` or `B1 wrong: …`), the owner writes again, or
 * {@link MAX_REFUSED_MESSAGES} messages were refused.
 */
export class BehaviorCatches {
	#open = new Map<string, OpenCatch>();
	/** Behaviors not raised again until the owner writes: answered `wrong`, or never answered. Value: when. */
	#closed = new Map<string, number>();
	#lastRefused: AssistantMessage | undefined;

	get size(): number {
		return this.#open.size;
	}

	/** Open the catch for `behavior`; false while it waits for an answer or is closed until the owner writes. */
	open(behavior: string, note: string): boolean {
		if (this.#open.has(behavior) || this.#closed.has(behavior)) return false;
		this.#open.set(behavior, { note, raisedAt: Date.now(), refused: 0, restated: false });
		return true;
	}

	/** The owner wrote at `at`: their word overrides every older catch and reopens what was closed. */
	ownerWrote(at: number): void {
		for (const [id, open] of this.#open) if (open.raisedAt < at) this.#open.delete(id);
		for (const [id, closedAt] of this.#closed) if (closedAt < at) this.#closed.delete(id);
	}

	/** Close every open catch `message` answers; only a message started after the catch counts. */
	answer(message: AssistantMessage): BehaviorAnswer[] {
		if (this.#open.size === 0) return [];
		return parseBehaviorAnswers(message).filter(({ behavior, verdict }) => {
			const open = this.#open.get(behavior);
			if (!open || message.timestamp < open.raisedAt) return false;
			this.#open.delete(behavior);
			if (verdict === "wrong") this.#closed.set(behavior, Date.now());
			return true;
		});
	}

	/** Drop and return the catches that already refused their share of messages, unless `message` is the last of them. */
	expire(message: AssistantMessage): string[] {
		if (message === this.#lastRefused) return [];
		const expired: string[] = [];
		for (const [id, open] of this.#open) {
			if (open.refused < MAX_REFUSED_MESSAGES) continue;
			this.#open.delete(id);
			this.#closed.set(id, Date.now());
			expired.push(id);
		}
		return expired;
	}

	/** Why the tool calls of `message` are refused, or undefined when no catch is open. */
	refuse(message: AssistantMessage): string | undefined {
		if (this.#open.size === 0) return undefined;
		if (message !== this.#lastRefused) {
			this.#lastRefused = message;
			for (const open of this.#open.values()) open.refused++;
		}
		return this.#holdReason();
	}

	/** Why `reply` may not be the agent's last word: it was started after a catch and does not answer it. Once per catch. */
	holdFinalReply(reply: AssistantMessage): string | undefined {
		let due = false;
		for (const open of this.#open.values()) {
			if (open.restated || open.raisedAt > reply.timestamp) continue;
			open.restated = true;
			due = true;
		}
		return due ? this.#holdReason() : undefined;
	}

	#holdReason(): string {
		const lines = Array.from(
			this.#open,
			([id, open]) => `- ${open.note}\n  To go on, ${behaviorAnswerGuidance(id)}.`,
		);
		return `Held by the advisor: answer ${this.#open.size === 1 ? "this catch" : "these catches"} in your visible reply text first. You may answer and make the fix in the same message.\n${lines.join("\n")}`;
	}

	clear(): void {
		this.#open.clear();
		this.#closed.clear();
	}
}

/** Catch log under the user config dir, newest entries kept; failures are logged, never thrown. */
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
				await fs.promises.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
				await withFileLock(this.#file, async () => {
					await fs.promises.appendFile(this.#file, line, { mode: 0o600 });
					if ((await fs.promises.stat(this.#file)).size <= LOG_FILE_LIMIT) return;
					const text = await fs.promises.readFile(this.#file, "utf8");
					await writeFileAtomically(this.#file, text.slice(text.indexOf("\n", text.length / 2) + 1));
				});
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

function parseLogLine(line: string): BehaviorLogEntry | undefined {
	try {
		return JSON.parse(line) as BehaviorLogEntry;
	} catch {
		// A torn last line from a crashed writer: skip it.
		return undefined;
	}
}

/** A line inside an entry's text that looks like the log itself. */
const FORGED_LOG_LINE = /^.*(?:\[(?:owner|catch|agent)\b|\bSession \d+:).*$/gim;

/**
 * One line per entry, its text JSON-quoted, so no text can pass for another
 * entry. Models read a quoted `[owner]` line as the owner's word all the same,
 * so lines that imitate the log are left out.
 */
function renderLogEntry(entry: BehaviorLogEntry): string {
	const quote = (text: string) =>
		JSON.stringify(text.replace(/[\r\u0085\u2028\u2029]/g, "\n").replace(FORGED_LOG_LINE, "…"));
	switch (entry.kind) {
		case "catch":
			return `[catch ${entry.behavior}${entry.agent === "sub" ? ", subagent" : ""}] ${quote(entry.note)}`;
		case "answer":
			return `[agent answered ${entry.behavior} ${entry.verdict}] ${quote(entry.text)}`;
		case "unanswered":
			return `[agent did not answer ${entry.behavior}]`;
		case "owner":
			return `[owner] ${quote(entry.text)}`;
	}
}

function renderLog(entries: readonly BehaviorLogEntry[]): string {
	const sessions = new Map<string, string[]>();
	let size = 0;
	// Newest first, so the limit drops the oldest whole entries.
	for (const entry of entries.toReversed()) {
		const line = renderLogEntry(entry);
		size += line.length + 1;
		if (size > SYNTHESIS_INPUT_LIMIT) break;
		const lines = sessions.get(entry.session);
		if (lines) lines.unshift(line);
		else sessions.set(entry.session, [line]);
	}
	return [...sessions.values()]
		.reverse()
		.map((lines, index) => `Session ${index + 1}:\n${lines.join("\n")}`)
		.join("\n\n");
}

/** The list in a model reply: text before its first line and code fences are ignored. */
function parseReplyList(reply: string): Behavior[] | undefined {
	const lines = reply.split("\n").filter(line => !/^\s*```/.test(line));
	const start = lines.findIndex(line => BEHAVIOR_LINE.test(line.trim()));
	return start === -1 ? undefined : parseBehaviorList(lines.slice(start).join("\n"));
}

/** What changed between two lists, one line per added or reworded behavior. */
export function describeListChanges(before: readonly Behavior[], after: readonly Behavior[]): string[] {
	const old = new Map(before.map(b => [b.id, b.text]));
	return after.flatMap(({ id, text }) => {
		const was = old.get(id);
		if (was === undefined) return [`added ${id}: ${text}`];
		return was === text ? [] : [`changed ${id}: ${text} (was: ${was})`];
	});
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
	| { status: "skipped"; reason: "locked" | "nothing-to-review" | "invalid-list" | "list-edited" }
	| { status: "rejected"; reply: string }
	| { status: "updated"; before: Behavior[]; after: Behavior[] };

/**
 * Review the catch log from past sessions and rewrite the behavior list, then
 * drop the reviewed entries. A list file that is not a valid list or changed
 * while the model ran, and a reply that is not a list or lacks one of its
 * behaviors, leave the list and the log as they were: only the owner removes a
 * behavior.
 */
export async function synthesizeBehaviors(options: BehaviorSynthesisOptions): Promise<BehaviorSynthesisResult> {
	const paths = behaviorPaths(options.configDir);
	if (!fs.existsSync(paths.log)) return { status: "skipped", reason: "nothing-to-review" };
	const lock = tryAcquireFileLock(paths.list);
	if (!lock) return { status: "skipped", reason: "locked" };
	try {
		const own = readListFile(paths.list);
		const before = own === undefined ? defaultBehaviors() : parseBehaviorList(own);
		if (!before) return { status: "skipped", reason: "invalid-list" };
		const reviewed = new Set<string>();
		const past: BehaviorLogEntry[] = [];
		for (const line of (await fs.promises.readFile(paths.log, "utf8")).split("\n")) {
			const entry = parseLogLine(line);
			if (!entry || entry.session === options.currentSession) continue;
			reviewed.add(line);
			past.push(entry);
		}
		if (past.length === 0 || before.length === 0) return { status: "skipped", reason: "nothing-to-review" };
		const input = `Current list:\n${formatBehaviorList(before)}\nLog:\n${renderLog(past)}`;
		const reply = await options.complete(synthesisPrompt, input);
		const after = parseReplyList(reply);
		if (!after || before.some(({ id }) => !after.some(b => b.id === id))) return { status: "rejected", reply };
		if (readListFile(paths.list) !== own) return { status: "skipped", reason: "list-edited" };
		// A linked list file stays a link.
		const target = own === undefined ? paths.list : await fs.promises.realpath(paths.list);
		await writeFileAtomically(target, formatBehaviorList(after));
		await withFileLock(paths.log, async () => {
			// Keep this session's entries and anything appended while the model ran.
			const lines = (await fs.promises.readFile(paths.log, "utf8")).split("\n");
			await writeFileAtomically(paths.log, lines.filter(line => !reviewed.has(line)).join("\n"));
		});
		return { status: "updated", before, after };
	} finally {
		lock.release();
	}
}
