import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import { clearCache } from "../../capability/fs";
import { resolveClaudePaths } from "../../config/claude-paths";
import { listClaudePluginRoots, SOURCE_PATHS } from "../../discovery/helpers";
import { listOmpExtensionRoots } from "../../discovery/omp-extension-roots";
import { executablePolicy } from "../../extensibility/executable-policy";
import { hookName, isShippedName } from "../claude-import/hooks";
import { type OldRecord, type OldScope, oldRecordFile, readOldRecord } from "../claude-import/old-record";
import { archivedNotice, type ImportWhere, planClaudeImport } from "../claude-import/plan";
import { digest, editConfig, group, readConfig, readRecord, sourceBytes, sourceJson } from "../claude-import/store";
import { hookScripts } from "../essence/learning-owners";
import { hookChanges, isHooksPart } from "../hooks/approval";
import { editUserHooks, HooksFileError, hooksFilePath, readUserHooks, type UserHook } from "../hooks/file";
import { approvalStore, approve, readApprovals, reviewFile } from "../trust-store";
import {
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
			["restart-claim", "restart-claim-guard"],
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
	if (parts.length) open.push({ text: `${cwd}: the import no longer brings ${parts.join("; ")}` });
	const lost = [
		...(decided("deny").length ? [`deny rules for ${name(decided("deny"))}`] : []),
		...(decided("prompt").length ? [`ask rules for ${name(decided("prompt"))}`] : []),
		...(scope.restricted.length ? [`restricted folders ${name(scope.restricted)}`] : []),
	];
	if (lost.length)
		open.push({
			text: `WARNING ${cwd}: these no longer protect you: ${lost.join("; ")}. Set them in config.yml if you still want them`,
		});
}

/** The usable `orgs` of the old ticket script's settings: a non-empty list of non-empty names. */
const names = (value: unknown): string[] =>
	Array.isArray(value) && value.length && value.every(item => typeof item === "string" && item.trim())
		? (value as string[])
		: [];

async function upgrade(where: ImportWhere, found: Found): Promise<{ notice: string[]; open: OpenItem[] }> {
	const { agentDir, cwd, home, env } = where;
	const { configDir } = resolveClaudePaths(home, env);
	const notice: string[] = [];
	const open: OpenItem[] = [];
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
		for (const text of plan.notices) {
			const name = /^`([^`]+)` isn't compatible/.exec(text)?.[1];
			if (name) addArchived(name, path.join(agentDir, "hooks-archive", name));
			if (/(?:^|: )(?:SKIP|KEEP|WARNING)\b|stays with Claude Code|could not be copied/.test(text))
				open.push({ text });
			else notice.push(text);
		}
		const settings = path.join(configDir, "settings.json");
		const reviewed = found.record?.user?.hooks.find(({ file }) => file === settings);
		if (plan.hooks.length)
			notice.push(`Hooks moved to hooks.yml: ${plan.hooks.map(({ hook }) => hook.name).join(", ")}`);
		// Once hooks.yml has approvals of its own, those of 2.x no longer count.
		const known = approvals.some(entry => isHooksPart(entry, hooksFilePath(agentDir)));
		if (hooksFile || known || !reviewed || !wasApproved(settings)) return;
		// 2.x approved the entry, not its scripts: one that was written after the import may differ from what ran then.
		const { mtimeMs } = await fs.stat(oldRecordFile(agentDir));
		for (const { hook, original, scripts } of plan.hooks) {
			const hash = digest(JSON.stringify([original.matcher, original.hook]));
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
			open.push({ text: `${file} was not moved: 2.x ran only .ts and .js files from this folder`, file });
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
	if (added.length)
		notice.push(`Hooks from the old folders are now in hooks.yml: ${added.map(hook => hook.name).join(", ")}`);
	for (const hook of found.doubles) await archive(doubleOf(hook)!, hookScripts(hook.run!, home), hook);
	for (const { file } of found.repo)
		open.push({ text: `${file} no longer runs. It belongs to the repository, so it was not changed`, file });
	for (const { file } of found.plugins)
		open.push({ text: `${file} no longer runs. The plugin needs an update from its author`, file });

	// Settings of the shipped hooks
	const orgs = archived.has("ticket-guard")
		? names((await sourceJson(path.join(configDir, "ticket-guard.json")).catch(() => undefined))?.orgs)
		: [];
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
	const ticketCopies = archived.get("ticket-guard");
	if (ticketCopies) {
		notice.push(
			orgs.length
				? `ticket-guard asks for a ticket on pull requests of: ${orgs.join(", ")}`
				: "ticket-guard: the owners in your old script were not moved. Trailcam asks about each repo at its next pull request.",
			"ticket-guard: a ticket id with any prefix counts now.",
		);
		open.push({
			text: `ticket-guard: only the pull request part is built in. Anything else your script checked, such as database logins, no longer runs. The copy is in ${[...new Set(ticketCopies)].join(" and ")}`,
		});
	}
	if (archived.has("pr-opened"))
		notice.push(
			"pr-opened is off, and your old helper's own settings were not moved. Turning it on in /hooks asks for a model.",
		);

	if (executablePolicy && approved.size) {
		const changes = hookChanges(agentDir, await readUserHooks(agentDir), cwd, env);
		const kept = changes.filter(({ name, problem }) => approved.has(name) && !problem);
		if (kept.length) {
			await approve(
				cwd,
				kept.flatMap(change => change.approvals),
			);
			notice.push(`Still approved, because they did not change: ${kept.map(({ name }) => name).join(", ")}`);
		}
	}
	if (record) await fs.rm(oldRecordFile(agentDir), { force: true });
	if (found.store)
		open.push({
			text: `Your Essence store is in Claude Code's folder (${found.store}). To move it: ${upgradeCommand} --move-essence`,
			file: found.store,
		});
	return { notice: [...new Set(notice)], open };
}

