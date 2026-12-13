import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	BINARY_SNIFF_BYTES,
	formatBytes,
	getAgentDir,
	isEnoent,
	isProbablyBinaryHeader,
	isRecord,
	parseImageMetadata,
} from "@oh-my-pi/pi-utils";
import type { ToolDefinition } from "../extensibility/extensions/types";
import { cfgImagesNoAutoResize } from "../modes/settings";
import { expandTilde } from "../tools/path-utils";
import { DEFAULT_MAX_BYTES } from "../tools/streaming-output";
import { MAX_IMAGE_INPUT_BYTES, webpExclusionForModel } from "../utils/image-input";
import { loadImageAttachmentInput } from "../utils/image-loading";

/** One folder another process drops files into. `owner` (user name or uid) must own every file read. */
export interface InboxFolder {
	path: string;
	owner?: string | number;
}

export interface InboxConfig {
	folders: InboxFolder[];
}

export function inboxConfigPath(agentDir = getAgentDir()): string {
	return path.join(agentDir, "inbox.json");
}

export async function loadInboxConfig(file = inboxConfigPath()): Promise<InboxConfig> {
	try {
		const data: unknown = await Bun.file(file).json();
		const list = isRecord(data) && Array.isArray(data.folders) ? data.folders : [];
		const folders: InboxFolder[] = [];
		for (const entry of list) {
			if (!isRecord(entry) || typeof entry.path !== "string" || !path.isAbsolute(entry.path)) continue;
			const owner = entry.owner;
			folders.push(
				typeof owner === "string" || typeof owner === "number"
					? { path: path.normalize(entry.path), owner }
					: { path: path.normalize(entry.path) },
			);
		}
		return { folders };
	} catch (error) {
		if (isEnoent(error)) return { folders: [] };
		throw error;
	}
}

