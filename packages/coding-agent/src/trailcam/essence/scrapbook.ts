import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, logger } from "@thesiclab/trailcam-utils";
import { type FileLockHandle, isFileLockHeld, tryAcquireFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { EssenceError } from "./client";
import type { EssenceProfile } from "./consent";
import type { ChangedLines, Content, Item, Replacement, ScrapbookNote } from "./content";
import sorterPrompt from "./scrapbook-sorter.md" with { type: "text" };

/** One folder for all profiles: two of them can share a store. No profile name starts with a dot. */
const chatsFolder = (profile: EssenceProfile) => path.join(path.dirname(path.dirname(profile.file)), ".open-chats");
const chatName = (sessionId: string) => new Bun.CryptoHasher("sha256").update(sessionId).digest("hex");
/** A lock file nobody holds is left over from a crash once it is this old; a younger one may be about to be locked. */
const leftoverMs = 60_000;

interface HeldChat {
	sessionId: string;
	file: string;
	lock: FileLockHandle;
}

/**
 * Shows every other Trailcam process that this chat is open, by a lock that the system drops when the process ends.
 * Each open chat has a file of its own, so a chat that is open twice stays open until both are closed. The folder
 * exists from the first scrapbook note on: before that, no chat has notes to protect.
 */
export class OpenChat {
	#held?: HeldChat;
	hold(profile: EssenceProfile, sessionId: string, create = false): void {
		if (this.#held?.sessionId === sessionId) return;
		const folder = chatsFolder(profile);
		if (create) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
		let next: HeldChat | undefined;
		if (fs.existsSync(folder)) {
			const file = path.join(folder, `${chatName(sessionId)}.${crypto.randomUUID()}`);
			const lock = tryAcquireFileLock(file);
			if (!lock) throw new Error("Could not mark this chat as open.");
			next = { sessionId, file, lock };
		}
		this.release();
		this.#held = next;
	}
	release(): void {
		const held = this.#held;
		this.#held = undefined;
		if (!held) return;
		fs.rmSync(`${held.file}.lock`, { force: true });
		held.lock.release();
	}
}

/** Whether a chat is open in any Trailcam process, also when that cannot be told. */
function isOpen(folder: string, sessionId: string): boolean {
	try {
		const own = `${chatName(sessionId)}.`;
		return fs
			.readdirSync(folder)
			.some(name => name.startsWith(own) && isFileLockHeld(path.join(folder, name.replace(/\.lock$/, ""))));
	} catch {
		return true;
	}
}

function removeLeftovers(folder: string): void {
	for (const name of fs.readdirSync(folder)) {
		if (!/^[0-9a-f]{64}\..+\.lock$/.test(name)) continue;
		const file = path.join(folder, name);
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		if (stat && Date.now() - stat.mtimeMs > leftoverMs && !isFileLockHeld(file.replace(/\.lock$/, "")))
			fs.rmSync(file, { force: true });
	}
}

export interface Sorting {
	profile: EssenceProfile;
	/** The new chat, whose own notes stay. */
	sessionId: string;
	store: Content;
	/** False once the chat, the consent or the learning state this run started with has changed. */
	valid(): boolean;
	fits(system: string, prompt: string): boolean;
	/** The model's answer, as JSON with the list `edits`. */
	ask(system: string, prompt: string): Promise<string>;
	/** Whether notes-guard reads a rule for the agent in these lines; undefined without a usable answer. */
	isRule(lines: ChangedLines, replace?: Replacement): Promise<boolean | undefined>;
	mask(text: string): string;
	/** The model that answers, for the record of a saved card. */
	model: { provider: string; id: string };
}

// What sorting asks and where it may save: this part and scrapbook-sorter.md decide it, nothing else does.
const kinds = ["landscape", "stroke", "brush"] as const;
const maxNotes = 32;
const maxPromptBytes = 150_000;
type Card = { title: string; words: string[]; text: string };
type Save =
	| { id: string; reason: string; replace: Replacement }
	| { id: string; reason: string; card: Card }
	| { entry: string };
type Page = { id: string; text: string; cards?: string };

/** The pages whose name, title or triggers these notes contain, most matched first. */
function pagesFor(items: readonly Item[], notes: readonly ScrapbookNote[]): string[] {
	const text = notes
		.map(note => note.text)
		.join("\n")
		.toLowerCase();
	return items
		.map(({ id, title, triggers = [] }) => ({
			id,
			score: [id.slice(id.indexOf(":") + 1), title, ...triggers].filter(
				word => word.trim() && text.includes(word.trim().toLowerCase()),
			).length,
		}))
		.filter(({ score }) => score)
		.sort((x, y) => y.score - x.score)
		.map(({ id }) => id);
}

async function readPage(store: Content, id: string): Promise<Page> {
	const text = (await store.readWhole(id)).raw;
	if (!id.startsWith("landscape:")) return { id, text };
	try {
		return { id, text, cards: (await store.readWhole(id.replace("landscape:", "cards:"))).raw };
	} catch (error) {
		// A landscape without cards has no such page.
		if (error instanceof EssenceError && error.code === "io_error") return { id, text };
		throw error;
	}
}

/** What the answer says about note `number`: its saves, none to delete it, undefined when it does not say. */
function decision(edits: readonly unknown[], number: number, pages: readonly Page[]): Save[] | undefined {
	const own = edits.filter(isRecord).filter(edit => edit.note === number);
	if (!own.length) return undefined;
	if (own.every(edit => edit.delete === true)) return [];
	const saves: Save[] = [];
	const entries: Save[] = [];
	for (const { id, reason, old, new: added, card, task, idea, text } of own) {
		const name = task ?? idea;
		if (typeof name === "string" && name.trim() && typeof text === "string" && text.trim()) {
			entries.push({ entry: `${task === undefined ? "Idea" : "Task"}: ${name.trim()}. ${text.trim()}` });
			continue;
		}
		if (typeof id !== "string" || typeof reason !== "string" || !pages.some(page => page.id === id)) return undefined;
		if (isRecord(card)) {
			const { title, words, text: lesson } = card;
			if (typeof title !== "string" || typeof lesson !== "string" || !Array.isArray(words)) return undefined;
			if (!id.startsWith("landscape:") || !words.every(word => typeof word === "string")) return undefined;
			saves.push({ id, reason, card: { title, words, text: lesson } });
		} else {
			// Sorting only adds: text that is on a page stays there.
			if (typeof old !== "string" || typeof added !== "string") return undefined;
			if (!old || old === added || !added.includes(old)) return undefined;
			saves.push({ id, reason, replace: { old, new: added } });
		}
	}
	// Last: when a save before it fails, the next sorting would add the entry a second time.
	return [...saves, ...entries];
}

async function allPages(store: Content): Promise<Item[]> {
	const items: Item[] = [];
	for (const kind of kinds) {
		let cursor: number | null = 0;
		while (cursor !== null) {
			const page = await store.list(kind, cursor);
			items.push(...page.items);
			cursor = page.next;
		}
	}
	return items;
}

/** Saves one thing from a note. Returns where, or undefined when it reads as a rule or cannot be checked. */
async function keep(sorting: Sorting, note: ScrapbookNote, save: Save): Promise<string | undefined> {
	const { store, isRule, profile, model } = sorting;
	if ("entry" in save) {
		if ((await isRule({ before: "", after: save.entry })) !== false) return undefined;
		await store.append(save.entry);
		return "the sketchbook";
	}
	const { id, reason } = save;
	if ("replace" in save) {
		const lines = await store.changedLines(id, save.replace);
		if ((await isRule(lines, save.replace)) !== false) return undefined;
		await store.save(id, reason, { replace: save.replace }, lines);
		return id;
	}
	const { title, words, text } = save.card;
	if ((await isRule({ before: "", after: [title, ...words, text].join("\n") })) !== false) return undefined;
	const at = Date.now();
	const source = {
		profileId: profile.name,
		sessionId: note.sessionId,
		branchId: "scrapbook",
		firstId: note.id,
		lastId: note.id,
		start: at,
		end: at,
	};
	const status = await store.propose(source, model, id, undefined, text, reason, true, true, { title, words });
	if (status !== "approved") throw new Error(`The card is ${status}.`);
	return id.replace("landscape:", "cards:");
}

/**
 * Sorts the notes of finished chats: saves what is useful, then deletes the note. A note stays when its chat is open,
 * when the answer does not say what to do with it, and when one of its saves fails or needs the person. Returns the
 * places that got something and the number of notes it came from.
 */
export async function sortScrapbook(sorting: Sorting): Promise<{ notes: number; places: string[] }> {
	const { store, valid, mask } = sorting;
	const places = new Set<string>();
	const kept = new Set<string>();
	const folder = chatsFolder(sorting.profile);
	// Held to the end: another chat that starts meanwhile leaves the notes to this one.
	const lock = fs.existsSync(folder) ? tryAcquireFileLock(path.join(folder, "sort")) : null;
	if (!lock) return { notes: 0, places: [] };
	try {
		removeLeftovers(folder);
		const finished = (note: ScrapbookNote) => note.sessionId !== sorting.sessionId && !isOpen(folder, note.sessionId);
		let waiting = (await store.scrapbookNotes()).filter(finished);
		const items = waiting.length ? await allPages(store) : [];
		while (waiting.length && valid()) {
			let batch = waiting.slice(0, maxNotes);
			let pages: Page[] = [];
			for (const id of pagesFor(items, batch)) pages.push(await readPage(store, id));
			const question = () =>
				JSON.stringify({
					requestHash: crypto.randomUUID().replaceAll("-", ""),
					notes: batch.map((note, i) => ({ note: i + 1, time: note.time, text: mask(note.text) })),
					// Text that is hidden here cannot be named as `old`, so such a save fails and the note stays.
					pages: pages.map(({ id, text, cards }) => ({ id, text: mask(text), cards: cards && mask(cards) })),
				});
			let prompt = question();
			let fits = true;
			while (Buffer.byteLength(prompt) > maxPromptBytes || !sorting.fits(sorterPrompt, prompt)) {
				if (batch.length > 1) {
					// Fewer notes first: a note must not be deleted because its page was left out.
					batch = batch.slice(0, Math.ceil(batch.length / 2));
					const ids = pagesFor(items, batch);
					pages = ids.flatMap(id => pages.filter(page => page.id === id));
				} else if (pages.length > 1) pages = pages.slice(0, -1);
				else {
					fits = false;
					break;
				}
				prompt = question();
			}
			waiting = waiting.slice(batch.length);
			if (!fits) continue;
			const answer: unknown = JSON.parse(await sorting.ask(sorterPrompt, prompt));
			const edits = isRecord(answer) && Array.isArray(answer.edits) ? answer.edits : [];
			for (const [i, note] of batch.entries()) {
				const saves = decision(edits, i + 1, pages);
				if (!saves) continue;
				try {
					let done = true;
					for (const save of saves) {
						const place = valid() && finished(note) ? await keep(sorting, note, save) : undefined;
						done = place !== undefined;
						if (!place) break;
						places.add(place);
						kept.add(note.id);
					}
					if (done && valid() && finished(note)) await store.removeScrapbookNotes([note.id]);
				} catch (error) {
					logger.debug("A scrapbook note stays", { error: String(error) });
				}
			}
		}
	} catch (error) {
		// What was saved before is still told.
		logger.debug("Sorting the scrapbook stopped", { error: String(error) });
	} finally {
		lock.release();
	}
	return { notes: kept.size, places: [...places] };
}
