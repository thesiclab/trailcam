import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { companionHooks, hookScripts } from "../essence/learning-owners";
import { credentialPrefix } from "../guards";
import type { UserHook } from "../hooks/file";
import { shippedHooks } from "../hooks/shipped";
import type { ClaudeHook, MappedSettings, Note } from "./mappings";
import { digest, sourceBytes } from "./store";

/** Trailcam's own hooks, and the scripts and rules that ship with Essence, which may not be installed. */
const shippedNames = new Set([
	...shippedHooks.map(hook => hook.name),
	"essence-brush-rules",
	"essence-check",
	"essence-now",
	"essence-nudge",
	"essence-reduce",
	"essence-reread",
	"essence-scan",
	"essence-synthesize",
	"session-start-verify",
	"brush-rules",
	"repo-delete",
	"restart-claim",
	"spawn-guard",
	"unfinished-work",
]);
/** Whether a script has the name of a hook that ships with Trailcam or Essence. */
export const isShippedName = (file: string): boolean => shippedNames.has(hookName(file));
export const hookName = (file: string): string =>
	path
		.basename(file, path.extname(file))
		.toLowerCase()
		.replace(/[^a-z0-9.-]+/g, "-");

/** Claude Code's own files and records: never part of a hook, and some hold keys. */
const claudeOwn = new Set([
	".credentials.json",
	"settings.json",
	"settings.local.json",
	".claude.json",
	"CLAUDE.md",
	"history.jsonl",
	"projects",
	"sessions",
	"todos",
	"file-history",
	"shell-snapshots",
]);

export interface SourceFile {
	bytes: Uint8Array;
	mode: number;
}
/** How the record of a 2.x import names a hook: by the digest of its matcher and entry. */
export const entryHash = (matcher: unknown, hook: unknown): string => digest(JSON.stringify([matcher, hook]));
export interface HookPlan {
	/** Entries for hooks.yml, in Claude Code's order. */
	hooks: { hook: UserHook; label: string; scripts: string[]; original: ClaudeHook["original"] }[];
	/** Path below Claude Code's folder → the script, and the files it loads from beside it. */
	scripts: Map<string, SourceFile>;
	/** Hooks that Trailcam has itself: name → the entries, and the script files by name. */
	archive: Map<string, { entries: Record<string, unknown>[]; files: Map<string, SourceFile> }>;
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** Every way a shell command names `dir`, Claude Code's folder; the group is the path below it. */
export function folderReferences(dir: string, home: string): RegExp {
	const names = [escaped(dir), "\\$CLAUDE_CONFIG_DIR", "\\$\\{CLAUDE_CONFIG_DIR\\}"];
	if (dir !== home && pathIsWithinLexical(home, dir))
		names.push(`(?:~|"\\$HOME"|\\$HOME|"\\$\\{HOME\\}"|\\$\\{HOME\\})/${escaped(path.relative(home, dir))}`);
	return new RegExp(`(?:${names.join("|")})(?![\\w.-])([^\\s'"\`;|&()<>]*)`, "g");
}

/** Reads scripts below Claude Code's folder. A link to a script is read as the script. */
class ClaudeFolder {
	readonly #entries = new Map<string, Map<string, boolean>>();

	constructor(readonly dir: string) {}

	/** The path below the folder, or undefined for a path outside it or one of Claude Code's own files. */
	inside(file: string): string | undefined {
		const relative = path.relative(this.dir, file);
		if (!relative || !pathIsWithinLexical(this.dir, file)) return;
		return claudeOwn.has(relative.split(path.sep)[0]) ? undefined : relative;
	}

	async read(file: string): Promise<SourceFile | undefined> {
		try {
			return await sourceBytes(await fs.realpath(file));
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) return;
			throw error;
		}
	}