export async function saveInboxConfig(config: InboxConfig, file = inboxConfigPath()): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${JSON.stringify(config, null, "\t")}\n`);
}

/** A numeric uid, or the uid of a user name in `/etc/passwd`. */
export async function ownerUid(owner: string | number): Promise<number | undefined> {
	if (typeof owner === "number") return owner;
	if (/^\d+$/.test(owner)) return Number(owner);
	try {
		for (const line of (await Bun.file("/etc/passwd").text()).split("\n")) {
			const [name, , uid] = line.split(":");
			if (name === owner && uid && /^\d+$/.test(uid)) return Number(uid);
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return undefined;
}

// Linux O_PATH is not exposed by node:fs. A path-only descriptor needs search, not read, permission
// on an ancestor, and cannot activate a FIFO or device before its type is checked.
const PATH_ONLY = 0o10000000 | constants.O_NOFOLLOW;
const fdPath = (handle: fs.FileHandle) => `/proc/self/fd/${handle.fd}`;

/** Open an absolute path one component at a time, each relative to the last; never follow a symlink. */
async function openNoFollow(target: string): Promise<fs.FileHandle> {
	let current = await fs.open("/", PATH_ONLY | constants.O_DIRECTORY);
	try {
		for (const part of target.slice(1).split("/")) {
			if (!part) continue;
			const next = await fs.open(`${fdPath(current)}/${part}`, PATH_ONLY);
			await current.close();
			current = next;
			if ((await current.stat()).isSymbolicLink())
				throw new Error(`Inbox reads do not follow symbolic links: ${target}`);
		}
		return current;
	} catch (error) {
		await current.close();
		throw error;
	}
}

export async function verifyInboxDirectory(target: string): Promise<void> {
	if (process.platform !== "linux") throw new Error("Inbox folders work on Linux only");
	const dir = await openNoFollow(target);
	try {
		if (!(await dir.stat()).isDirectory()) throw new Error(`Not a folder: ${target}`);
		await fs.access(fdPath(dir), constants.R_OK | constants.X_OK);
	} finally {
		await dir.close();
	}
}

/** The configured folder holding `target`, after rejecting anything but a plain absolute path. */
function folderOf(folders: readonly InboxFolder[], target: string): InboxFolder {
	const parts = target.split("/");
	if (!path.isAbsolute(target) || parts.includes(".") || parts.includes(".."))
		throw new Error(`Give an absolute path without . or .. inside an inbox folder: ${target}`);
	const plain = target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target;
	const folder = folders.find(f => plain === f.path || plain.startsWith(`${f.path}/`));
	if (!folder)
		throw new Error(`Not inside an inbox folder: ${target}. Inbox folders: ${folders.map(f => f.path).join(", ")}`);
	return folder;
}

export interface InboxFile {
	path: string;
	size: number;
	mtimeMs: number;
}

const MAX_DEPTH = 4;
const MAX_ENTRIES = 10_000;

/** Regular, singly linked files under `dir` (owned by `uid` when set), skipping symlinks. */
async function collect(
	dir: fs.FileHandle,
	shown: string,
	uid: number | undefined,
	depth: number,
	out: InboxFile[],
	budget: { left: number },
): Promise<void> {
	for (const entry of await fs.readdir(fdPath(dir), { withFileTypes: true })) {
		if (--budget.left < 0) return;
		const full = `${fdPath(dir)}/${entry.name}`;
		if (entry.isDirectory()) {
			if (depth >= MAX_DEPTH) continue;
			const child = await fs.open(full, PATH_ONLY | constants.O_DIRECTORY);
			try {
				await collect(child, `${shown}/${entry.name}`, uid, depth + 1, out, budget);
			} finally {
				await child.close();
			}
		} else if (entry.isFile()) {
			const stat = await fs.lstat(full);
			if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) continue;
			out.push({ path: `${shown}/${entry.name}`, size: stat.size, mtimeMs: stat.mtimeMs });
		}
	}
}

/** Newest files first across `targets` (inbox folders or folders inside one). */
export async function listInbox(
	folders: readonly InboxFolder[],
	targets: readonly string[],
	limit: number,
): Promise<{ files: InboxFile[]; total: number; truncated: boolean }> {
	const all: InboxFile[] = [];
	const budget = { left: MAX_ENTRIES };
	for (const target of targets) {
		const folder = folderOf(folders, target);
		const uid = folder.owner === undefined ? undefined : await ownerUid(folder.owner);
		if (folder.owner !== undefined && uid === undefined) throw new Error(`Unknown inbox owner: ${folder.owner}`);
		const dir = await openNoFollow(target);
		try {
			if (!(await dir.stat()).isDirectory()) throw new Error(`Not a folder: ${target}`);
			await collect(
				dir,
				target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target,
				uid,
				0,
				all,
				budget,
			);
		} finally {
			await dir.close();
		}
	}
	all.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
	return { files: all.slice(0, limit), total: all.length, truncated: budget.left < 0 };
}

export function formatListing(listing: { files: InboxFile[]; total: number; truncated: boolean }): string {
	if (listing.total === 0) return "(no files)";
	const rows = listing.files.map(f => {
		// sv-SE writes local time as `YYYY-MM-DD HH:MM:SS`.
		const stamp = new Date(f.mtimeMs).toLocaleString("sv-SE");
		return `${stamp}  ${formatBytes(f.size).padStart(8)}  ${f.path}`;
	});
	const head = `Newest ${listing.files.length} of ${listing.total} files${listing.truncated ? ` (stopped after ${MAX_ENTRIES} entries)` : ""}:`;
	return [head, ...rows].join("\n");
}

export interface InboxReadOptions {
	autoResize: boolean;
	model?: Model;
	signal?: AbortSignal;
}

/** One file's bytes: an image for the model, text, or base64 for other binary files. */
export async function readInboxFile(
	folders: readonly InboxFolder[],
	target: string,
	options: InboxReadOptions,
): Promise<AgentToolResult<{ path: string; size: number }>> {
	const folder = folderOf(folders, target);
	const pinned = await openNoFollow(target);
	try {
		const stat = await pinned.stat();
		if (!stat.isFile() || stat.nlink !== 1)
			throw new Error(`Inbox reads need a regular file with one link: ${target}`);
		if (folder.owner !== undefined && stat.uid !== (await ownerUid(folder.owner)))
			throw new Error(`Not published by ${folder.owner}: ${target}`);
		const handle = await fs.open(fdPath(pinned), constants.O_RDONLY);
		try {
			// Never read past the size checked here even if the publisher appends meanwhile.
			const fill = async (bytes: Buffer, start: number) => {
				for (let offset = start; offset < bytes.length;) {
					options.signal?.throwIfAborted();
					const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
					if (!bytesRead) throw new Error(`Inbox file changed during read: ${target}`);
					offset += bytesRead;
				}
			};
			const prefix = Buffer.allocUnsafe(Math.min(stat.size, BINARY_SNIFF_BYTES));
			await fill(prefix, 0);
			const image = parseImageMetadata(prefix);
			const size = Math.min(stat.size, image ? MAX_IMAGE_INPUT_BYTES : DEFAULT_MAX_BYTES);
			if (image && size !== stat.size)
				throw new Error(`Image exceeds the ${formatBytes(MAX_IMAGE_INPUT_BYTES)} limit: ${target}`);
			let bytes = prefix;
			if (size > prefix.length) {
				bytes = Buffer.allocUnsafe(size);
				prefix.copy(bytes);
				await fill(bytes, prefix.length);
			}
			const details = { path: target, size: stat.size };
			if (image) {
				const loaded = await loadImageAttachmentInput({
					image: { type: "image", data: bytes.toBase64(), mimeType: image.mimeType },
					label: target,
					uri: target,
					autoResize: options.autoResize,
					excludeWebP: webpExclusionForModel(options.model),
				});
				if (loaded)
					return {
						content: [
							{ type: "text", text: loaded.textNote },
							{ type: "image", data: loaded.data, mimeType: loaded.mimeType },
						],
						details,
					};
			}
			const text = isProbablyBinaryHeader(prefix) ? `Base64:\n${bytes.toBase64()}` : bytes.toString("utf8");
			const notice = size < stat.size ? `\n[First ${size} of ${stat.size} bytes]` : "";
			return { content: [{ type: "text", text: text + notice }], details };
		} finally {
			await handle.close();
		}
	} finally {
		await pinned.close();
	}
}

const inboxSchema = type({
	"path?": type("string").describe("a file to read, or a folder to list; inside an inbox folder"),
	"limit?": type("1 <= number.integer <= 100").describe("how many files to list, newest first (default 20)"),
});

export function inboxTool(
	folders: () => readonly InboxFolder[],
	autoResize: () => boolean,
): ToolDefinition<typeof inboxSchema> {
	return {
		name: "inbox",
		label: "Inbox",
		description:
			"The user's inbox folders, where other programs (for example a Telegram bot) drop files and screenshots for you. Without path, list the newest files of every inbox folder. With a folder path, list its newest files. With a file path, read it: images come back as images, text as text.",
		parameters: inboxSchema,
		defaultInactive: true,
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, signal, _update, ctx) {
			const list = folders();
			if (list.length === 0)
				throw new Error("No inbox folders are set up. The user adds one with /inbox add <folder>.");
			const target = params.path;
			if (target !== undefined) {
				folderOf(list, target);
				const handle = await openNoFollow(target);
				let folder: boolean;
				try {
					folder = (await handle.stat()).isDirectory();
				} finally {
					await handle.close();
				}
				if (!folder) return readInboxFile(list, target, { autoResize: autoResize(), model: ctx.model, signal });
			}
			const listing = await listInbox(
				list,
				target === undefined ? list.map(f => f.path) : [target],
				params.limit ?? 20,
			);
			return { content: [{ type: "text", text: formatListing(listing) }] };
		},
	};
}

const usage = "Usage: /inbox [add <folder> [owner] | remove <folder>]";

/** `/inbox`: folders the agent may list and read through the `inbox` tool. Off until one is added. */
export function inbox(pi: ExtensionAPI): void {
	let folders: InboxFolder[] = [];
	const settings = pi.pi.settings;
	const tool = inboxTool(
		() => folders,
		() => !cfgImagesNoAutoResize.get(settings),
	);
	pi.registerTool(tool);

	const activate = async (on: boolean) => {
		const active = pi.getActiveTools();
		if (on && !active.includes(tool.name)) await pi.setActiveTools([...active, tool.name]);
		else if (!on && active.includes(tool.name)) await pi.setActiveTools(active.filter(name => name !== tool.name));
	};

	pi.on("session_start", async () => {
		folders = (await loadInboxConfig()).folders;
		await activate(folders.length > 0);
	});

	pi.registerCommand("inbox", {
		description: "Folders the agent may read: /inbox add <folder> [owner], remove <folder>",
		icon: "trailcam",
		handler: async (args, ctx) => {
			const [word = "", folderArg, owner, ...extra] = args.trim().split(/\s+/);
			const config = await loadInboxConfig();
			const describe = (f: InboxFolder) =>
				f.owner === undefined ? f.path : `${f.path} (files owned by ${f.owner})`;
			if (word === "")
				return ctx.ui.notify(
					config.folders.length
						? `Inbox folders:\n${config.folders.map(describe).join("\n")}`
						: "No inbox folders. /inbox add <folder> [owner] to add one.",
					"info",
				);
			if (word === "add" && folderArg && extra.length === 0) {
				if (process.platform !== "linux") return ctx.ui.notify("Inbox folders work on Linux only.", "error");
				let real: string;
				try {
					real = await fs.realpath(path.resolve(ctx.cwd, expandTilde(folderArg)));
					if (!(await fs.stat(real)).isDirectory()) throw new Error("not a folder");
				} catch (err) {
					return ctx.ui.notify(`Inbox: cannot use ${folderArg}: ${(err as Error).message}`, "error");
				}
				if (owner !== undefined && (await ownerUid(owner)) === undefined)
					return ctx.ui.notify(`Inbox: unknown user ${owner}`, "error");
				const entry: InboxFolder = owner === undefined ? { path: real } : { path: real, owner };
				config.folders = [...config.folders.filter(f => f.path !== real), entry];
				await saveInboxConfig(config);
				folders = config.folders;
				await activate(true);
				return ctx.ui.notify(`Inbox folder added: ${describe(entry)}`, "info");
			}
			if (word === "remove" && folderArg && owner === undefined) {
				const resolved = path.resolve(ctx.cwd, expandTilde(folderArg));
				const real = await fs.realpath(resolved).catch(() => resolved);
				const kept = config.folders.filter(f => f.path !== real && f.path !== resolved);
				if (kept.length === config.folders.length)
					return ctx.ui.notify(`Not an inbox folder: ${folderArg}`, "warning");
				config.folders = kept;
				await saveInboxConfig(config);
				folders = kept;
				await activate(kept.length > 0);
				return ctx.ui.notify(`Inbox folder removed: ${resolved}`, "info");
			}
			ctx.ui.notify(usage, "warning");
		},
	});
}
