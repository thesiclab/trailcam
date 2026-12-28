import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import type { ExtensionContext } from "../../src/extensibility/extensions/types";
import {
	type InboxFolder,
	inboxTool,
	listInbox,
	loadInboxConfig,
	readInboxFile,
	saveInboxConfig,
} from "../../src/trailcam/inbox";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
let temp: TempDir, root: string, inboxDir: string, shots: string;
let folders: InboxFolder[];

function put(file: string, data: string | Buffer, age: number): string {
	fs.writeFileSync(file, data);
	const when = new Date(Date.now() - age * 60_000);
	fs.utimesSync(file, when, when);
	return file;
}
const read = (target: string, list = folders) => readInboxFile(list, target, { autoResize: false });
const call = (params: { path?: string; limit?: number }, list = folders) =>
	inboxTool(
		() => list,
		() => false,
	).execute("call", params, undefined, undefined, {} as ExtensionContext);

describe.skipIf(process.platform !== "linux")("inbox folders", () => {
	beforeEach(() => {
		temp = TempDir.createSync("inbox-");
		root = fs.realpathSync(temp.path());
		inboxDir = path.join(root, "tg-inbox");
		shots = path.join(inboxDir, "screenshots");
		fs.mkdirSync(shots, { recursive: true });
		put(path.join(inboxDir, "note.txt"), "hello from the bot", 30);
		put(path.join(shots, "old.png"), Buffer.from(png, "base64"), 20);
		put(path.join(shots, "new.png"), Buffer.from(png, "base64"), 1);
		folders = [{ path: inboxDir }];
	});
	afterEach(() => temp.removeSync());

	it("is off until a folder is configured", async () => {
		const file = path.join(root, "agent", "inbox.json");
		expect(await loadInboxConfig(file)).toEqual({ folders: [] });
		await expect(call({})).resolves.toBeDefined();
		await expect(call({}, [])).rejects.toThrow("/inbox add");
		await saveInboxConfig({ folders: [{ path: inboxDir, owner: "job-tg-inbox" }] }, file);
		expect(await loadInboxConfig(file)).toEqual({ folders: [{ path: inboxDir, owner: "job-tg-inbox" }] });
	});

	it("lists the newest files first, across subfolders, up to the limit", async () => {
		const listing = await listInbox(folders, [inboxDir], 2);
		expect(listing.total).toBe(3);
		expect(listing.files.map(f => path.basename(f.path))).toEqual(["new.png", "old.png"]);
		const text = (await call({ limit: 1 })).content[0];
		expect(text.type === "text" && text.text).toContain(path.join(shots, "new.png"));
		expect(text.type === "text" && text.text).not.toContain("old.png");
	});

	it("reads the newest image as an image and text as text", async () => {
		const image = await call({ path: path.join(shots, "new.png") });
		expect(image.content.map(part => part.type)).toEqual(["text", "image"]);
		expect((await read(path.join(inboxDir, "note.txt"))).content).toEqual([
			{ type: "text", text: "hello from the bot" },
		]);
	});

	it("refuses paths outside the inbox folders, with . or .., and the folder's parent", async () => {
		const outside = put(path.join(root, "secret.txt"), "secret", 1);
		for (const target of [
			outside,
			root,
			`${inboxDir}-other/x`,
			`${inboxDir}/../secret.txt`,
			`${shots}/./new.png`,
			"secret.txt",
		]) {
			await expect(call({ path: target })).rejects.toThrow();
		}
	});

	it("never follows a symlink, even one swapped in for a folder", async () => {
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside);
		put(path.join(outside, "new.png"), "outside", 0);
		fs.symlinkSync(path.join(outside, "new.png"), path.join(inboxDir, "link.png"));
		expect((await listInbox(folders, [inboxDir], 20)).files.map(f => path.basename(f.path))).not.toContain(
			"link.png",
		);
		await expect(read(path.join(inboxDir, "link.png"))).rejects.toThrow("symbolic links");
		fs.renameSync(shots, `${shots}-old`);
		fs.symlinkSync(outside, shots);
		await expect(read(path.join(shots, "new.png"))).rejects.toThrow("symbolic links");
		await expect(listInbox(folders, [shots], 20)).rejects.toThrow("symbolic links");
	});

	it("refuses a hard link to a file elsewhere", async () => {
		const outside = put(path.join(root, "outside.txt"), "outside", 0);
		fs.linkSync(outside, path.join(inboxDir, "alias.txt"));
		await expect(read(path.join(inboxDir, "alias.txt"))).rejects.toThrow("one link");
		expect((await listInbox(folders, [inboxDir], 20)).files.map(f => path.basename(f.path))).not.toContain(
			"alias.txt",
		);
	});

	it("reads only files the configured owner owns", async () => {
		const me = process.getuid!();
		const mine = [{ path: inboxDir, owner: me }];
		expect((await read(path.join(inboxDir, "note.txt"), mine)).content[0]).toMatchObject({ type: "text" });
		const theirs = [{ path: inboxDir, owner: me + 1 }];
		await expect(read(path.join(inboxDir, "note.txt"), theirs)).rejects.toThrow("Not published by");
		expect((await listInbox(theirs, [inboxDir], 20)).total).toBe(0);
		await expect(listInbox([{ path: inboxDir, owner: "no-such-user-here" }], [inboxDir], 20)).rejects.toThrow(
			"Unknown inbox owner",
		);
	});
});