	/** Whether `file` is a folder; undefined when there is no such file or folder. */
	async #isFolder(file: string): Promise<boolean | undefined> {
		const dir = path.dirname(file);
		let entries = this.#entries.get(dir);
		if (!entries) {
			entries = new Map();
			this.#entries.set(dir, entries);
			for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
				entries.set(entry.name, entry.isDirectory());
		}
		return entries.get(path.basename(file));
	}

	/** The files `script` names that lie beside it: imports, sourced files and data files. */
	async loadedBy(script: string, text: string): Promise<Set<string>> {
		const found = new Set<string>();
		const words = new Set(text.match(/[\w@.-]+(?:\/[\w@.-]+)*/g));
		const dir = path.dirname(script);
		const bases = [dir];
		for (const word of words) {
			const folder = path.join(dir, word);
			if (/^[\w-]+$/.test(word) && this.inside(folder) && (await this.#isFolder(folder))) bases.push(folder);
		}
		for (const word of words) {
			const paths = [word];
			// `$DIR/lib/x.sh` leaves `DIR/lib/x.sh`.
			for (let at = word.indexOf("/"); at !== -1; at = word.indexOf("/", at + 1)) paths.push(word.slice(at + 1));
			// Python's `lib.util` and `.util`.
			const dotted = word.replace(/^\.+|\.+$/g, "");
			if (dotted.includes(".") || dotted !== word) paths.push(dotted.replaceAll(".", "/"), dotted);
			for (const base of bases)
				for (const relative of paths) {
					if (!relative) continue;
					const at = path.resolve(base, relative);
					for (const end of ["", ".py", ".sh", ".js", ".mjs", ".cjs", ".ts", ".json"]) {
						if ((await this.#isFolder(at + end)) === false) await this.#add(found, dir, at + end);
					}
					if (await this.#isFolder(at)) {
						for (const index of ["__init__.py", "index.js", "index.ts"])
							if ((await this.#isFolder(path.join(at, index))) === false)
								await this.#add(found, dir, path.join(at, index));
					}
				}
		}
		found.delete(script);
		return found;
	}

	async #add(found: Set<string>, from: string, file: string): Promise<void> {
		if (!this.inside(file)) return;
		found.add(file);
		for (let dir = path.dirname(file); dir !== from && pathIsWithinLexical(from, dir); dir = path.dirname(dir)) {
			const init = path.join(dir, "__init__.py");
			if ((await this.#isFolder(init)) === false) found.add(init);
		}
	}
}

/** `cd dir && python3 x.py` with the full path of each file it names: approval looks for scripts by their path. */
async function withFullPaths(
	command: string,
	home: string,
	claude: string,
): Promise<{ command: string; dir?: string }> {
	const start = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|"']+)\s*&&\s*/.exec(command);
	if (!start) return { command };
	const dir = start[1]
		.replace(/^["']|["']$/g, "")
		.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home)
		.replace(/^(?:\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})(?=\/|$)/, () => claude);
	if (!path.isAbsolute(dir) || /[^\w@%+:,./-]/.test(dir)) return { command };
	const words = command.slice(start[0].length).split(/(\s+)/);
	let found = false;
	for (const [index, word] of words.entries()) {
		if (!/^[\w.][\w./-]*$/.test(word)) continue;
		const file = path.join(dir, word);
		if (!(await fs.stat(file).catch(() => undefined))?.isFile()) continue;
		words[index] = file;
		found = true;
	}
	return found ? { command: `cd ${dir} && ${words.join("")}`, dir: path.normalize(dir) } : { command };
}

async function shippedDigests(): Promise<Set<string>> {
	const dir = companionHooks();
	const found = new Set<string>();
	if (!dir) return found;
	for (const name of await fs.readdir(dir).catch(() => [])) {
		const file = Bun.file(path.join(dir, name));
		if ((await file.stat()).isFile()) found.add(digest(await file.bytes()));
	}
	return found;
}

/** Decide for each hook: into hooks.yml with its scripts copied, archived, or skipped with a reason. */
export async function planHooks(
	sources: ClaudeHook[],
	{ exports, variables }: Pick<MappedSettings, "exports" | "variables">,
	where: { home: string; configDir: string; scriptsDir: string },
	tellAbout: Note,
): Promise<HookPlan> {
	const plan: HookPlan = { hooks: [], scripts: new Map(), archive: new Map() };
	if (!sources.length) return plan;
	const claude = new ClaudeFolder(where.configDir);
	const named = folderReferences(where.configDir, where.home);
	const shipped = await shippedDigests();
	const scriptsDir = where.scriptsDir.split(path.sep).join("/");
	const names = new Set<string>();

	for (const source of sources) {
		const { label, original } = source;
		const tell = (text: string) =>
			tellAbout(text, {
				hash: entryHash(original.matcher, original.hook),
				event: original.event,
				in2x: "recorded",
			});
		let { command } = source;
		// The runner approves the scripts a command names, and cannot look into what the command itself exports.
		for (const [name, value] of variables)
			command = command.replace(
				new RegExp(`"\\$(?:\\{${name}\\}|${name})"|\\$(?:\\{${name}\\}|${name}(?!\\w))`, "g"),
				found => (found.startsWith('"') && value.startsWith("$") ? `"${value}"` : value),
			);
		if (credentialPrefix(command) !== undefined) {
			tell(`SKIP ${label}: its command holds a literal key; read the key inside a script instead`);
			continue;
		}
		const full = await withFullPaths(command, where.home, where.configDir);
		command = full.command;
		const references = Array.from(command.matchAll(named), match => path.join(where.configDir, match[1])).filter(
			file => file !== full.dir,
		);
		const scripts = [
			...new Set([
				...references,
				...hookScripts(command, where.home).filter(file => path.isAbsolute(file) && !file.includes("$")),
			]),
		];
		const files = new Map<string, SourceFile>();
		let unreadable: string | undefined;
		for (const script of scripts) {
			try {
				const file = await claude.read(script);
				if (file) files.set(script, file);
			} catch {
				unreadable = script;
			}
		}

		const isShipped = (script: string) => {
			const file = files.get(script);
			return isShippedName(script) || (file !== undefined && shipped.has(digest(file.bytes)));
		};
		if (scripts.length && scripts.every(isShipped)) {
			const name = hookName(scripts[0]);
			const saved = plan.archive.get(name) ?? { entries: [], files: new Map<string, SourceFile>() };
			saved.entries.push(source.original);
			for (const [script, file] of files) saved.files.set(path.basename(script), file);
			plan.archive.set(name, saved);
			continue;
		}

		const missing = unreadable ?? references.find(file => !files.has(file) || !claude.inside(file));
		if (missing !== undefined) {
			tell(`SKIP ${label}: it uses ${missing} in Claude Code's folder, which is not a script that can be copied`);
			continue;
		}
		if (references.length && /[^\w@%+:,./-]/.test(scriptsDir)) {
			tell(`SKIP ${label}: ${scriptsDir} has characters that cannot stand in its command`);
			continue;
		}
		const copies = new Map<string, SourceFile>();
		const queue = references.map(file => [file, files.get(file)] as const);
		for (const [file, content] of queue) {
			const relative = claude.inside(file);
			const read = content ?? (await claude.read(file).catch(() => undefined));
			if (!relative || copies.has(relative)) continue;
			if (!read) {
				tell(`${label}: ${file} could not be copied; look at the scripts that load it`);
				continue;
			}
			copies.set(relative, read);
			const text = read.bytes.length <= 1024 * 1024 && Buffer.from(read.bytes).toString("utf8");
			if (!text || text.includes("\0")) continue;
			for (const next of await claude.loadedBy(file, text)) queue.push([next, undefined]);
		}
		for (const [relative, file] of copies) plan.scripts.set(relative, file);

		const run = command.replace(named, (_, below: string) =>
			path.posix.join(scriptsDir, path.normalize(below).split(path.sep).join("/")),
		);
		const own = scripts.find(script => !isShipped(script));
		const base = (own && hookName(own)) || `${source.fields.when}-hook`;
		let name = base;
		for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
		names.add(name);
		const { when, ...rest } = source.fields;
		plan.hooks.push({
			hook: { name, when, run: [...exports, run].join("; "), ...rest },
			label,
			scripts: [...copies.keys()],
			original: source.original,
		});
	}
	return plan;
}
