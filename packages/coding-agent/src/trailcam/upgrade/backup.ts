import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@thesiclab/trailcam-utils";
import { MAIN_CONFIG_FILENAMES, pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { writeFileAtomically } from "../../utils/atomic-file";
import { oldRecordFile } from "../claude-import/old-record";
import { digest, readRecord, recordFile, sourceJson } from "../claude-import/store";
import { hooksFilePath } from "../hooks/file";
import { type Approval, approvalStore, editApprovals, readApprovals } from "../trust-store";
import type { MovedStore } from "./essence";

/** Something of the old setup that did not move. It is fixed once `file` is gone, or no longer holds `hash`. */
export interface OpenItem {
	text: string;
	file?: string;
	/** The digest of the file, or of the entry in it. */
	hash?: string;
	/** Of a hook: Claude Code's event. */
	event?: string;
	/** The user dismissed it. It stays in the record, so the other items keep their numbers. */
	accepted?: boolean;
}
export interface UpgradeRecord {
	version: 1;
	/** `started` is an upgrade that was stopped halfway: the next start puts the backup back first. */
	state: "started" | "done" | "undone";
	/** Holds the backup. */
	folder: string;
	/** Files the upgrade may change: their backup, if they existed, and their digest after the upgrade. */
	files: { file: string; saved?: string; mode?: number; mtime?: number; after?: string }[];
	/** What the folders it copies into held before. */
	existing: string[];
	/** What it added to those folders: file → digest. */
	created: Record<string, string>;
	/** The approvals it added or replaced, and what was there. */
	approvals: { before: Approval[]; after: Approval[] };
	notice: string[];
	open: OpenItem[];
	store?: MovedStore;
}

const copyFolders = ["hook-scripts", "hooks-archive", "skills", "memory", "commands", "agents"];
export const upgradeDir = (agentDir: string): string => path.join(agentDir, "upgrade-3.0");
export const recordPath = (agentDir: string): string => path.join(upgradeDir(agentDir), "record.json");

export async function readUpgrade(agentDir: string): Promise<UpgradeRecord | undefined> {
	const data = await sourceJson(recordPath(agentDir));
	if (!data) return;
	if (data.version !== 1 || !Array.isArray(data.files))
		throw new Error(`Not a record of the upgrade: ${recordPath(agentDir)}`);
	return data as unknown as UpgradeRecord;
}
export const saveUpgrade = (agentDir: string, record: UpgradeRecord): Promise<void> =>
	writeFileAtomically(recordPath(agentDir), `${JSON.stringify(record, null, 2)}\n`);

export async function bytesOf(file: string): Promise<Buffer | undefined> {
	try {
		return await fs.readFile(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}
export async function digestOf(file: string): Promise<string | undefined> {
	const bytes = await bytesOf(file);
	return bytes && digest(bytes);
}

/** The files in the folders the upgrade copies into. Links are not followed. */
async function copiedFiles(agentDir: string): Promise<string[]> {
	const found: string[] = [];
	for (const folder of copyFolders) {
		const dir = path.join(agentDir, folder);
		if (!(await fs.lstat(dir).catch(() => undefined))?.isDirectory()) continue;
		for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true }))
			if (entry.isFile()) found.push(path.join(entry.parentPath, entry.name));
	}
	return found;
}

async function inRepository(file: string): Promise<boolean> {
	for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
		if (await fs.lstat(path.join(dir, ".git")).catch(() => undefined)) return true;
		if (dir === path.dirname(dir)) return false;
	}
}

const approvalsNow = (cwd: string): Approval[] => {
	try {
		return readApprovals(cwd);
	} catch {
		// An unsafe or broken file approves nothing, and nothing can be added to it.
		return [];
	}
};

