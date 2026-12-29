import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, logger } from "@thesiclab/trailcam-utils";
import { pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { clearCache } from "../../capability/fs";
import { resolveClaudePaths } from "../../config/claude-paths";
import { listClaudePluginRoots, SOURCE_PATHS } from "../../discovery/helpers";
import { listOmpExtensionRoots } from "../../discovery/omp-extension-roots";
import { executablePolicy } from "../../extensibility/executable-policy";
import { entryHash, hookName, isShippedName } from "../claude-import/hooks";
import { type About, serversOf } from "../claude-import/mappings";
import { type OldRecord, type OldScope, oldRecordFile, readOldRecord } from "../claude-import/old-record";
import { archivedNotice, type ImportWhere, planClaudeImport, rowText, subfolderSeparator } from "../claude-import/plan";
import { digest, editConfig, group, readConfig, readRecord, sourceBytes, sourceJson } from "../claude-import/store";
import { hookScripts } from "../essence/learning-owners";
import { hookChanges, isHooksPart } from "../hooks/approval";
import { editUserHooks, HooksFileError, hooksFilePath, readUserHooks, type UserHook } from "../hooks/file";
import { approvalStore, approve, readApprovals, reviewFile } from "../trust-store";
import {
	bytesOf,
	finishBackup,
	type OpenItem,
	readUpgrade,
	recordPath,
	restoreBackup,
	saveUpgrade,
	startBackup,
	upgradeDir,
	type UpgradeRecord,
} from "./backup";
import { essenceProfile, storeInClaude, storeOf } from "./essence";

export const upgradeCommand = "trailcam upgrade-2x";
export const undoneText = `The upgrade from Trailcam 2.x was undone, so your hooks, skills and instructions from 2.x are not loaded.\nTo upgrade again: ${upgradeCommand} --again`;

const storeText = "Your Essence store is in Claude Code's folder";
/** Each item once: 3.0.0 and 3.0.1 saved some twice. */
const once = (open: OpenItem[]): OpenItem[] => [...new Map(open.map(item => [item.text, item])).values()];

interface FolderHook {
	file: string;
	/** Its id in the `disabledExtensions` of 2.x. */
	id: string;
}
/** What a 2.x setup left. */
interface Found {
	record?: OldRecord;
	/** In the user's own old folders. */
	hooks: FolderHook[];
	/** In the old folders of repositories. */
	repo: FolderHook[];
	plugins: FolderHook[];
	essenceHooks?: string;
	/** Imported hooks that Trailcam has itself by now. */
	doubles: UserHook[];
	configProtection?: unknown;
	/** Owners whose repositories may be deleted. */
	allowed: string[];
	/** Trailcam's names of the hooks that are off. */
	off: string[];
	store?: string;
}

async function hooksIn(root: string): Promise<FolderHook[]> {
	const found: FolderHook[] = [];
	for (const type of ["pre", "post"]) {
		const dir = path.join(root, "hooks", type);
		for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
			const { name } = entry;
			if (name.startsWith(".") || !(entry.isFile() || entry.isSymbolicLink())) continue;
			const tool = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
			found.push({ file: path.join(dir, name), id: `hook:${type}:${tool}:${name}` });
		}
	}
	return found.sort((a, b) => (a.file < b.file ? -1 : 1));
}

async function pluginHooks({ home, cwd, agentDir }: ImportWhere): Promise<FolderHook[]> {
	const roots = [
		...(await listClaudePluginRoots(home, cwd)).roots,
		...(await listOmpExtensionRoots({ home, cwd, agentDir, repoRoot: null })),
	];
	const dirs = [...new Set(roots.map(root => root.path))];
	return (await Promise.all(dirs.map(hooksIn))).flat();
}

const doubleOf = (hook: UserHook): string | undefined => {
	const scripts = hook.run ? hookScripts(hook.run) : [];
	return scripts.length && scripts.every(isShippedName) ? hookName(scripts[0]) : undefined;
};

