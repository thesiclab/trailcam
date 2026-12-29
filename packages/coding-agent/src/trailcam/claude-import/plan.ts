import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, parseFrontmatter, sanitizeText } from "@thesiclab/trailcam-utils";
import { pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { stringifyYamlConfig } from "@thesiclab/trailcam-utils/yaml-config";
import { resolveClaudePaths } from "../../config/claude-paths";
import { expandAtImports } from "../../discovery/at-imports";
import { parseAgentFields } from "../../discovery/helpers";
import { readMCPConfigFile, removeMCPServer, updateMCPServer, validateServerName } from "../../mcp/config-writer";
import type { MCPServerConfig } from "../../mcp/types";
import { normalizeClaudeCodeToolName } from "../../tools/builtin-names";
import { writeFileAtomically } from "../../utils/atomic-file";
import { editUserHooks, hooksFilePath, readUserHooks } from "../hooks/file";
import { isProjectPath } from "../trust-store";
import { entryHash, folderReferences, type HookPlan, planHooks, type SourceFile } from "./hooks";
import { type About, mapSettings, modelSelector, type Note, serverReason, serversOf } from "./mappings";
import { claudeName, memoryProject } from "./memory";
import {
	digest,
	editConfig,
	group,
	type ImportRecord,
	readConfig,
	readRecord,
	recordFile,
	saveRecord,
	sourceBytes,
	sourceJson,
	withRecord,
} from "./store";

export interface ImportWhere {
	cwd: string;
	home: string;
	agentDir: string;
	env: Readonly<NodeJS.ProcessEnv>;
}
export const importWhere = (cwd = process.cwd()): ImportWhere => ({
	cwd: path.resolve(cwd),
	home: os.homedir(),
	agentDir: getAgentDir(),
	env: process.env,
});
export interface ImportPlan {
	/** The whole preview. */
	rows: string[];
	/** The rows that still matter after the import: what was archived, kept or left out. */
	notices: string[];
	/** What a notice is about, where that is known. */
	about: Map<string, About>;
	changed: boolean;
	/** The hooks it adds to hooks.yml. */
	hooks: HookPlan["hooks"];
	/** The hooks that Trailcam or Essence has itself. */
	archived: string[];
	apply: () => Promise<void>;
}
/** What the user is told about a hook that Trailcam has itself. `folder` holds the copy. */
export const archivedNotice = (name: string, folder: string): string =>
	`Trailcam or Essence has its own ${name}, so yours is not used. A copy is in ${folder}`;

/** A text as one row of the preview. A name in it can lose its tabs, line breaks and control characters. */
export const rowText = (text: string): string => sanitizeText(text).replace(/[\r\n\t]/g, " ");
/** Trailcam reads commands and agents from one folder, so a subfolder becomes part of the name. */
export const subfolderSeparator = process.platform === "win32" ? "-" : ":";
const assetFields = {
	agent: ["name", "description", "tools", "model"],
	command: ["description", "argument-hint"],
	skill: ["name", "description", "disable-model-invocation", "license", "compatibility", "metadata"],
};
const agentTools = ["Bash", "Glob", "Grep", "Write", "Edit", "WebSearch", "AskUserQuestion"];
export function assetIssue(kind: keyof typeof assetFields, text: string): string | undefined {
	try {
		const { frontmatter: f, body } = parseFrontmatter(text, {
			level: "fatal",
			rawKeys: true,
		});
		const unknown = Object.keys(f).filter(k => !assetFields[kind].includes(k));
		if (unknown.length) return `unsupported frontmatter: ${unknown.join(", ")}`;
		if (/!`|^\s*!```/m.test(body)) return "Claude shell substitution";
		if (kind === "agent") {
			if (!parseAgentFields({ name: f.name, description: f.description })) return "no usable name/description";
			if (
				f.tools !== undefined &&
				!(typeof f.tools === "string" ? f.tools.split(/\s*,\s*/) : Array.isArray(f.tools) ? f.tools : [null]).every(
					t => agentTools.includes(t),
				)
			)
				return "tool allowlist has no exact equivalent";
			if (f.model !== undefined && f.model !== "inherit" && !modelSelector(f.model))
				return "unsupported agent model";
		}
		if (kind === "skill") {
			if (f.name !== undefined && (typeof f.name !== "string" || /[\\/]/.test(f.name))) return "invalid skill name";
			if (!f.description) return "Trailcam needs a description to load a skill";
		}
	} catch {
		return "invalid frontmatter";
	}
}
/** A Claude Code agent in Trailcam's own agent format: its tool names, and no `inherit`. */
function agentText(text: string): string {
	const { frontmatter: f, body } = parseFrontmatter(text, { rawKeys: true });
	const tools = typeof f.tools === "string" ? f.tools.split(/\s*,\s*/) : (f.tools as string[] | undefined);
	const model = modelSelector(f.model);
	const fields = {
		name: f.name,
		description: f.description,
		...(tools ? { tools: tools.map(normalizeClaudeCodeToolName) } : {}),
		...(model ? { model } : {}),
	};
	return `---\n${stringifyYamlConfig(fields).trimEnd()}\n---\n${body}\n`;
}

async function kindOf(file: string): Promise<"file" | "folder" | "other" | undefined> {
	try {
		const stat = await fs.lstat(file);
		return stat.isFile() ? "file" : stat.isDirectory() ? "folder" : "other";
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}
/** Every regular file below `dir`, as sorted relative paths. Links are reported, never followed. */
async function filesBelow(dir: string, tell: Note): Promise<string[]> {
	const kind = await kindOf(dir);
	if (!kind) return [];
	if (kind !== "folder" || (await fs.realpath(dir)) !== dir) {
		tell(`SKIP ${dir}: a link or not a folder`, { file: dir });
		return [];
	}
	const found: string[] = [];
	async function walk(below: string): Promise<void> {
		for (const entry of await fs.readdir(path.join(dir, below), { withFileTypes: true })) {
			const relative = path.join(below, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== ".git") await walk(relative);
			} else if (entry.isFile()) found.push(relative);
			else tell(`SKIP ${path.join(dir, relative)}: a link or special file`, { file: path.join(dir, relative) });
		}
	}
	await walk("");
	return found.sort();
}
async function currentDigest(file: string): Promise<string | undefined> {
	try {
		return digest(await fs.readFile(file));
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}
/** `file` with the links in its existing part resolved. */
async function resolved(file: string): Promise<string> {
	try {
		return await fs.realpath(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		// A link to nothing: a write would create what it points to.
		const link = await fs.readlink(file).catch(() => undefined);
		if (link !== undefined) return path.resolve(path.dirname(file), link);
		return path.join(await resolved(path.dirname(file)), path.basename(file));
	}
}
/** The names Trailcam's own agents or skills already use → their file. */
async function namesInUse(files: string[]): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	for (const file of files) {
		const text = await Bun.file(file)
			.text()
			.catch(() => "");
		const { name } = parseFrontmatter(text, { level: "off" }).frontmatter;
		if (typeof name === "string") names.set(name, file);
	}
	return names;
}

/** With `hooksFile`, a file in the format of Claude Code's settings, only the hooks in that file are planned. */
export async function planClaudeImport(where: ImportWhere, undo = false, hooksFile?: string): Promise<ImportPlan> {
	const { cwd, home, agentDir, env } = where;
	const { configDir, configFile } = resolveClaudePaths(home, env);
	// No profile supplied by a checkout may persist operator decisions.
	if (isProjectPath(recordFile(agentDir), recordFile(agentDir), cwd) || pathIsWithinLexical(configDir, agentDir))
		throw new Error("Choose a Trailcam profile outside the project and Claude Code configuration.");
	const rows: string[] = [];
	const notices: string[] = [];
	const about: ImportPlan["about"] = new Map();
	const note: Note = text => {
		rows.push(rowText(text));
	};
	const tell: Note = (text, source) => {
		note(text);
		const row = rows[rows.length - 1];
		notices.push(row);
		if (source) about.set(row, source);
	};
	const tellAsset: Note = (text, source) => tell(text, { ...source, in2x: "recorded" });
	const before = await readRecord(agentDir);
	const mcpFile = path.join(agentDir, "mcp.json");
	if (undo) return planUndo(agentDir, before, mcpFile, { rows, notices, note, tell });

	const intoClaude = async (file: string) => pathIsWithinLexical(configDir, await resolved(file));
	for (const file of [hooksFilePath(agentDir), mcpFile, path.join(agentDir, "config.yml")])
		if (await intoClaude(file)) throw new Error(`${file} is a link into Claude Code's folder; replace it first.`);

	const claudeFolder = folderReferences(configDir, home);
	const after = structuredClone(before);
	const writes: { file: string; relative: string; source: SourceFile; replaces?: string }[] = [];
	/**
	 * Plan one copy. What the user already has, or changed since the last import, stays. With `sameName`, 2.x used the
	 * user's own too.
	 */
	async function copy(from: string, relative: string, source: SourceFile, sameName = false): Promise<boolean> {
		const file = path.join(agentDir, relative);
		if (await intoClaude(file)) {
			tell(`SKIP ${from}: ${file} is a link into Claude Code's folder; replace the link and import again`, { file });
			return false;
		}
		const hash = digest(source.bytes);
		const current = await currentDigest(file);
		if (current === hash) {
			note(`${from} is already in ${file}`);
			return true;
		}
		if (current !== undefined && current !== before.files[relative]) {
			tell(`KEEP ${file}: yours stays; ${from} is different`, {
				file,
				hash: current,
				in2x: sameName ? "never" : undefined,
			});
			return false;
		}
		writes.push({ file, relative, source, replaces: current });
		after.files[relative] = hash;
		note(`${current === undefined ? "COPY" : "UPDATE"} ${from} → ${file}`);
		return true;
	}
	async function read(file: string, say = tell): Promise<SourceFile | undefined> {
		try {
			return await sourceBytes(file);
		} catch {
			say(`SKIP ${file}: a link, a file with a second name, or too large`, { file });
		}
	}

	// Settings
	const settingsFile = hooksFile ?? path.join(configDir, "settings.json");
	let data = (await sourceJson(settingsFile)) ?? {};
	if (hooksFile)
		data = {
			env: data.env ?? {},
			hooks: data.hooks ?? {},
			disableAllHooks: data.disableAllHooks,
			autoMemoryEnabled: false,
		};
	const settings = mapSettings(
		data,
		text => note(`${path.basename(settingsFile)}: ${text}`),
		(text, source) => tell(`${path.basename(settingsFile)}: ${text}`, { ...source, file: settingsFile }),
		{ home, cwd, inClaude: file => pathIsWithinLexical(configDir, file) },
	);
	if (!hooksFile) settings.restricted.push(path.join(configDir, ".credentials.json"));
	const config = await readConfig(agentDir);
	const wantModel = settings.model;
	const model = group(config, ["modelRoles"]).default;
	const setModel = wantModel !== undefined && (model === undefined || model === before.model) && model !== wantModel;
	if (setModel) {
		after.model = wantModel;
		note(`model → modelRoles.default: ${wantModel}`);
	} else if (wantModel !== undefined && model !== wantModel)
		tell(`KEEP modelRoles.default: ${String(model)}; Claude Code has ${wantModel}`, { in2x: "never" });
	const approvals = group(config, ["tools", "approval"]);
	const setApprovals = Object.entries(settings.approval).filter(([tool, value]) => {
		const own = approvals[tool];
		if (own === value) return false;
		if (own !== undefined && own !== before.approval[tool]) {
			tell(`KEEP tools.approval.${tool}: ${String(own)}; Claude Code has ${value}`, { in2x: "never" });
			return false;
		}
		after.approval[tool] = value;
		note(`tools.approval.${tool}: ${value}`);
		return true;
	});
	const restricted = group(config, ["tools"]).restrictedFolders;
	const ownRestricted = restricted !== undefined && !Bun.deepEquals(restricted, before.restricted);
	const setRestricted = !hooksFile && !ownRestricted && !Bun.deepEquals(restricted, settings.restricted);
	if (setRestricted) {
		after.restricted = settings.restricted;
		note(`tools.restrictedFolders: ${settings.restricted.join(", ")}`);
	} else if (ownRestricted) {
		const missing = settings.restricted.filter(file => !Array.isArray(restricted) || !restricted.includes(file));
		if (missing.length) tell(`KEEP tools.restrictedFolders: yours stays; it does not have ${missing.join(", ")}`, {});
	}

	// Hooks
	const scriptsDir = path.join(agentDir, "hook-scripts");
	const planned = await planHooks(settings.hooks, settings, { home, configDir, scriptsDir }, (text, source) =>
		tell(`${path.basename(settingsFile)}: ${text}`, { ...source, file: settingsFile }),
	);
	const own = new Map((await readUserHooks(agentDir)).hooks.map(hook => [hook.name, hook]));
	const refused = new Set<string>();
	const scriptWrites = writes.length;
	for (const [relative, source] of planned.scripts)
		if (!(await copy(path.join(configDir, relative), path.join("hook-scripts", relative), source)))
			refused.add(relative);
	if (writes.length > scriptWrites)
		tell(`Look at the copied scripts in ${scriptsDir}: a script can need files that the import did not find`);
	const setHooks = planned.hooks.filter(({ hook, label, scripts, original }) => {
		const current = own.get(hook.name);
		if (Bun.deepEquals(current, hook)) return false;
		const recorded = before.hooks.find(item => item.name === hook.name);
		if (current && (hooksFile || !Bun.deepEquals(current, recorded))) {
			tell(`KEEP hook ${hook.name} in hooks.yml: yours stays; ${label} is different`, {
				file: settingsFile,
				hash: entryHash(original.matcher, original.hook),
				event: original.event,
			});
			return false;
		}
		if (scripts.some(script => refused.has(script)))
			tell(`Hook ${hook.name} runs your script in ${scriptsDir}, not Claude Code's`);
		after.hooks = [...after.hooks.filter(item => item !== recorded && item.name !== hook.name), hook];
		note(`${label} → hook ${hook.name} in hooks.yml (${hook.when}); it runs after you approve it`);
		return true;
	});
	for (const [name, { entries, files }] of planned.archive) {
		const folder = path.join("hooks-archive", name);
		const bytes = Buffer.from(`${JSON.stringify(entries, null, 2)}\n`);
		await copy(`hook ${name}`, path.join(folder, "claude-code-hook.json"), { bytes, mode: 0o600 });
		for (const [file, source] of files) await copy(`hook ${name}`, path.join(folder, file), source);
		tell(archivedNotice(name, path.join(agentDir, folder)));
	}

	// Instructions, commands, agents and skills
	const instructions = path.join(configDir, "CLAUDE.md");
	const claudeMd = hooksFile ? undefined : await read(instructions, tellAsset);
	if (claudeMd) {
		// Trailcam follows `@file` too: one into Claude Code's folder has to become part of the copy.
		const text = await expandAtImports(Buffer.from(claudeMd.bytes).toString("utf8"), instructions, {
			home,
			readFile: async file => {
				if (!pathIsWithinLexical(configDir, file)) return null;
				const source = await read(file);
				return source ? Buffer.from(source.bytes).toString("utf8") : null;
			},
		});
		await copy(instructions, "AGENTS.md", { bytes: Buffer.from(text), mode: 0o600 });
	}
	const isMine = (file: string) => Object.hasOwn(before.files, path.relative(agentDir, file));
	const below = async (folder: string) => {
		const dir = path.join(agentDir, folder);
		const names = await fs.readdir(dir).catch(() => []);
		return names.map(name => path.join(dir, name));
	};
	const agentNames = await namesInUse((await below("agents")).filter(file => file.endsWith(".md") && !isMine(file)));
	for (const kind of hooksFile ? [] : (["command", "agent"] as const)) {
		const dir = path.join(configDir, `${kind}s`);
		for (const relative of await filesBelow(dir, tellAsset)) {
			if (!relative.endsWith(".md")) continue;
			const file = path.join(dir, relative);
			const source = await read(file, tellAsset);
			if (!source) continue;
			const text = Buffer.from(source.bytes).toString("utf8");
			const issue = assetIssue(kind, text);
			if (issue) {
				tellAsset(`SKIP ${file}: ${issue}`, { file, hash: digest(source.bytes) });
				continue;
			}
			const target = path.join(`${kind}s`, relative.split(path.sep).join(subfolderSeparator));
			let sameName = kind === "command";
			if (kind === "agent") {
				const taken = agentNames.get(String(parseFrontmatter(text).frontmatter.name));
				if (taken && taken !== path.join(agentDir, target)) {
					tell(`KEEP ${taken}: yours stays; ${file} has the same name`, { in2x: "never" });
					continue;
				}
				sameName = taken !== undefined;
			}
			const bytes = kind === "agent" ? Buffer.from(agentText(text)) : source.bytes;
			await copy(file, target, { bytes, mode: 0o600 }, sameName);
		}
	}
	const skillFiles = (await below("skills")).map(dir => path.join(dir, "SKILL.md"));
	const skillNames = await namesInUse(skillFiles.filter(file => !isMine(file)));
	const skillSources = hooksFile ? [] : await filesBelow(path.join(configDir, "skills"), tellAsset);
	const skills = Map.groupBy(skillSources, file => file.split(path.sep)[0]);
	for (const [name, files] of skills) {
		const from = path.join(configDir, "skills", name);
		if (!files.includes(path.join(name, "SKILL.md"))) continue;
		const main = await read(path.join(from, "SKILL.md"), tellAsset);
		if (!main) continue;
		const text = Buffer.from(main.bytes).toString("utf8");
		const issue = assetIssue("skill", text);
		if (issue) {
			tellAsset(`SKIP ${from}: ${issue}`, { file: path.join(from, "SKILL.md"), hash: digest(main.bytes) });
			continue;
		}
		const target = path.join(agentDir, "skills", name);
		const named = parseFrontmatter(text).frontmatter.name;
		const taken = typeof named === "string" ? skillNames.get(named) : undefined;
		// One skill is one thing: never mix the user's files with Claude Code's.
		if (taken || ((await kindOf(target)) && !isMine(path.join(target, "SKILL.md")))) {
			const at = taken ? path.dirname(taken) : target;
			let same = !(await intoClaude(at));
			for (const file of files) {
				const source = same ? await read(path.join(configDir, "skills", file)) : undefined;
				same &&=
					source !== undefined &&
					digest(source.bytes) === (await currentDigest(path.join(agentDir, "skills", file)));
			}
			if (await intoClaude(at))
				tell(`SKIP ${from}: ${at} is a link into Claude Code's folder; replace the link and import again`, {
					file: at,
				});
			else if (same) note(`${from} is already in ${at}`);
			else
				tellAsset(`KEEP ${at}: yours stays; ${from} is different`, {
					// Without the same name, 2.x used both.
					file: taken ? undefined : path.join(from, "SKILL.md"),
					hash: digest(main.bytes),
				});
			continue;
		}
		for (const file of files) {
			const source = await read(path.join(configDir, "skills", file));
			if (source) await copy(path.join(configDir, "skills", file), path.join("skills", file), source);
		}
	}

	// Memory
	const primary = memoryProject(cwd);
	const chosen = data.autoMemoryDirectory;
	let memoryKey = (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME) || claudeName(primary);
	let memoryDir: string | undefined;
	if (chosen === undefined) {
		if (!/[\\/]/.test(memoryKey) && memoryKey !== "." && memoryKey !== "..")
			memoryDir = path.join(configDir, "projects", memoryKey, "memory");
	} else if (typeof chosen === "string" && (path.isAbsolute(chosen) || chosen.startsWith("~/"))) {
		memoryDir = path.resolve(chosen.startsWith("~/") ? path.join(home, chosen.slice(2)) : chosen);
		memoryKey = claudeName(memoryDir);
	}
	if (data.autoMemoryEnabled === false || env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1")
		note("SKIP memory: auto memory disabled");
	else if (!memoryDir) tell("SKIP memory: unsupported directory override", { in2x: "never" });
	else {
		const files = await filesBelow(memoryDir, tellAsset);
		if (files.length) {
			const folder =
				after.memory[primary] ??
				after.memory[memoryKey] ??
				(Object.keys(before.memory).length || (await kindOf(path.join(agentDir, "memory")))
					? path.join("memory", memoryKey)
					: "memory");
			delete after.memory[memoryKey];
			after.memory[primary] = folder;
			for (const file of files) {
				const source = await read(path.join(memoryDir, file));
				if (source) await copy(path.join(memoryDir, file), path.join(folder, file), source);
			}
			if (files.includes("MEMORY.md"))
				note(
					`${path.join(agentDir, folder, "MEMORY.md")}: sent to the model in ${primary} (first 200 lines / 25 KiB)`,
				);
		}
	}

	// MCP servers
	const userDoc = hooksFile ? undefined : await sourceJson(configFile);
	const ownServers = (await readMCPConfigFile(mcpFile)).mcpServers ?? {};
	const setServers: [string, MCPServerConfig][] = [];
	for (const [name, definition] of Object.entries(serversOf(userDoc))) {
		const reason =
			serverReason(definition) ??
			validateServerName(name) ??
			(JSON.stringify(definition).search(claudeFolder) === -1 ? undefined : "it runs from Claude Code's folder");
		if (reason) {
			tell(`SKIP ${configFile} MCP ${name}: ${reason}`, {
				file: configFile,
				hash: digest(JSON.stringify(definition)),
				in2x: "recorded",
			});
			continue;
		}
		const server = definition as MCPServerConfig;
		if (Bun.deepEquals(ownServers[name], server)) continue;
		if (ownServers[name] && !Bun.deepEquals(ownServers[name], before.servers[name])) {
			tell(`KEEP MCP ${name} in ${mcpFile}: yours stays; Claude Code's is different`, { in2x: "never" });
			continue;
		}
		setServers.push([name, server]);
		after.servers[name] = server;
		note(`MCP ${name} → ${mcpFile}; it starts after you approve that file`);
	}
	const localServers = Object.keys(serversOf(isRecord(userDoc?.projects) ? userDoc.projects[cwd] : undefined));
	if (localServers.length)
		tell(
			`MCP ${localServers.join(", ")}: only for this project in Claude Code, so not copied to your own mcp.json, which applies everywhere`,
		);

	const naming = writes.filter(
		({ relative, source }) =>
			!relative.startsWith("hooks-archive") &&
			Buffer.from(source.bytes).toString("utf8").search(claudeFolder) !== -1,
	);
	if (naming.length)
		tell(
			`These copies name Claude Code's folder in their text; change that where it matters: ${naming.map(w => w.file).join(", ")}`,
		);

	if (!hooksFile) await repoFiles(cwd, primary, configDir, { note, tell });

	const changed =
		writes.length + setHooks.length + setServers.length + setApprovals.length > 0 ||
		setModel ||
		setRestricted ||
		!Bun.deepEquals(after.memory, before.memory);
	note(changed ? "Claude Code's own files are not changed." : "No changes.");
	return {
		rows,
		notices,
		about,
		changed,
		hooks: setHooks,
		archived: [...planned.archive.keys()],
		apply: async () => {
			if (!changed) return;
			await withRecord(agentDir, before, async () => {
				for (const { file, replaces } of writes)
					if ((await currentDigest(file)) !== replaces)
						throw new Error(`${file} changed since this preview; plan again.`);
				// First, so that undo also works after an import that stopped halfway.
				await saveRecord(agentDir, after);
				for (const { file, source } of writes) {
					await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
					await writeFileAtomically(file, source.bytes, source.mode);
				}
				for (const [name, server] of setServers) await updateMCPServer(mcpFile, name, server);
				await editConfig(agentDir, next => {
					if (setModel) group(next, ["modelRoles"], true).default = wantModel;
					for (const [tool, value] of setApprovals) group(next, ["tools", "approval"], true)[tool] = value;
					if (setRestricted) group(next, ["tools"], true).restrictedFolders = settings.restricted;
				});
				if (setHooks.length)
					await editUserHooks(agentDir, file => {
						for (const { hook } of setHooks) {
							const at = file.hooks.findIndex(item => item.name === hook.name);
							if (at === -1) file.hooks.push(hook);
							else file.hooks[at] = hook;
						}
					});
			});
		},
	};
}

/** Name what a repo keeps for Claude Code: what Trailcam reads there itself, and what does not apply. */
async function repoFiles(
	cwd: string,
	primary: string,
	configDir: string,
	{ note, tell }: { note: Note; tell: Note },
): Promise<void> {
	const root = path.join(cwd, ".claude");
	if (root === configDir) return;
	for (const file of ["CLAUDE.md", ".mcp.json", ".claude/CLAUDE.md", ".claude/commands", ".claude/skills"])
		if (await kindOf(path.join(cwd, file)))
			note(`NATIVE ${path.join(cwd, file)}: Trailcam reads it from the project`);
	const files = [path.join(root, "settings.json"), path.join(root, "settings.local.json")];
	const shared = path.join(primary, ".claude");
	if (primary !== cwd && shared !== configDir) files.push(path.join(shared, "settings.local.json"));
	for (const file of files) {
		if (!(await kindOf(file))) continue;
		const data = await sourceJson(file).catch(() => undefined);
		const holds = data ? ` It holds: ${Object.keys(data).join(", ") || "nothing"}.` : " It could not be read.";
		tell(`${file} stays with the project and does not apply in Trailcam.${holds}`);
		const permissions = isRecord(data?.permissions) ? data.permissions : {};
		for (const action of ["deny", "ask"]) {
			const rules = permissions[action];
			if (Array.isArray(rules) && rules.length)
				tell(`WARNING ${file}: its ${action} rules do not protect you in Trailcam: ${rules.join(", ")}`);
		}
	}
	const agents = (await filesBelow(path.join(root, "agents"), tell)).filter(file => file.endsWith(".md"));
	if (agents.length)
		tell(`${path.join(root, "agents")} stays with the project and does not apply in Trailcam: ${agents.join(", ")}`);
}

async function planUndo(
	agentDir: string,
	record: ImportRecord,
	mcpFile: string,
	{ rows, notices, note, tell }: { rows: string[]; notices: string[]; note: Note; tell: Note },
): Promise<ImportPlan> {
	const files: string[] = [];
	for (const [relative, hash] of Object.entries(record.files)) {
		const file = path.join(agentDir, relative);
		const current = await currentDigest(file);
		if (current === hash) {
			files.push(file);
			note(`REMOVE ${file}`);
		} else if (current !== undefined) tell(`KEEP ${file}: you changed it after the import`);
	}
	const ownHooks = record.hooks.length ? (await readUserHooks(agentDir)).hooks : [];
	const hooks = new Set<string>();
	for (const hook of record.hooks) {
		const current = ownHooks.find(item => item.name === hook.name);
		if (Bun.deepEquals(current, hook)) {
			hooks.add(hook.name);
			note(`REMOVE hook ${hook.name} from hooks.yml`);
		} else if (current) tell(`KEEP hook ${hook.name} in hooks.yml: you changed it after the import`);
	}
	const ownServers = (await readMCPConfigFile(mcpFile)).mcpServers ?? {};
	const servers: string[] = [];
	for (const [name, server] of Object.entries(record.servers)) {
		if (Bun.deepEquals(ownServers[name], server)) {
			servers.push(name);
			note(`REMOVE MCP ${name} from ${mcpFile}`);
		} else if (ownServers[name]) tell(`KEEP MCP ${name} in ${mcpFile}: you changed it after the import`);
	}
	/** Take the import's values out of `config`; what the user changed stays. */
	function clear(config: Record<string, unknown>, say: Note, keep: Note): void {
		const take = (keys: string[], key: string, value: unknown) => {
			const at = group(config, keys);
			const id = [...keys, key].join(".");
			if (Bun.deepEquals(at[key], value)) {
				delete at[key];
				say(`REMOVE ${id}`);
			} else if (at[key] !== undefined) keep(`KEEP ${id}: you changed it after the import`);
		};
		if (record.model !== undefined) take(["modelRoles"], "default", record.model);
		for (const [tool, value] of Object.entries(record.approval)) take(["tools", "approval"], tool, value);
		if (record.restricted) take(["tools"], "restrictedFolders", record.restricted);
		const essence = group(config, ["essence"]);
		if (Array.isArray(essence.reread)) {
			const kept = essence.reread.filter(file => !record.reread.includes(file));
			if (kept.length < essence.reread.length) {
				say(`REMOVE from essence.reread: ${record.reread.join(", ")}`);
				if (kept.length) essence.reread = kept;
				else delete essence.reread;
			}
		}
		for (const keys of [["tools", "approval"], ["tools"], ["modelRoles"], ["essence"]]) {
			const parent = group(config, keys.slice(0, -1));
			const last = keys[keys.length - 1];
			if (isRecord(parent[last]) && !Object.keys(parent[last]).length) delete parent[last];
		}
	}
	clear(await readConfig(agentDir), note, tell);
	const changed = (await kindOf(recordFile(agentDir))) !== undefined;
	if (!changed) note("No changes.");
	return {
		rows,
		notices,
		about: new Map(),
		changed,
		hooks: [],
		archived: [],
		apply: async () => {
			if (!changed) return;
			await withRecord(agentDir, record, async () => {
				if (hooks.size)
					await editUserHooks(agentDir, file => {
						file.hooks = file.hooks.filter(
							hook => !hooks.has(hook.name) || !record.hooks.some(item => Bun.deepEquals(item, hook)),
						);
					});
				for (const name of servers) await removeMCPServer(mcpFile, name);
				await editConfig(agentDir, config =>
					clear(
						config,
						() => {},
						() => {},
					),
				);
				for (const file of files) {
					if ((await currentDigest(file)) !== record.files[path.relative(agentDir, file)]) continue;
					await fs.unlink(file);
					for (let dir = path.dirname(file); dir !== agentDir; dir = path.dirname(dir)) {
						// Only an empty folder goes.
						if (
							!(await fs.rmdir(dir).then(
								() => true,
								() => false,
							))
						)
							break;
					}
				}
				await fs.unlink(recordFile(agentDir));
			});
		},
	};
}
