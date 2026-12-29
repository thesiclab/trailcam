import { YAML } from "bun";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveClaudePaths } from "../config/claude-paths";
import { confirmImport } from "./import-confirm";
import type * as ClaudeImportCli from "./claude-import/cli";
import { pipeline } from "node:stream/promises";
import { isRecord } from "@thesiclab/trailcam-utils";
import { hasFsCode, isEexist, isEnoent } from "@thesiclab/trailcam-utils/fs-error";
import { TRAILCAM_HOME } from "./environment";

const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const LINKABLE_PATH = /^(?:(?:profiles\/[^/]+\/)?agent\/)?(?:commands|extensions|prompts|skills|themes)\//;
const RUNTIME_DIR = /^(?:\.cache|cache|caches|locks|logs)$/;
const SENSITIVE_NAME = /(?:^|[._-])(?:auth|cookies?|credentials?|secrets?|tokens?)(?:$|[._-])/i;

interface ImportEntry {
	relative: string;
	operation: "copy" | "link" | "directory" | "skip";
	source: string;
	mode: number;
	reason?: string;
}

function homePaths() {
	const home = os.homedir();
	const configDir = process.env.PI_CONFIG_DIR ?? TRAILCAM_HOME;
	return {
		source: path.join(home, ".omp"),
		destination: path.join(home, configDir || ".omp"),
		defaultDestination: path.join(home, TRAILCAM_HOME),
	};
}

