import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EssenceClient, type WireRequest } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { Content, type ScrapbookNote } from "../../src/trailcam/essence/content";
import { OpenChat, sortScrapbook } from "../../src/trailcam/essence/scrapbook";
import { companion, realCompanion } from "./fixtures/real-companion";

const page =
	"# Garden\n\nLast updated: 2026-12-01\nTriggers: garden\n\n## What it is\n\nThe garden behind the house.\n\n## Now\n\n- The roses are red.\n";
const fact = "The garden gate sticks in the rain.";
const junk = "Looked at the garden plan twice.";
let root: string, profile: EssenceProfile, store: Content, client: EssenceClient;
let garden: string, sketches: string, scrapbook: ScrapbookNote[], failSave: boolean;
let chats: OpenChat[];

/** A small Essence in memory; with ESSENCE_TEST_COMPANION the real one runs instead. */
async function fakeCompanion({ id, op, args }: WireRequest): Promise<unknown> {
	const done = (result: unknown) => ({ v: 1, id, ok: true, result });
	switch (op) {
		case "browse.list":
			return done({
				items: args.kind === "landscape" ? [{ id: "landscape:garden", title: "Garden", triggers: ["garden"] }] : [],
				nextCursor: null,
			});
		case "browse.read":
			if (args.id === "cards:garden") return { v: 1, id, ok: false, error: { code: "io_error", message: "none" } };
			return done({
				id: args.id,
				text: args.id === "landscape:garden" ? garden : sketches,
				baseHash: "a".repeat(64),
				nextCursor: null,
			});
		case "sketch.append":
			sketches += `- ${args.text}\n`;
			return done({ id: "month:2026-12" });
		case "memory.save": {
			const { old, new: added } = args.replace as { old: string; new: string };
			garden = garden.replace(old, () => added);
			return done({ id: args.id, transactionId: "t" });
		}
		case "scrapbook.add": {
			const note = { id: crypto.randomUUID(), sessionId: String(args.sessionId), time: "", text: String(args.text) };
			scrapbook.push(note);
			return done({ id: note.id });
		}
		case "scrapbook.list":
			return done({ items: scrapbook, nextCursor: null });
		case "scrapbook.remove":
			scrapbook = scrapbook.filter(note => !(args.ids as string[]).includes(note.id));
			return done({ removed: 1 });
		default:
			throw new Error(`unexpected ${op}`);
	}
}

beforeEach(async () => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tc-scrapbook-")));
	profile = new EssenceProfile(root, "test", path.join(root, "project"));
	fs.mkdirSync(path.dirname(profile.file), { recursive: true, mode: 0o700 });
	garden = page;
	sketches = "";
	scrapbook = [];
	failSave = false;
	chats = [];
	client = new EssenceClient(async request =>
		failSave && request.op === "memory.save"
			? { v: 1, id: request.id, ok: false, error: { code: "io_error", message: "disk" } }
			: (companion ? realCompanion : fakeCompanion)(request),
	);
	const folder = path.join(root, "store");
	if (companion) {
		await client.create(folder, "personal");
		fs.mkdirSync(path.join(folder, "landscapes"), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(folder, "landscapes", "garden.md"), page, { mode: 0o600 });
	}
	store = new Content(client, folder, undefined, () => {});
});
afterEach(() => {
	for (const chat of chats) chat.release();
	fs.rmSync(root, { recursive: true, force: true });
});

/** A chat that writes these notes; it stays open until it is released. */
async function chat(sessionId: string, ...notes: string[]) {
	const open = new OpenChat();
	chats.push(open);
	open.hold(profile, sessionId, true);
	for (const text of notes) await store.addScrapbookNote(sessionId, text);
	return open;
}
/** The fake model: it saves the fact and deletes everything else. */
async function model(_system: string, prompt: string) {
	const { notes } = JSON.parse(prompt) as { notes: { note: number; text: string }[] };
	return JSON.stringify({
		edits: notes.map(({ note, text }) =>
			text === fact
				? {
						note,
						id: "landscape:garden",
						old: "- The roses are red.",
						new: `- The roses are red.\n- ${fact}`,
						reason: "It is about the garden.",
					}
				: { note, delete: true },
		),
	});
}
const sort = (ask = model, isRule: () => Promise<boolean | undefined> = async () => false) =>
	sortScrapbook({
		profile,
		sessionId: "new",
		store,
		valid: () => true,
		fits: () => true,
		ask,
		isRule,
		mask: text => text,
		model: { provider: "fixture", id: "example" },
	});