/** The items that still wait: those with a file are done once the file is gone. */
export async function stillOpen(open: OpenItem[]): Promise<OpenItem[]> {
	const there = await Promise.all(
		open.map(async ({ file }) => !file || (await fs.lstat(file).catch(() => undefined)) !== undefined),
	);
	return open.filter((_, index) => there[index]);
}

export const noticeText = (notice: string[], open: OpenItem[]): string =>
	[
		...notice,
		...(open.length ? ["Not moved, or no longer working:", ...open.map(({ text }) => `- ${text}`)] : []),
	].join("\n");

/**
 * Bring a 2.x setup to 3.0.0, once. Returns what to tell the user, or undefined when there is nothing to say. It never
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
				if (again) return;
				return { text: (await find(where)) ? undoneText : undefined };
			}
			const open = await stillOpen(record.open);
			return {
				text: open.length
					? `From the upgrade, still to look at: ${open.length}. ${upgradeCommand} lists them.`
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
				if (halfway.state === "undone") undone = halfway;
				else await restoreBackup(agentDir, cwd, halfway);
				// Putting the record of the import back gave it a new time, and scripts older than it stay approved.
				const file = oldRecordFile(agentDir);
				const time = (halfway.files.find(entry => entry.file === file)?.mtime ?? 0) / 1000;
				await fs.utimes(file, time, time).catch(() => {});
			}
			const found = await find(where);
			if (!found) return;
			const record = await startBackup(agentDir, cwd, approvalStore());
			try {
				Object.assign(record, await upgrade(where, found));
				await finishBackup(agentDir, cwd, record);
				// Discovery may have read the old files already.
				clearCache();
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
			return [
				"Trailcam 3.0.0 changed where hooks and copied Claude Code setup live.",
				noticeText(record.notice, record.open),
				`Look at the copied scripts before you approve hooks. Backup: ${record.folder}`,
				`Show this again: ${upgradeCommand} · Undo everything: ${upgradeCommand} --undo`,
			].join("\n");
		});
	} catch (error) {
		const reason =
			error instanceof HooksFileError
				? `${error.message}. hooks.yml was left as it is; fix that line`
				: errorMessage(error);
		if (stuck) return `The upgrade from Trailcam 2.x stopped: ${reason}. ${stuck}. The next start tries again.`;
		const next = undone ? `To try again: ${upgradeCommand} --again` : "The next start tries again.";
		return `The upgrade from Trailcam 2.x was not done, and nothing was changed: ${reason}. ${next}`;
	}
}

/** Stop listing what did not move. */
export async function dismissOpen(agentDir: string): Promise<void> {
	const record = await readUpgrade(agentDir);
	if (record) await saveUpgrade(agentDir, { ...record, open: [] });
}