async function find(where: ImportWhere): Promise<Found | undefined> {
	const { agentDir, cwd, home, env } = where;
	const record = await readOldRecord(agentDir);
	const projects = new Set([cwd, ...Object.keys(record?.projects ?? {})]);
	projects.delete(home);
	const repo = await Promise.all([...projects].map(dir => hooksIn(path.join(dir, SOURCE_PATHS.native.projectDir))));
	// With these the Essence adapter still runs the file itself.
	const essenceHooks = path.join(home, ".trailcam", "essence-hooks.json");
	const movable = !env.ESSENCE_DIR && !env.ESSENCE_HOOKS_FILE && (await Bun.file(essenceHooks).exists());
	const imported = (await readRecord(agentDir)).hooks;
	const found: Found = {
		record,
		hooks: await hooksIn(agentDir),
		repo: repo.flat(),
		plugins: await pluginHooks(where),
		essenceHooks: movable ? essenceHooks : undefined,
		doubles: (await readUserHooks(agentDir)).hooks.filter(
			hook => doubleOf(hook) && imported.some(item => item.name === hook.name),
		),
		configProtection: group(await readConfig(agentDir), ["guards"]).configProtection,
		allowed: [],
		off: [],
	};
	let store: string | undefined;
	try {
		store = storeOf(essenceProfile(where).readForManagement());
		found.store = await storeInClaude(where);
	} catch (error) {
		logger.warn("The upgrade could not read the Essence settings", { error: errorMessage(error) });
	}
	if (store) {
		const read = (name: string) => sourceJson(path.join(store, name)).catch(() => undefined);
		const owners = (await read("repo-delete.json"))?.allowed_owners;
		if (Array.isArray(owners)) found.allowed = owners.filter(owner => typeof owner === "string" && owner !== "");
		const switches = (await read(".essence-check-switches.json")) ?? {};
		for (const [old, name] of [
			["repo-delete", "repo-delete-guard"],
			["spawn-guard", "spawn-guard"],
		])
			if (switches[old] === false) found.off.push(name);
	}
	const { doubles, configProtection, allowed, off } = found;
	const any =
		record ||
		found.hooks.length + found.repo.length + found.plugins.length + doubles.length + allowed.length + off.length ||
		found.essenceHooks ||
		configProtection !== undefined ||
		found.store;
	return any ? found : undefined;
}

/** Add settings to a shipped hook. What the user already has in hooks.yml wins. */
function addSettings(trailcam: Record<string, unknown>, name: string, settings: Record<string, unknown>): void {
	const now = trailcam[name];
	trailcam[name] = { ...settings, ...(isRecord(now) ? now : now === undefined ? {} : { switch: now }) };
}

/** Name what an import made in a project did there: nothing of it applies any more. */
function tellProject(cwd: string, scope: OldScope, open: OpenItem[]): void {
	const name = (values: string[]) => values.join(", ");
	const agents = scope.assets.filter(({ kind }) => kind === "agent").map(asset => asset.name);
	const servers = scope.servers.map(server => server.name);
	const decided = (decision: string) => Object.keys(scope.approval).filter(tool => scope.approval[tool] === decision);
	const parts = [
		...scope.hooks.filter(({ hooks }) => hooks.length).map(({ file, hooks }) => `${hooks.length} hooks from ${file}`),
		...(scope.model ? [`the model ${scope.model}`] : []),
		...(decided("allow").length ? [`allowed tools ${name(decided("allow"))}`] : []),
		...(agents.length ? [`agents ${name(agents)}`] : []),
		...(servers.length ? [`tool servers for this project only: ${name(servers)}`] : []),
	];
	if (parts.length) open.push({ text: `${cwd}: no longer used in this project: ${parts.join("; ")}`, file: cwd });
	const lost = [
		...(decided("deny").length ? [`deny rules for ${name(decided("deny"))}`] : []),
		...(decided("prompt").length ? [`ask rules for ${name(decided("prompt"))}`] : []),
		...(scope.restricted.length ? [`restricted folders ${name(scope.restricted)}`] : []),
	];
	if (lost.length)
		open.push({
			text: `WARNING ${cwd}: these no longer protect you: ${lost.join("; ")}. Set them in config.yml if you still want them`,
			file: cwd,
		});
}