async function lstatIfPresent(file: string): Promise<Stats | undefined> {
	try {
		return await fs.lstat(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function within(parent: string, child: string): boolean {
	const relative = path.relative(parent, child);
	return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

// Resolve missing suffixes as well as existing ancestors, to catch aliases of
// ~/.omp even when the requested destination does not yet exist.
async function resolveDestination(destination: string): Promise<string> {
	try {
		return await fs.realpath(destination);
	} catch (error) {
		if (!isEnoent(error) || (await lstatIfPresent(destination))) throw error;
		return path.join(await resolveDestination(path.dirname(destination)), path.basename(destination));
	}
}

function skipReason(relative: string, stat: Stats): string | undefined {
	const parts = relative.toLowerCase().split(path.sep);
	const name = parts.at(-1)!;
	if (parts.some(part => RUNTIME_DIR.test(part))) return "runtime directory";
	if (stat.isSocket() || name.endsWith(".sock")) return "socket";
	if (/^(?:models|transcripts)\.db(?:$|-)/.test(name)) return "regenerable database";
	if (name === "install-id" || /^autoqa\.db(?:$|-)/.test(name)) return "upstream identity or QA queue";
	if (name === "lock" || /\.lock(?:\.|$)|-shm$|\.pid$/.test(name)) return "lock or process state";
	if (/\.log(?:\.|$)/.test(name)) return "log";
	if (stat.size > MAX_TRANSCRIPT_BYTES && parts.includes("sessions") && /\.jsonl(?:\.(?:gz|zst))?$/.test(name)) {
		return "session transcript exceeds 16 MiB";
	}
}

function sensitive(relative: string): boolean {
	const parts = relative.toLowerCase().split(path.sep);
	const name = parts.at(-1)!;
	return (
		parts.some(part => SENSITIVE_NAME.test(part)) ||
		/^\.env(?:\.|$)|^config\.ya?ml$|^agent\.db(?:$|-)|^login data(?:$|-)|^\.npmrc$|^\.netrc$|\.(?:key|pem)$/.test(
			name,
		)
	);
}

async function planImport(source: string, destination: string, link: boolean): Promise<ImportEntry[]> {
	const sourceRoot = await fs.realpath(source);
	const destinationRoot = await resolveDestination(destination);
	if (within(sourceRoot, destinationRoot) || within(destinationRoot, sourceRoot)) {
		throw new Error("The Trailcam and OMP homes overlap; choose a separate PI_CONFIG_DIR.");
	}
	const root = await fs.stat(sourceRoot);
	if (!root.isDirectory()) throw new Error("~/.omp is not a directory.");
	const entries: ImportEntry[] = [];
	const ancestors = new Set<string>();
	async function visit(relative: string, sourcePath: string, stat: Stats): Promise<void> {
		const skip = (reason: string) =>
			entries.push({ relative, source: sourcePath, operation: "skip", mode: 0, reason });
		const skipped = relative && skipReason(relative, stat);
		if (skipped) {
			skip(skipped);
			return;
		}
		if (stat.isSymbolicLink()) {
			try {
				sourcePath = await fs.realpath(sourcePath);
			} catch (error) {
				if (!isEnoent(error) && !hasFsCode(error, "ELOOP")) throw error;
				skip("missing or cyclic symlink");
				return;
			}
			if (!within(sourceRoot, sourcePath) || ancestors.has(sourcePath)) {
				skip("external or cyclic symlink");
				return;
			}
			stat = await fs.stat(sourcePath);
			const targetReason = skipReason(path.relative(sourceRoot, sourcePath), stat) ?? skipReason(relative, stat);
			if (targetReason) {
				skip(targetReason);
				return;
			}
		}
		const target = await lstatIfPresent(path.join(destination, relative));
		if (target && !(target.isDirectory() && stat.isDirectory())) {
			skip("already exists in Trailcam");
			return;
		}
		if (stat.isDirectory()) {
			if (!target) entries.push({ relative, source: sourcePath, operation: "directory", mode: stat.mode & 0o777 });
			ancestors.add(sourcePath);
			const names = await fs.readdir(sourcePath);
			for (const name of names.sort()) {
				const child = path.join(sourcePath, name);
				await visit(path.join(relative, name), child, await fs.lstat(child));
			}
			ancestors.delete(sourcePath);
		} else if (stat.isFile()) {
			const original = path.relative(sourceRoot, sourcePath);
			const privateFile = sensitive(relative) || sensitive(original);
			const linkable =
				link &&
				!privateFile &&
				LINKABLE_PATH.test(relative.split(path.sep).join("/")) &&
				LINKABLE_PATH.test(original.split(path.sep).join("/"));
			entries.push({
				relative,
				source: sourcePath,
				operation: linkable ? "link" : "copy",
				mode: privateFile ? 0o600 : stat.mode & 0o777,
			});
		} else {
			skip("not a regular file or directory");
		}
	}
	await visit("", sourceRoot, root);
	return entries;
}

// Trailcam's look is its own: OMP's start-screen marks and screen/display values are not carried over, so
// Trailcam's defaults (full screen, split tool details, framed messages, folded thinking) apply.
const CONFIG_FILE = /^(?:profiles\/[^/]+\/)?agent\/config\.yml$/;
const LOOK_KEYS = [
	"symbolPreset",
	"tui.screen",
	"display.splitToolDetails",
	"display.messageFrames",
	"display.toolActivity",
	"display.hideToolActivity",
	"hideThinkingBlock",
] as const;

/** `text` without {@link LOOK_KEYS} (nested or quoted-dotted), and the keys it had; unchanged when none or unparsable. */
function withoutLookSettings(text: string): { text: string; dropped: string[] } {
	let raw: unknown;
	try {
		raw = YAML.parse(text);
	} catch {
		return { text, dropped: [] };
	}
	if (!isRecord(raw)) return { text, dropped: [] };
	const dropped: string[] = [];
	for (const key of LOOK_KEYS) {
		let found = Object.hasOwn(raw, key);
		delete raw[key];
		const [group, leaf] = key.split(".");
		const nested = leaf ? raw[group!] : undefined;
		if (isRecord(nested) && Object.hasOwn(nested, leaf!)) {
			found = true;
			delete nested[leaf!];
			if (Object.keys(nested).length === 0) delete raw[group!];
		}
		if (found) dropped.push(key);
	}
	if (dropped.length === 0) return { text, dropped };
	return { text: Object.keys(raw).length === 0 ? "" : `${YAML.stringify(raw, null, 2)}\n`, dropped };
}

/** Copy one file; returns the look settings left out of a config file. */
async function copyFile(entry: ImportEntry, target: string): Promise<string[]> {
	const output = await fs.open(target, "wx", 0o600);
	try {
		await output.chmod(entry.mode);
		if (CONFIG_FILE.test(entry.relative)) {
			const { text, dropped } = withoutLookSettings(await Bun.file(entry.source).text());
			await output.writeFile(text);
			await output.close();
			return dropped;
		}
		await pipeline(Bun.file(entry.source).stream(), output.createWriteStream());
		return [];
	} catch (error) {
		await output.close();
		await fs.unlink(target);
		throw error;
	}
}

function reportLeftOut(dropped: ReadonlySet<string>): void {
	if (dropped.size === 0) return;
	process.stdout.write(
		`Left out OMP's look settings (${[...dropped].join(", ")}): Trailcam's own look applies; change it in /settings.\n`,
	);
}

/** Returns the look settings left out of imported config files. */
async function applyImport(source: string, destination: string, link: boolean): Promise<Set<string>> {
	// Re-plan after confirmation so a newly created destination is not overwritten.
	const entries = await planImport(source, destination, link);
	const directories: { target: string; mode: number }[] = [];
	const dropped = new Set<string>();
	await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
	for (const entry of entries) {
		if (entry.operation === "skip") continue;
		const target = path.join(destination, entry.relative);
		try {
			if (entry.operation === "directory") {
				await fs.mkdir(target, { mode: 0o700 });
				directories.push({ target, mode: entry.mode });
			} else if (entry.operation === "link") {
				await fs.symlink(entry.source, target, "file");
			} else {
				for (const key of await copyFile(entry, target)) dropped.add(key);
			}
		} catch (error) {
			// Abort on a directory race; its children must never follow a new symlink.
			if (!isEexist(error) || entry.operation === "directory") throw error;
		}
	}
	for (const { target, mode } of directories.reverse()) await fs.chmod(target, mode);
	return dropped;
}

/** Bootstrap only the default home; an explicit alternate home is left to normal config resolution. */
export async function initializeTrailcamHome(interactive: boolean): Promise<void> {
	const { source, destination, defaultDestination } = homePaths();
	if (destination !== defaultDestination || (await lstatIfPresent(destination))) return;
	const claude = resolveClaudePaths();
	if (
		(await lstatIfPresent(claude.configDir)) ||
		(await lstatIfPresent(claude.configFile)) ||
		(await lstatIfPresent(path.resolve(".claude"))) ||
		(await lstatIfPresent(path.resolve(".mcp.json")))
	) {
		if (interactive && process.stdin.isTTY && process.stdout.isTTY) {
			if (await confirmImport("Review your Claude Code setup for import? [y/N] ", false)) {
				const { runClaudeImport }: typeof ClaudeImportCli = require("./claude-import/cli");
				await runClaudeImport();
			}
		} else {
			process.stderr.write("Claude Code setup found; preview with: trailcam import claude-code --dry-run\n");
			if (!interactive && process.stdin.isTTY && process.stdout.isTTY) return;
		}
	}
	const sourceDir = await fs.stat(source).catch(error => {
		if (!isEnoent(error)) throw error;
	});
	if (sourceDir?.isDirectory()) {
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			process.stderr.write("OMP settings found; import later with: trailcam import-omp\n");
		} else if (interactive && (await confirmImport("Import your OMP settings from ~/.omp? [Y/n] ", true))) {
			reportLeftOut(await applyImport(source, destination, false));
			return;
		} else if (!interactive) {
			// An informational command or non-interactive launch in a terminal must not consume the offer.
			return;
		}
	}
	await fs.mkdir(destination, { recursive: true, mode: 0o700 });
}

export async function runImportOmp({ dryRun, link }: { dryRun: boolean; link: boolean }): Promise<void> {
	const { source, destination } = homePaths();
	if (!(await lstatIfPresent(source))) throw new Error("No OMP home found at ~/.omp.");
	const entries = await planImport(source, destination, link);
	process.stdout.write(`Import plan for ${JSON.stringify(destination)} (existing files are kept):\n`);
	for (const { relative, operation, reason } of entries) {
		process.stdout.write(`  ${operation} ${JSON.stringify(relative || ".")}${reason ? ` (${reason})` : ""}\n`);
	}
	if (dryRun) return;
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		process.stderr.write("No files imported: run in a terminal to confirm, or preview with --dry-run.\n");
		process.exitCode = 1;
		return;
	}
	if (!(await confirmImport("Apply this import? [y/N] ", false))) return;
	reportLeftOut(await applyImport(source, destination, link));
	process.stdout.write("OMP import complete.\n");
}
