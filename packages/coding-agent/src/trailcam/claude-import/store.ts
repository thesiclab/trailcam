import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { MAIN_CONFIG_FILENAMES } from "@thesiclab/trailcam-utils/dirs";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { YAML } from "bun";
import { reconcileYamlConfig } from "../../config/yaml-reconcile";
import type { MCPServerConfig } from "../../mcp/types";
import { writeFileAtomically } from "../../utils/atomic-file";
import type { UserHook } from "../hooks/file";

export type Decision = "allow" | "prompt" | "deny";
/** What the import wrote, so that undo takes back that and nothing else. */
export interface ImportRecord {
	version: 1;
	/** Path below the agent folder → SHA-256 of the content written. */
	files: Record<string, string>;
	hooks: UserHook[];
	servers: Record<string, MCPServerConfig>;
	model?: string;
	approval: Record<string, Decision>;
	restricted?: string[];
	/** What 3.0.0 and 3.0.1 added to `essence.reread`. */
	reread: string[];
	/** Project folder → its memory folder below the agent folder. 3.0.0 and 3.0.1 used Claude Code's name for a project. */
	memory: Record<string, string>;
}
export const digest = (value: string | Uint8Array): string =>
	new Bun.CryptoHasher("sha256").update(value).digest("hex");
export const recordFile = (agentDir: string): string => path.join(agentDir, "claude-code-copies.json");

const maxSource = 16 * 1024 * 1024;
/** Never follow source aliases, block on a FIFO, or read a file that has a second name. */
export async function sourceBytes(file: string): Promise<{ bytes: Buffer; mode: number } | undefined> {
	try {
		if ((await fs.realpath(file)) !== file) throw new Error(`Symlink not imported: ${file}`);
		const f = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		try {
			const stat = await f.stat();
			if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a single regular file: ${file}`);
			if (stat.size > maxSource) throw new Error(`Import source exceeds size limit: ${file}`);
			return { bytes: await f.readFile(), mode: stat.mode & 0o100 ? 0o700 : 0o600 };
		} finally {
			await f.close();
		}
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
}
export async function sourceJson(file: string): Promise<Record<string, unknown> | undefined> {
	const source = await sourceBytes(file);
	if (source === undefined) return;
	try {
		const data: unknown = JSON.parse(source.bytes.toString("utf8"));
		if (isRecord(data)) return data;
	} catch {
		/* Never expose JSON.parse's source excerpt. */
	}
	throw new Error(`Expected a JSON object: ${file}`);
}

async function privateImportDir(agentDir: string): Promise<void> {
	const stat = await fs.lstat(agentDir);
	if (
		!stat.isDirectory() ||
		(await fs.realpath(agentDir)) !== agentDir ||
		(process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))
	) {
		throw new Error("Import requires a private, non-linked Trailcam profile directory.");
	}
}
export async function readRecord(agentDir: string): Promise<ImportRecord> {
	const data = await sourceJson(recordFile(agentDir));
	if (!data) return { version: 1, files: {}, hooks: [], servers: {}, approval: {}, reread: [], memory: {} };
	if (data.version !== 1 || !isRecord(data.files) || !Array.isArray(data.hooks))
		throw new Error("Invalid Claude Code import record; nothing was changed.");
	return data as unknown as ImportRecord;
}
/** Run `write` while no other import runs, once it is certain that nothing was imported since the preview. */
export async function withRecord(agentDir: string, before: ImportRecord, write: () => Promise<void>): Promise<void> {
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	await privateImportDir(agentDir);
	await withFileLock(recordFile(agentDir), async () => {
		if (!Bun.deepEquals(await readRecord(agentDir), before))
			throw new Error("The import changed since this preview; plan again.");
		await write();
	});
}
export const saveRecord = (agentDir: string, record: ImportRecord): Promise<void> =>
	writeFileAtomically(recordFile(agentDir), `${JSON.stringify(record, null, 2)}\n`);

async function configSource(agentDir: string): Promise<{ file: string; source: string }> {
	for (const name of MAIN_CONFIG_FILENAMES) {
		const file = path.join(agentDir, name);
		try {
			return { file: await fs.realpath(file), source: await Bun.file(file).text() };
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	return { file: path.join(agentDir, MAIN_CONFIG_FILENAMES[0]), source: "" };
}
function parseConfig(file: string, source: string): Record<string, unknown> {
	try {
		const data: unknown = YAML.parse(source) ?? {};
		if (isRecord(data)) return data;
	} catch {
		/* Never expose the source excerpt. */
	}
	throw new Error(`Fix this settings file first: ${file}`);
}
export async function readConfig(agentDir: string): Promise<Record<string, unknown>> {
	const { file, source } = await configSource(agentDir);
	return parseConfig(file, source);
}
export async function editConfig(agentDir: string, edit: (config: Record<string, unknown>) => void): Promise<void> {
	const { file } = await configSource(agentDir);
	await withFileLock(file, async () => {
		const { source } = await configSource(agentDir);
		const config = parseConfig(file, source);
		const before = structuredClone(config);
		edit(config);
		if (!Bun.deepEquals(before, config)) await writeFileAtomically(file, reconcileYamlConfig(file, source, config));
	});
}
/** The group at `keys`; with `create`, missing groups are added on the way. */
export function group(
	config: Record<string, unknown>,
	keys: readonly string[],
	create = false,
): Record<string, unknown> {
	let at = config;
	for (const key of keys) {
		const next = at[key];
		if (isRecord(next)) at = next;
		else if (create) at = at[key] = {};
		else return {};
	}
	return at;
}