/** The usable `orgs` of the old ticket script's settings: a non-empty list of non-empty names. */
const names = (value: unknown): string[] =>
	Array.isArray(value) && value.length && value.every(item => typeof item === "string" && item.trim())
		? (value as string[])
		: [];

/** An import notice in the words of the upgrade. */
const plain = (text: string) => text.replace(/(^|: )SKIP (.+?): /, "$1$2 was not moved: ").replace(/(^|: )KEEP /, "$1");

/** Whether 2.x used what a notice is about. If not, nothing is lost. */
function usedIn2(record: OldRecord | undefined, { file, hash, event, in2x }: About): boolean {
	if (!in2x) return true;
	if (in2x === "never" || !record) return false;
	return [...(record.user ? [record.user] : []), ...Object.values(record.projects)].some(
		scope =>
			scope.hooks.some(({ hooks }) => hooks.some(item => item.event === event && item.hash === hash)) ||
			scope.servers.some(item => item.hash === hash) ||
			scope.assets.some(
				asset =>
					asset.file === file ||
					// 2.x read these in place, with the files beside them.
					((asset.kind === "skill" || asset.kind === "memory") &&
						file !== undefined &&
						pathIsWithinLexical(path.dirname(asset.file), file)),
			),
	);
}

/** `notice` has the details; `replaced` names the user's hooks that Trailcam's own replace. */
async function upgrade(
	where: ImportWhere,
	found: Found,
): Promise<{ notice: string[]; open: OpenItem[]; replaced: string[] }> {
	const { agentDir, cwd, home, env } = where;
	const { configDir } = resolveClaudePaths(home, env);
	const notice: string[] = [];
	const open: OpenItem[] = [];
	/** What did not move and 2.x did not use either. */
	const left: string[] = [];
	/** Hooks that are now in hooks.yml. */
	const moved: string[] = [];
	/** Archived hooks: name → the folders of their copies. */
	const archived = new Map<string, string[]>();
	const addArchived = (name: string, folder: string) => archived.set(name, [...(archived.get(name) ?? []), folder]);
	/** Hooks that were approved and have not changed since. */
	const approved = new Set<string>();
	const approvals = (() => {
		try {
			return readApprovals(cwd);
		} catch {
			return [];
		}
	})();
	const wasApproved = (file: string) => reviewFile(approvals, file, cwd).state === "approved";

	async function runImport(from: ImportWhere, hooksFile?: string): Promise<void> {
		const plan = await planClaudeImport(from, false, hooksFile);
		await plan.apply();
		for (const name of plan.archived) addArchived(name, path.join(agentDir, "hooks-archive", name));
		for (const text of plan.notices) {
			const about = plan.about.get(text);
			if (!about) notice.push(text);
			// The Essence adapter of 2.x ran the hooks in its own file without a record.
			else if (hooksFile || usedIn2(found.record, about))
				open.push({ text: plain(text), file: about.file, hash: about.hash, event: about.event });
			else left.push(plain(text));
		}
		const settings = path.join(configDir, "settings.json");
		const reviewed = found.record?.user?.hooks.find(({ file }) => file === settings);
		moved.push(...plan.hooks.map(({ hook }) => hook.name));
		// Once hooks.yml has approvals of its own, those of 2.x no longer count.
		const known = approvals.some(entry => isHooksPart(entry, hooksFilePath(agentDir)));
		if (hooksFile || known || !reviewed || !wasApproved(settings)) return;
		// 2.x approved the entry, not its scripts: one that was written after the import may differ from what ran then.
		const { mtimeMs } = await fs.stat(oldRecordFile(agentDir));
		for (const { hook, original, scripts } of plan.hooks) {
			const hash = entryHash(original.matcher, original.hook);
			if (!reviewed.hooks.some(item => item.event === original.event && item.hash === hash)) continue;
			const outside = hookScripts(hook.run ?? "", home).filter(file => !file.startsWith(agentDir + path.sep));
			const times = await Promise.all(
				[...scripts.map(script => path.join(configDir, script)), ...outside].map(async file =>
					fs.stat(file).then(
						stat => stat.ctimeMs,
						() => Number.POSITIVE_INFINITY,
					),
				),
			);
			if (times.every(time => time < mtimeMs)) approved.add(hook.name);
		}
	}

	const { record } = found;
	if (record?.user) {
		// 2.x asked for the folders of both; the import alone would keep only the user's own list.
		const folders = record.user.restricted;
		await editConfig(agentDir, config => {
			const tools = group(config, ["tools"]);
			if (Array.isArray(tools.restrictedFolders))
				tools.restrictedFolders = [...new Set([...tools.restrictedFolders, ...folders])];
		});
		// The memory folder belongs to the project the import ran in.
		const memory = Object.keys(record.projects).filter(project =>
			record.projects[project].assets.some(({ kind }) => kind === "memory"),
		);
		for (const project of memory.length ? memory : [cwd]) await runImport({ ...where, cwd: project });
		notice.push(
			"Skills, commands, agents, memory and settings from Claude Code are now copies in Trailcam's folder.",
		);
	}
	for (const [project, scope] of Object.entries(record?.projects ?? {})) tellProject(project, scope, open);
	if (found.essenceHooks) {
		const readable = await sourceJson(found.essenceHooks).catch(() => undefined);
		if (readable) await runImport(where, found.essenceHooks);
		else
			open.push({
				text: `${found.essenceHooks} could not be read, so its hooks were not moved`,
				file: found.essenceHooks,
			});
	}

	// Hooks from the old folders stay where they are, and hooks.yml names them.
	const disabled = (await readConfig(agentDir)).disabledExtensions;
	const own = await readUserHooks(agentDir);
	const taken = new Set(own.hooks.map(hook => hook.name));
	const added: UserHook[] = [];
	async function archive(name: string, files: string[], entry?: UserHook): Promise<void> {
		const base = path.join(agentDir, "hooks-archive", name);
		let folder = base;
		// An earlier copy stays.
		for (let n = 2; await fs.lstat(folder).catch(() => undefined); n++) folder = `${base}-${n}`;
		await fs.mkdir(folder, { recursive: true, mode: 0o700 });
		for (const file of files) {
			const source = await sourceBytes(await fs.realpath(file).catch(() => file));
			if (source) await Bun.write(path.join(folder, path.basename(file)), source.bytes);
		}
		if (entry) await Bun.write(path.join(folder, "hook.json"), `${JSON.stringify(entry, null, 2)}\n`);
		addArchived(name, folder);
		notice.push(archivedNotice(name, folder));
	}
	for (const { file, id } of found.hooks) {
		if (!/\.[jt]s$/.test(file)) {
			left.push(`${file} was not moved: 2.x ran only .ts and .js files from this folder`);
			continue;
		}
		if (isShippedName(file)) {
			await archive(hookName(file), [file]);
			continue;
		}
		if (own.hooks.some(hook => hook.file && path.resolve(agentDir, hook.file) === file)) continue;
		const base = hookName(file);
		let name = base;
		for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
		taken.add(name);
		added.push({
			name,
			file,
			...(Array.isArray(disabled) && disabled.includes(id) ? { switch: "off" as const } : {}),
		});
		if (wasApproved(file)) approved.add(name);
	}
	moved.push(...added.map(hook => hook.name));
	for (const hook of found.doubles) await archive(doubleOf(hook)!, hookScripts(hook.run!, home), hook);
	for (const { file } of found.repo)
		open.push({ text: `${file} no longer runs. It belongs to the repository, so it was not changed`, file });
	for (const { file } of found.plugins)
		open.push({ text: `${file} no longer runs. The plugin needs an update from its author`, file });

	// Settings of the shipped hooks
	const ticketCopies = archived.get("ticket-guard");
	const ticketSettings =
		ticketCopies && (await sourceJson(path.join(configDir, "ticket-guard.json")).catch(() => undefined));
	const orgs = names(ticketSettings?.orgs);
	// Not approved here: any program can write the old files, and some of this loosens a guard.
	await editUserHooks(
		agentDir,
		file => {
			file.hooks = [
				...file.hooks.filter(hook => !found.doubles.some(double => double.name === hook.name)),
				...added,
			];
			const { trailcam } = file;
			for (const name of found.off) addSettings(trailcam, name, { switch: "off" });
			if (found.configProtection === false) addSettings(trailcam, "config-guard", { switch: "off" });
			if (found.allowed.length) {
				const now = trailcam["repo-delete-guard"];
				const allow = isRecord(now) && Array.isArray(now.allow) ? now.allow : [];
				addSettings(trailcam, "repo-delete-guard", {});
				(trailcam["repo-delete-guard"] as Record<string, unknown>).allow = [
					...new Set([...allow, ...found.allowed]),
				];
			}
			if (orgs.length) {
				addSettings(trailcam, "ticket-guard", { "in-title": "refuse" });
				const guard = trailcam["ticket-guard"] as Record<string, unknown>;
				const repos = isRecord(guard.repos) ? guard.repos : {};
				const known = new Set(Object.keys(repos).map(repo => repo.toLowerCase()));
				const fresh = orgs.map(org => `${org.trim()}/*`).filter(repo => !known.has(repo.toLowerCase()));
				guard.repos = { ...repos, ...Object.fromEntries(fresh.map(repo => [repo, "required"])) };
			}
		},
		false,
	);
	if (found.configProtection !== undefined) {
		await editConfig(agentDir, config => {
			const guards = group(config, ["guards"]);
			delete guards.configProtection;
			if (!Object.keys(guards).length) delete config.guards;
		});
		notice.push("guards.configProtection is now config-guard in hooks.yml.");
	}
	if (found.off.length + found.allowed.length + orgs.length || found.configProtection === false)
		notice.push("The switches and settings of Trailcam's own hooks apply after you approve them in the popup.");
	if (found.off.length) notice.push(`Still switched off, now in hooks.yml: ${found.off.join(", ")}`);
	if (found.allowed.length) notice.push(`repo-delete-guard still allows: ${found.allowed.join(", ")}`);
	if (ticketCopies) {
		notice.push(
			`ticket-guard asks ${orgs.length ? `for a ticket on pull requests of: ${orgs.join(", ")}` : "about each repo at its next pull request"}. A ticket id with any prefix counts.`,
		);
		if (names(ticketSettings?.write_logins).length)
			open.push({
				text: `ticket-guard no longer checks database logins, as your script did. The copy is in ${ticketCopies[0]}`,
				file: ticketCopies[0],
			});
	}
	if (archived.has("pr-opened"))
		notice.push(
			"pr-opened is off, and your old helper's own settings were not moved. Turning it on in /hooks asks for a model.",
		);

	if (moved.length) notice.unshift(`Hooks now in hooks.yml: ${moved.join(", ")}`);
	if (executablePolicy) {
		const changes = hookChanges(agentDir, await readUserHooks(agentDir), cwd, env);
		const kept = changes.filter(({ name, problem }) => approved.has(name) && !problem);
		if (kept.length)
			await approve(
				cwd,
				kept.flatMap(change => change.approvals),
			);
		const waiting = changes.filter(change => moved.includes(change.name) && !kept.includes(change));
		if (waiting.length) notice.push(`Not approved yet: ${waiting.map(({ name }) => name).join(", ")}`);
	}
	if (left.length) notice.push("Left out, and not used by 2.x either:", ...left.map(text => `- ${text}`));
	if (record) await fs.rm(oldRecordFile(agentDir), { force: true });
	if (found.store)
		open.push({
			text: `${storeText} (${found.store}). To move it: ${upgradeCommand} --move-essence`,
			file: found.store,
		});
	return {
		notice: [...new Set(notice)],
		open: once(open),
		replaced: [...archived.keys()],
	};
}