const left = async () => (await store.scrapbookNotes()).map(note => note.text);
const gardenNow = async () => (await store.readWhole("landscape:garden")).raw;

test("a useful note is on its page before it is deleted, and a useless one is only deleted", async () => {
	(await chat("finished", fact, junk)).release();
	expect(await sort()).toEqual({ notes: 1, places: ["landscape:garden"] });
	expect(await gardenNow()).toContain(fact);
	expect(await gardenNow()).not.toContain(junk);
	expect(await left()).toEqual([]);
});

test("something about a task goes in the sketchbook under its name", async () => {
	(await chat("finished", "The fence still needs a second coat.")).release();
	const answer = { edits: [{ note: 1, task: "Paint the fence", text: "It still needs a second coat." }] };
	expect(await sort(async () => JSON.stringify(answer))).toEqual({ notes: 1, places: ["the sketchbook"] });
	const months = companion ? (await store.list("month", 0)).items : [{ id: "month:2026-12" }];
	expect((await store.readWhole(months[0]!.id)).raw).toContain("Task: Paint the fence. It still needs a second coat.");
	expect(await left()).toEqual([]);
});

test.skipIf(!companion)("a lesson becomes a card of its landscape", async () => {
	(await chat("finished", "Cut the garden roses in March, not in autumn.")).release();
	const card = { title: "Cutting roses", words: ["roses"], text: "Cut them in March, not in autumn." };
	const answer = { edits: [{ note: 1, id: "landscape:garden", card, reason: "It helps next spring." }] };
	expect(await sort(async () => JSON.stringify(answer))).toEqual({ notes: 1, places: ["cards:garden"] });
	expect((await store.readWhole("cards:garden")).raw).toContain("Cut them in March, not in autumn.");
	expect(await left()).toEqual([]);
});

test.each(["no JSON", "{}", '{"edits":[{"note":1}]}', "timeout"])(
	"notes stay without a usable answer: %s",
	async answer => {
		(await chat("finished", junk)).release();
		await sort(async () => {
			if (answer === "timeout") throw new Error(answer);
			return answer;
		});
		expect(await left()).toEqual([junk]);
	},
);

test("a note stays when its save fails", async () => {
	(await chat("finished", fact, junk)).release();
	failSave = true;
	expect(await sort()).toEqual({ notes: 0, places: [] });
	expect(await left()).toEqual([fact]);
});

test("a note stays when the save is refused before it reaches Essence", async () => {
	(await chat("finished", fact)).release();
	const save = spyOn(store, "save").mockRejectedValue(new Error("Nothing was saved."));
	expect(await sort()).toEqual({ notes: 0, places: [] });
	expect(save).toHaveBeenCalledTimes(1);
	expect(await left()).toEqual([fact]);
});

test("a note stays when an answer would take text off a page", async () => {
	(await chat("finished", fact)).release();
	await sort(async () =>
		JSON.stringify({
			edits: [{ note: 1, id: "landscape:garden", old: "- The roses are red.", new: `- ${fact}`, reason: "Newer." }],
		}),
	);
	expect(await left()).toEqual([fact]);
	expect(await gardenNow()).toContain("The roses are red.");
});

test.each([true, undefined])(
	"sorting saves nothing that reads as a rule, or that nobody could check: %p",
	async rule => {
		(await chat("finished", fact)).release();
		expect(await sort(model, async () => rule)).toEqual({ notes: 0, places: [] });
		expect(await gardenNow()).not.toContain(fact);
		expect(await left()).toEqual([fact]);
	},
);

test("notes of an open chat stay until every tab with it is closed", async () => {
	const first = await chat("twice", junk);
	const second = await chat("twice");
	await chat("new", "A note of the chat that sorts.");
	first.release();
	await sort();
	expect(await left()).toContain(junk);
	second.release();
	await sort();
	expect(await left()).toEqual(["A note of the chat that sorts."]);
});

test("two chats that start at once sort the notes once", async () => {
	(await chat("finished", fact)).release();
	let asked = 0;
	const counted = (system: string, prompt: string) => {
		asked++;
		return model(system, prompt);
	};
	const results = await Promise.all([sort(counted), sort(counted)]);
	expect(asked).toBe(1);
	expect(results.map(({ notes }) => notes).sort()).toEqual([0, 1]);
	expect((await gardenNow()).split(fact)).toHaveLength(2);
});
