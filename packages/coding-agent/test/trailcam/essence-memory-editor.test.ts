import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile, storeIdentity } from "../../src/trailcam/essence/consent";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import { LearningOwners } from "../../src/trailcam/essence/learning-owners";
import { nativeEssenceExtension } from "../../src/trailcam/essence/native";
import { observeCollabGuests } from "../../src/session/collab-private-turn";
import { Settings } from "../../src/config/settings";
import { boundContent } from "../../src/trailcam/essence/memory";
import { PageEditor } from "../../src/trailcam/essence/pages";
import { companion, realCompanion } from "./fixtures/real-companion";

let home: string, cwd: string, profile: EssenceProfile;
const signal = new AbortController().signal;
beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trailcam-memory-editor-")));
	cwd = join(home, "project");
	profile = new EssenceProfile(home, getActiveProfile(), cwd);
	fs.mkdirSync(dirname(profile.freshPath), { recursive: true, mode: 0o700 });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const fresh = () => ({
	path: profile.freshPath,
	scope: "work" as const,
	mode: "fresh" as const,
	learning: false as const,
});
function editing(client: EssenceClient, life = signal, active = () => true) {
	const live = () => !life.aborted && active();
	return new PageEditor(boundContent(profile, fresh(), client, true, storeIdentity(fresh().path), live), life, live);
}