/** Why 3.0.0 and 3.0.1 skipped a file or folder of Claude Code. */
const skipped =
	/^SKIP (.+): (?:unsupported frontmatter: .+|tool allowlist has no exact equivalent|a link or special file|a link or not a folder|a link, a file with a second name, or too large|Claude shell substitution|no usable name\/description|unsupported agent model|invalid skill name|Trailcam needs a description to load a skill|invalid frontmatter)$/;
const kept = /^KEEP .+: yours stays; (.+) (?:is different|has the same name)$/;
/** With two copies, joined by "and", the text does not say where one path ends. */
const ticketCopy = /^ticket-guard: only the pull request part is built in\..+ The copy is in ((?!.* and ).+)$/;
const unknownEvent = /^settings\.json: hooks\.(.+) stays with Claude Code: Trailcam has no hooks for this event$/;

/** Every path there is now that a saved text can mean: saving changed tabs and control characters in names. */
async function pathsSavedAs(saved: string, known: string[]): Promise<string[]> {
	const start = known.find(dir => rowText(dir) === rowText(saved));
	if (start) return [start];
	const parent = path.dirname(saved);
	if (parent === saved) return [saved];
	const name = path.basename(saved);
	const found = await Promise.all(
		(await pathsSavedAs(parent, known)).map(async dir => {
			const entries = await fs.readdir(dir).catch((error): string[] => {
				if (isEnoent(error)) return [];
				throw error;
			});
			const same = entries.filter(entry => rowText(entry) === rowText(name));
			// Where upper and lower case are the same, the folder can list it in another case.
			if (!entries.includes(name) && (await fs.lstat(path.join(dir, name)).catch(() => undefined))) same.push(name);
			return same.map(entry => path.join(dir, entry));
		}),
	);
	return found.flat();
}