/** Save every file the upgrade may change. Nothing else is written before this is on disk. */
export async function startBackup(agentDir: string, cwd: string, approvalFile: string): Promise<UpgradeRecord> {
	const root = await fs.realpath(agentDir);
	const changes = [
		hooksFilePath(agentDir),
		path.join(agentDir, "AGENTS.md"),
		path.join(agentDir, "mcp.json"),
		...MAIN_CONFIG_FILENAMES.map(name => path.join(agentDir, name)),
		recordFile(agentDir),
		oldRecordFile(agentDir),
		...Object.keys((await readRecord(agentDir)).files).map(relative => path.join(agentDir, relative)),
	];
	for (const file of [...changes, ...copyFolders.map(folder => path.join(agentDir, folder))]) {
		const real = await fs.realpath(file).catch(() => undefined);
		if (real && real !== path.join(root, path.relative(agentDir, file)) && (await inRepository(real)))
			throw new Error(`${file} is a link into a repository, and the upgrade never writes there. Replace the link`);
	}
	const folder = path.join(upgradeDir(agentDir), `backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	await fs.mkdir(folder, { recursive: true, mode: 0o700 });
	const files: UpgradeRecord["files"] = [];
	for (const [index, file] of changes.entries()) {
		const bytes = await bytesOf(file);
		if (!bytes) {
			files.push({ file });
			continue;
		}
		const saved = `${index}-${path.basename(file)}`;
		await writeFileAtomically(path.join(folder, saved), bytes);
		const { mode, mtimeMs } = await fs.stat(file);
		files.push({ file, saved, mode: mode & 0o777, mtime: mtimeMs });
	}
	const approvals = await bytesOf(approvalFile);
	if (approvals) await writeFileAtomically(path.join(folder, path.basename(approvalFile)), approvals);
	const record: UpgradeRecord = {
		version: 1,
		state: "started",
		folder,
		files,
		existing: await copiedFiles(agentDir),
		created: {},
		approvals: { before: approvalsNow(cwd), after: [] },
		notice: [],
		open: [],
	};
	await saveUpgrade(agentDir, record);
	return record;
}

/** Note what the upgrade left behind, so that undo can tell the user's later edits apart. */
export async function finishBackup(agentDir: string, cwd: string, record: UpgradeRecord): Promise<void> {
	for (const entry of record.files) entry.after = await digestOf(entry.file);
	const existing = new Set(record.existing);
	for (const file of await copiedFiles(agentDir))
		if (!existing.has(file)) record.created[file] = (await digestOf(file)) ?? "";
	const before = new Map(record.approvals.before.map(entry => [entry.path, entry]));
	const after = approvalsNow(cwd).filter(entry => !Bun.deepEquals(entry, before.get(entry.path)));
	record.approvals = { before: after.flatMap(entry => before.get(entry.path) ?? []), after };
	record.state = "done";
	await saveUpgrade(agentDir, record);
}

/** What the user changed since the upgrade. */
export async function laterEdits(record: UpgradeRecord): Promise<string[]> {
	const edited: string[] = [];
	for (const { file, after } of record.files) if ((await digestOf(file)) !== after) edited.push(file);
	for (const [file, hash] of Object.entries(record.created)) {
		const now = await digestOf(file);
		if (now !== undefined && now !== hash) edited.push(file);
	}
	return edited;
}

/** Refuse a record that names anything but the upgrade's own backup and files in the agent folder. */
export async function checkRecord(agentDir: string, { folder, files, created }: UpgradeRecord): Promise<void> {
	const refuse = (name: string): never => {
		throw new Error(`The record of the upgrade names ${name}, which is not part of the upgrade`);
	};
	const real = path.join(await fs.realpath(agentDir), path.relative(agentDir, folder));
	if (path.dirname(folder) !== upgradeDir(agentDir) || (await fs.realpath(folder).catch(() => undefined)) !== real)
		refuse(folder);
	for (const { saved } of files) {
		if (saved === undefined) continue;
		const plain = path.basename(saved) === saved && saved !== "..";
		if (!plain || !(await fs.lstat(path.join(folder, saved)).catch(() => undefined))?.isFile()) refuse(saved);
	}
	for (const file of [...files.map(entry => entry.file), ...Object.keys(created)]) {
		const target = await fs.realpath(file).catch(() => undefined);
		if (path.resolve(file) !== file || !pathIsWithinLexical(agentDir, file) || target === approvalStore())
			refuse(file);
	}
}

/** Put the backup back and take away what the upgrade added. What is replaced is kept in the returned folder. */
export async function restoreBackup(agentDir: string, cwd: string, record: UpgradeRecord): Promise<string> {
	const root = await fs.realpath(agentDir);
	await checkRecord(agentDir, record);
	const kept = await fs.mkdtemp(path.join(record.folder, "replaced-"));
	let count = 0;
	const keep = async (file: string, bytes: Uint8Array) =>
		writeFileAtomically(path.join(kept, `${count++}-${path.basename(file)}`), bytes);
	const existing = new Set(record.existing);
	const created =
		record.state === "started"
			? (await copiedFiles(agentDir)).filter(file => !existing.has(file))
			: Object.keys(record.created);
	// Everything is read and kept before the first change.
	const saved = await Promise.all(
		record.files.map(async entry => ({
			...entry,
			old: entry.saved ? await fs.readFile(path.join(record.folder, entry.saved)) : undefined,
			now: await bytesOf(entry.file),
		})),
	);
	for (const { file, old, now } of saved) if (now && !(old && now.equals(old))) await keep(file, now);
	for (const file of created) {
		const now = await bytesOf(file);
		if (now) await keep(file, now);
	}
	for (const { file, old, now, mode } of saved) {
		if (old && now?.equals(old)) continue;
		if (old) {
			await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
			// A linked file stays a link.
			await writeFileAtomically(await fs.realpath(file).catch(() => file), old, mode);
		} else if (now) await fs.unlink(file);
	}
	for (const file of created) {
		await fs.rm(file, { force: true });
		for (let dir = path.dirname(file); dir !== agentDir; dir = path.dirname(dir)) {
			// Only an empty folder goes.
			const removed = await fs.rmdir(dir).then(
				() => true,
				() => false,
			);
			if (!removed) break;
		}
	}
	const before = new Map(record.approvals.before.map(entry => [entry.path, entry]));
	// Stopped halfway: what it approved was not noted yet, and is always below the agent folder.
	const after =
		record.state === "started"
			? approvalsNow(cwd).filter(
					entry => entry.path.startsWith(root + path.sep) && !Bun.deepEquals(entry, before.get(entry.path)),
				)
			: record.approvals.after;
	if (after.length) {
		await editApprovals(cwd, current =>
			current.flatMap(entry =>
				// Only taken away: an approval that was replaced is asked for again.
				after.some(added => Bun.deepEquals(added, entry)) ? [] : entry,
			),
		);
	}
	return kept;
}
