import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { memoryPages, type MemoryEditor } from "../../src/trailcam/essence/pages";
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
async function editing(client: EssenceClient) {
	return memoryPages(cwd, client, home)!.editing!();
}
function editor(result: MemoryEditor | string): MemoryEditor {
	if (typeof result === "string") throw new Error(result);
	return result;
}

test("the old companion remains browse-only; a newly read-only binding blocks both pending writes", async () => {
	fs.mkdirSync(profile.freshPath, { mode: 0o700 });
	await profile.save(undefined, fresh());
	let supportsEdits = false,
		original = "Sample text.";
	const writes: string[] = [];
	const client = new EssenceClient(async req => {
		let result: unknown;
		if (req.op === "describe")
			result = {
				packageVersion: "test",
				protocol: { major: 1, minor: 0 },
				storeFormats: { read: [1], write: [1] },
				capabilities: { store: 1, browse: 1, ...(supportsEdits && { humanEdit: 1 }) },
			};
		else if (req.op === "store.inspect")
			result = {
				kind: "native",
				format: 1,
				writable: true,
				migrationRequired: false,
				documents: { portrait: 1, landscapes: 1, months: 0 },
			};
		else if (req.op === "browse.read")
			result = { id: req.args.id, baseHash: "a".repeat(64), text: original, nextCursor: null };
		else if (req.op === "browse.edit") {
			writes.push(req.op);
			result = { id: req.args.id, baseHash: "b".repeat(64) };
		} else throw new Error(`Unexpected ${req.op}`);
		return { v: 1, id: req.id, ok: true, result };
	});
	expect(await editing(client)).toContain("Browsing only");
	expect(await memoryPages(cwd, client, home)!.read("landscape:sample")).toBe("Sample text.");
	supportsEdits = true;
	const open = editor(await editing(client));
	await expect(open.open("portrait", signal)).rejects.toThrow("Edit Identity");
	original = "x".repeat(1024 * 1024);
	await expect(open.open("month:2026-12", signal)).rejects.toThrow("fit in one Undo request");
	original = "Sample text.";
	const draft = await open.open("landscape:sample", signal);
	const undo = await draft.save("New text.");
	const pending = await open.open("landscape:sample", signal);
	await profile.save(fresh(), { ...fresh(), mode: "read-only" });
	await expect(pending.save("No write.")).rejects.toThrow("Binding changed");
	await expect(undo(signal)).rejects.toThrow("Binding changed");
	expect(await editing(client)).toContain("read-only");
	expect(writes).toEqual(["browse.edit"]);
});

test.skipIf(!companion)("paired human edit: stale save and stale undo refuse; CRLF and tabs round-trip", async () => {
	const client = new EssenceClient(realCompanion);
	await client.create(profile.freshPath, "work");
	await profile.save(undefined, fresh());
	const path = join(profile.freshPath, "strokes", "sample.md");
	const original = "# Sample\r\n\tSame.\r\n\tSame.\r\n";
	fs.writeFileSync(path, original, { mode: 0o600 });
	const ui = editor(await editing(client));
	const open = () => ui.open("stroke:sample", signal);
	const a = await open(),
		b = await open();
	expect(a.text).toBe(original.replaceAll("\r\n", "\n"));
	const one = await a.save(a.text + "One.\n");
	await expect(b.save(b.text + "Stale.\n")).rejects.toMatchObject({ code: "conflict" });
	expect(fs.readFileSync(path, "utf8")).toBe(original + "One.\r\n");
	await one(signal);
	expect(fs.readFileSync(path, "utf8")).toBe(original);
	const two = await (await open()).save("Two.\n");
	await (await open()).save("Three.\n");
	await expect(two(signal)).rejects.toMatchObject({ code: "conflict" });
	expect(fs.readFileSync(path, "utf8")).toBe("Three.\r\n");
});

for (const action of ["save", "undo"] as const) {
	for (const change of ["close", "rebind"] as const) {
		test.skipIf(!companion)(`busy ${action} is not dispatched again after ${change}`, async () => {
			const tab = new AbortController();
			let busy = false,
				attempts = 0;
			const client = new EssenceClient(async req => {
				if (busy && req.op === "browse.edit") {
					attempts++;
					if (attempts === 1) {
						if (change === "close") tab.abort();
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
			const draft = await editor(await editing(client)).open("stroke:sample", tab.signal);
			const undo = action === "undo" ? await draft.save("Saved.") : undefined;
			busy = true;
			await expect(undo ? undo(tab.signal) : draft.save("Stale.")).rejects.toThrow();
			expect(attempts).toBe(1);
			expect(fs.readFileSync(join(profile.freshPath + (change === "rebind" ? "-original" : ""), leaf), "utf8")).toBe(
				undo ? "Saved." : "Original.",
			);
		});
	}
}

test.skipIf(!companion)(
	"Memory selects the active rotated month; pending Save and Undo reject an archived page",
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
		const pages = memoryPages(cwd, client, home)!;
		const active = rotate("01");
		expect((await pages.list()).filter(p => p.kind === "month").map(p => p.id)).toEqual([active]);
		const ui = editor(await pages.editing!());
		const undo = await (await ui.open(active, signal)).save("Saved.");
		const draft = await ui.open(active, signal);
		const newest = rotate("02");
		await expect(draft.save("Stale.")).rejects.toMatchObject({ code: "conflict" });
		await expect(undo(signal)).rejects.toMatchObject({ code: "conflict" });
		expect(await pages.read(active)).toBe("Saved.");
		expect(await pages.read(newest)).toBe("Rotated.");
	},
);