/** Whether Trailcam has a skill, command or agent with the name of this one in Claude Code's folder. */
async function hasOwn(source: string, configDir: string, agentDir: string): Promise<boolean> {
	const [kind, ...names] = path.relative(configDir, source).split(path.sep);
	let name: string;
	if (kind === "skills") {
		// Another file inside a skill is not the skill.
		if (names.length !== 1 && !(names.length === 2 && names[1] === "SKILL.md")) return false;
		name = names[0];
	} else {
		if ((kind !== "commands" && kind !== "agents") || !source.endsWith(".md")) return false;
		name = names.join(subfolderSeparator).slice(0, -".md".length);
	}
	// The user may have made a command of a skill.
	const own = [path.join("skills", name, "SKILL.md"), `commands/${name}.md`, `agents/${name}.md`];
	return (await Promise.all(own.map(file => Bun.file(path.join(agentDir, file)).exists()))).includes(true);
}

/**
 * 3.0.0 and 3.0.1 saved only the text of most items. Whether what it names is gone, or Trailcam has a skill, command or
 * agent of that name by now. A text it does not know is never solved.
 */
async function solvedByText(text: string, { agentDir, home, env }: ImportWhere): Promise<boolean> {
	const { configDir } = resolveClaudePaths(home, env);
	try {
		const event = unknownEvent.exec(text)?.[1];
		if (event || text.startsWith("KEEP modelRoles.default: ")) {
			const settings = (await sourceJson(path.join(configDir, "settings.json"))) ?? {};
			if (!event) return settings.model === undefined;
			return !isRecord(settings.hooks) || !Object.keys(settings.hooks).some(key => rowText(key) === event);
		}
		const skip = skipped.exec(text)?.[1];
		const source = skip ?? (kept.exec(text) ?? ticketCopy.exec(text))?.[1];
		// A name that lost all its characters no longer makes a whole path.
		if (!source || path.resolve(source) !== source) return false;
		const there = await pathsSavedAs(source, [configDir, agentDir]);
		if (!skip) return !there.length;
		return (await Promise.all(there.map(file => hasOwn(file, configDir, agentDir)))).every(Boolean);
	} catch {
		// Unreadable now, so nothing shows that it is solved.
		return false;
	}
}