test("protected pages are never read for editing; session sharing and rebinding invalidate pending edits", async () => {
	fs.mkdirSync(profile.freshPath, { mode: 0o700 });
	await profile.save(undefined, fresh());
	let original = "Sample text.";
	let shared = false;
	const writes: string[] = [];
	const humanReads: unknown[] = [];
	const client = new EssenceClient(async req => {
		let result: unknown;
		if (req.op === "browse.read") {
			humanReads.push(req.args.id);
			result = { id: req.args.id, baseHash: "a".repeat(64), text: original, nextCursor: null };
		} else if (req.op === "browse.edit") {
			writes.push(req.op);
			result = { id: req.args.id, baseHash: "b".repeat(64) };
		} else throw new Error(`Unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	const ui = editing(client, signal, () => !shared);
	await expect(ui.open("portrait")).rejects.toThrow("Edit Identity");
	for (const id of ["stories", "brush:sample", "history:sample", "cards:sample", "system:prompt"])
		await expect(ui.open(id)).rejects.toThrow("not editable");
	expect(humanReads).toEqual([]);
	original = "x".repeat(1024 * 1024);
	await expect(ui.open("stroke:sample")).rejects.toThrow("fit in one Undo request");
	original = "Sample text.";
	const id = "landscape:sample";
	const draft = await ui.open(id);
	await draft.save("New text.");
	const pending = await ui.open(id);
	shared = true;
	await expect(pending.save("No write.")).rejects.toThrow("no longer active");
	await expect(ui.undo(id)).rejects.toThrow("no longer active");
	shared = false;
	await profile.save(fresh(), { ...fresh(), mode: "read-only" });
	await expect(pending.save("No write.")).rejects.toThrow("Binding changed");
	await expect(ui.undo(id)).rejects.toThrow("Binding changed");
	expect(writes).toEqual(["browse.edit"]);
});

test("browse keys save, cancel and undo locally; read-only, shared and old companions only display the page", async () => {
	fs.mkdirSync(profile.freshPath, { mode: 0o700 });
	await profile.save(undefined, fresh());
	let body = "Local page.",
		revision = 1,
		capable = true,
		writable = true;
	const id = "landscape:sample";
	const client = new EssenceClient(async req => {
		let result: unknown;
		if (req.op === "describe")
			result = {
				packageVersion: "test",
				protocol: { major: 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: { store: 1, browse: 1, ...(capable && { humanEdit: 1 }) },
			};
		else if (req.op === "store.inspect")
			result = {
				kind: "native",
				format: 1,
				writable,
				migrationRequired: false,
				documents: { portrait: 1, landscapes: 1, months: 0 },
			};
		else if (req.op === "browse.list") result = { items: [{ id, title: "Sample" }], nextCursor: null };
		else if (req.op === "browse.read")
			result = { id, text: body, baseHash: String(revision).repeat(64), nextCursor: null };
		else if (req.op === "browse.edit") {
			expect(req.args.human).toBeTrue();
			expect(req.args.baseHash).toBe(String(revision).repeat(64));
			body = String(req.args.text);
			result = { id, baseHash: String(++revision).repeat(64) };
		} else throw new Error(`Unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
	nativeEssenceExtension(
		cwd,
		true,
		true,
		client,
		new LearningOwners(),
		home,
	)({
		on() {},
		registerTool() {},
		getActiveTools: () => [],
		pi: { settings: Settings.isolated() },
		registerCommand(_name: string, options: { handler: typeof command }) {
			command = options.handler;
		},
	} as unknown as ExtensionAPI);
	const run = async (keys: string[], canWrite = true, shared = false, drafts: (string | undefined)[] = []) => {
		const choices = ["Landscapes", `Sample · ${id}`, "Back"];
		const screens: string[] = [];
		type Pager = (
			host: object,
			theme: object,
			bindings: object,
			done: (action: string) => void,
		) => {
			render(width: number): string[];
			handleInput(raw: string): void;
		};
		const ctx = {
			agent: { kind: "main" },
			cwd,
			hasUI: true,
			mode: "tui",
			sessionManager: { getSessionId: () => "one", getSessionFile: () => "one.jsonl", getHeader: () => ({}) },
			ui: {
				notify(message: string) {
					throw Error(message);
				},
				select: () => choices.shift(),
				custom(factory: Pager) {
					let action: string | undefined;
					const view = factory({ size: () => ({ rows: 30 }) }, { bold: (title: string) => title }, {}, k => {
						action = k;
					});
					screens.push(view.render(100).join("\n"));
					view.handleInput(keys.shift()!);
					if (!action) view.handleInput("q");
					return action;
				},
				editor(title: string, text: string, opts: object, mode: object) {
					expect(title).toBe(`Edit ${id}`);
					expect(text).toBe(body);
					expect(opts).toMatchObject({ hostOnly: true });
					expect(mode).toMatchObject({ document: true });
					expect(drafts.length).toBeGreaterThan(0);
					return drafts.shift();
				},
			},
		} as unknown as ExtensionContext;
		writable = canWrite;
		const release = shared ? observeCollabGuests(ctx.sessionManager, () => false) : undefined;
		try {
			await command("browse", ctx);
		} finally {
			release?.();
		}
		return screens;
	};
	const [initial, cancelled, saved, undone] = await run(["e", "e", "u", "q"], true, false, [undefined, "Edited."]);
	expect(initial).toBe(cancelled!);
	expect(initial).not.toContain("u undo edit");
	expect(saved).toContain("Edited.");
	expect(saved).toContain("u undo edit");
	expect(undone).toContain("Local page.");
	expect(undone).not.toContain("u undo edit");
	await run(["e", "q"], true, false, ["Retained."]);
	expect((await run(["u"]))[0]).not.toContain("u undo edit"); // Reopening discards Undo, not the bytes.
	for (const screen of [...(await run(["e"], false)), ...(await run(["e"], true, true))])
		expect(screen).not.toContain("e edit page");
	capable = false;
	expect((await run(["e"]))[0]).not.toContain("e edit page");
	expect(body).toBe("Retained.");
	expect(revision).toBe(4);
});

test.skipIf(!companion)("paired human edit: stale save and stale undo refuse; CRLF and tabs round-trip", async () => {
	const client = new EssenceClient(realCompanion);
	await client.create(profile.freshPath, "work");
	await profile.save(undefined, fresh());
	const path = join(profile.freshPath, "strokes", "sample.md");
	const original = "# Sample\r\n\tSame.\r\n\tSame.\r\n";
	fs.writeFileSync(path, original, { mode: 0o600 });
	const ui = editing(client);
	const open = () => ui.open("stroke:sample");
	const a = await open(),
		b = await open();
	expect(a.text).toBe(original.replaceAll("\r\n", "\n"));
	await a.save(a.text + "One.\n");
	await expect(b.save(b.text + "Stale.\n")).rejects.toMatchObject({ code: "conflict" });
	expect(fs.readFileSync(path, "utf8")).toBe(original + "One.\r\n");
	await ui.undo("stroke:sample");
	expect(fs.readFileSync(path, "utf8")).toBe(original);
	await (await open()).save("Two.\n");
	await (await editing(client).open("stroke:sample")).save("Three.\n");
	await expect(ui.undo("stroke:sample")).rejects.toMatchObject({ code: "conflict" });
	expect(fs.readFileSync(path, "utf8")).toBe("Three.\r\n");
});

for (const action of ["save", "undo"] as const) {
	for (const change of ["close", "rebind"] as const) {
		test.skipIf(!companion)(`busy ${action} is not dispatched again after ${change}`, async () => {
			const browser = new AbortController();
			let busy = false,
				attempts = 0;
			const client = new EssenceClient(async req => {
				if (busy && req.op === "browse.edit") {
					attempts++;
					if (attempts === 1) {
						if (change === "close") browser.abort();
						else {
							// An external replacement invalidates the bound store's pinned inode.
							fs.renameSync(profile.freshPath, profile.freshPath + "-original");
							fs.mkdirSync(profile.freshPath, { mode: 0o700 });
						}
						return {
							v: 1,
							id: req.id,
							ok: false,
							error: {
								code: "conflict",
								message: "Store is busy. Try again when the current operation finishes.",
							},
						};
					}
				}
				return realCompanion(req);
			});
			await client.create(profile.freshPath, "work");
			await profile.save(undefined, fresh());
			const leaf = join("strokes", "sample.md");
			fs.writeFileSync(join(profile.freshPath, leaf), "Original.", { mode: 0o600 });
			const ui = editing(client, browser.signal);
			const draft = await ui.open("stroke:sample");
			if (action === "undo") await draft.save("Saved.");
			busy = true;
			await expect(action === "undo" ? ui.undo("stroke:sample") : draft.save("Stale.")).rejects.toThrow();
			expect(attempts).toBe(1);
			expect(fs.readFileSync(join(profile.freshPath + (change === "rebind" ? "-original" : ""), leaf), "utf8")).toBe(
				action === "undo" ? "Saved." : "Original.",
			);
		});
	}
}

test.skipIf(!companion)(
	"The browser edits only the active rotated month; pending Save and Undo reject an archived page",
	async () => {
		const client = new EssenceClient(realCompanion);
		await client.create(profile.freshPath, "work");
		await profile.save(undefined, fresh());
		const started = (await client.request("sketch.append", { path: profile.freshPath, text: "Initial page." })) as {
			id: string;
		};
		const rotate = (day: string) => {
			const id = started.id + "-" + day;
			fs.writeFileSync(join(profile.freshPath, "sketchbook", id.slice(6) + ".md"), "Rotated.", { mode: 0o600 });
			return id;
		};
		const ui = editing(client);
		const active = rotate("01");
		expect(await ui.editable(started.id)).toBeFalse();
		expect(await ui.editable(active)).toBeTrue();
		await (await ui.open(active)).save("Saved.");
		const draft = await ui.open(active);
		const newest = rotate("02");
		expect(await ui.editable(active)).toBeFalse();
		expect(await ui.editable(newest)).toBeTrue();
		await expect(draft.save("Stale.")).rejects.toMatchObject({ code: "conflict" });
		await expect(ui.undo(active)).rejects.toMatchObject({ code: "conflict" });
		for (const [id, text] of [
			[active, "Saved."],
			[newest, "Rotated."],
		] as const)
			expect(fs.readFileSync(join(profile.freshPath, "sketchbook", id.slice(6) + ".md"), "utf8")).toBe(text);
	},
);