/** Whether an item still waits: its file is there and still holds what the item is about. */
async function waits({ text, file, hash, event }: OpenItem, where: ImportWhere): Promise<boolean> {
	if (text.startsWith(storeText))
		return storeInClaude(where).then(
			store => store !== undefined,
			// Unreadable settings do not tell where the store is.
			() => true,
		);
	if (!file) return !(await solvedByText(text, where));
	if (!(await fs.lstat(file).catch(() => undefined))) return false;
	if (!hash) return true;
	try {
		const bytes = await bytesOf(file);
		if (!bytes) return false;
		if (digest(bytes) === hash) return true;
		if (path.extname(file) !== ".json") return false;
		const data: unknown = JSON.parse(bytes.toString("utf8"));
		if (!isRecord(data)) return true;
		const groups = event && isRecord(data.hooks) ? data.hooks[event] : undefined;
		const hooks: unknown[] = Array.isArray(groups) ? groups : [];
		return (
			hooks.some(
				entry =>
					isRecord(entry) &&
					Array.isArray(entry.hooks) &&
					entry.hooks.some(hook => entryHash(entry.matcher ?? "", hook) === hash),
			) ||
			[...Object.values(serversOf(data)), ...Object.entries(isRecord(data.env) ? data.env : {})].some(
				entry => digest(JSON.stringify(entry)) === hash,
			)
		);
	} catch {
		// Unreadable now, as in the middle of an edit.
		return true;
	}
}

/** An item with its number in the list, which stays the same when other items are fixed or dismissed. */
interface ListedItem {
	number: number;
	text: string;
}
/** The items that are neither fixed, gone nor dismissed. */
export async function stillOpen(where: ImportWhere, open: OpenItem[]): Promise<ListedItem[]> {
	const items = once(open);
	const waiting = await Promise.all(items.map(async item => !item.accepted && (await waits(item, where))));
	return items.flatMap(({ text }, index) => (waiting[index] ? { number: index + 1, text } : []));
}

const openText = (items: OpenItem[]) => items.map(({ text }) => `- ${text}`);

/** Everything the upgrade did. */
export const noticeText = (notice: string[], open: ListedItem[]): string =>
	[
		...notice,
		...(open.length
			? [
					"No longer working, or to look at:",
					...open.map(({ number, text }) => `${number}. ${text}`),
					`Stop listing these: ${upgradeCommand} --dismiss. Only some: add their numbers, as in --dismiss 3,5`,
				]
			: []),
	].join("\n");

const shownAtStart = 5;
/** What the first start says: what the user must know or do. */
function startText(home: string, open: OpenItem[], replaced: string[]): string {
	const warnings = open.filter(({ text }) => text.startsWith("WARNING"));
	const others = open.filter(item => !warnings.includes(item));
	const more = others.length - shownAtStart;
	return [
		`Trailcam 3 moved your 2.x setup to its own folder. Details: ${upgradeCommand} · Undo: ${upgradeCommand} --undo`,
		...(replaced.length
			? [
					`Trailcam or Essence has its own ${replaced.join(", ")}, so yours no longer runs, nor anything else it checked.`,
				]
			: []),
		...(open.length ? ["No longer working, or to look at:", ...openText(warnings)] : []),
		...openText(others.slice(0, shownAtStart)),
		...(more > 0 ? [`- and ${more} more in the details`] : []),
	]
		.join("\n")
		.replaceAll(home + path.sep, `~${path.sep}`);
}

/**
 * Bring a 2.x setup to 3.x, once. Returns what to tell the user, or undefined when there is nothing to say. It never
 * throws and never asks: when a step fails, everything is put back and the next start tries again. After an undo it only
 * upgrades with `again`, which the user has to ask for.
 */
export async function upgradeFrom2(where: ImportWhere, again = false): Promise<string | undefined> {
	const { agentDir, cwd } = where;
	let stuck: string | undefined;
	let undone: UpgradeRecord | undefined;
	try {
		const waiting = async () => {
			const record = await readUpgrade(agentDir);
			if (!record || record.state === "started") return;
			if (record.state === "undone") {
				undone = record;
				if (again) return;
				return { text: (await find(where)) ? undoneText : undefined };
			}
			const open = await stillOpen(where, record.open);
			return {
				text: open.length
					? `From the upgrade, still to look at: ${open.length}. ${upgradeCommand} lists them, and with --dismiss stops this.`
					: undefined,
			};
		};
		const done = await waiting();
		if (done) return done.text;
		if (!(await fs.lstat(agentDir).catch(() => undefined))) return;
		if (!(await readUpgrade(agentDir)) && !(await find(where))) return;
		return await withFileLock(path.join(agentDir, "upgrade-3.0"), async () => {
			// Another Trailcam that started at the same time was first.
			const other = await waiting();
			if (other) return other.text;
			const halfway = await readUpgrade(agentDir);
			if (halfway) {
				if (halfway.state !== "undone") await restoreBackup(agentDir, cwd, halfway);
				// Putting the record of the import back gave it a new time, and scripts older than it stay approved.
				const file = oldRecordFile(agentDir);
				const time = (halfway.files.find(entry => entry.file === file)?.mtime ?? 0) / 1000;
				await fs.utimes(file, time, time).catch(() => {});
			}
			const found = await find(where);
			if (!found) return;
			const record = await startBackup(agentDir, cwd, approvalStore());
			try {
				const { notice, open, replaced } = await upgrade(where, found);
				Object.assign(record, { notice, open });
				await finishBackup(agentDir, cwd, record);
				// Discovery may have read the old files already.
				clearCache();
				return startText(where.home, open, replaced);
			} catch (error) {
				record.state = "started";
				try {
					await restoreBackup(agentDir, cwd, record);
				} catch (failed) {
					stuck = `${errorMessage(failed)}. Not everything was put back; your files are in ${record.folder}`;
					throw error;
				}
				// Folders of an earlier upgrade stay: they can hold what its undo replaced.
				await fs.rm(record.folder, { recursive: true, force: true });
				if (undone) await saveUpgrade(agentDir, undone);
				else await fs.rm(recordPath(agentDir), { force: true });
				await fs.rmdir(upgradeDir(agentDir)).catch(() => {});
				throw error;
			}
		});
	} catch (error) {
		const reason =
			error instanceof HooksFileError
				? `${error.message}. hooks.yml was left as it is; fix that line`
				: errorMessage(error);
		if (stuck) return `The upgrade from Trailcam 2.x stopped: ${reason}. ${stuck}. The next start tries again.`;
		if (undone && !again) return `${reason}.\n${undoneText}`;
		const next = undone ? `To try again: ${upgradeCommand} --again` : "The next start tries again.";
		return `The upgrade from Trailcam 2.x was not done, and nothing was changed: ${reason}. ${next}`;
	}
}

/** Stop listing what did not move, or only these numbers. Returns the numbers not in the list; then nothing changed. */
export async function dismissOpen(where: ImportWhere, numbers?: string[]): Promise<string[]> {
	const { agentDir } = where;
	const record = await readUpgrade(agentDir);
	if (!record) return [];
	if (!numbers) {
		await saveUpgrade(agentDir, { ...record, open: [] });
		return [];
	}
	const listed = new Set((await stillOpen(where, record.open)).map(({ number }) => String(number)));
	const wrong = numbers.filter(number => !listed.has(number));
	if (!wrong.length) {
		const open = once(record.open);
		for (const number of numbers) open[Number(number) - 1].accepted = true;
		await saveUpgrade(agentDir, { ...record, open });
	}
	return wrong;
}
