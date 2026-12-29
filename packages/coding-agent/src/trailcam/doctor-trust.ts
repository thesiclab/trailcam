import * as fs from "node:fs";
import * as path from "node:path";
import { errorMessage, expandTilde, isEnoent } from "@thesiclab/trailcam-utils";
import { findRepoRoot } from "../capability/fs";
import type { LoadContext, SourceMeta } from "../capability/types";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { getCapability } from "../discovery";
import { getExtensionNameFromPath } from "../discovery/helpers";
import { listPackageExtensionModules } from "../extensibility/extensions/loader";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "../extensibility/plugins/loader";
import { cfgDisabledExtensions, cfgExtensions } from "../extensibility/settings";
import { type DoctorResult, off, ok, problem, shellArg } from "./doctor-result";
import { findItem17Host } from "./item17-install";
import { requiresSourceApproval, trustedDiscoveryIds } from "./policy";
import {
	type Approval,
	canonicalPath,
	fingerprint,
	followsAdminUpdates,
	type HostLookups,
	isProjectPath,
	matchesApproval,
	readApprovals,
} from "./trust-store";

export interface DoctorSource {
	path: string;
	project?: boolean;
	item17?: boolean;
}

interface DiscoveryInputs {
	cwd: string;
	home: string;
	agentDir: string;
	settings: Settings;
	/** `--extension` paths this session was started with. */
	explicit?: readonly string[];
}

async function item17Directory(file: string): Promise<string | undefined> {
	try {
		const dir = (await fs.promises.stat(file)).isDirectory() ? file : path.dirname(file);
		const manifest: unknown = await Bun.file(path.join(dir, "package.json")).json();
		if (manifest && typeof manifest === "object" && "name" in manifest && manifest.name === "trailcam-item17") {
			return dir;
		}
	} catch {
		// A configured copy can be missing its manifest as well as its site config.
	}
	if (path.basename(file) === "item17") return file;
	if (path.basename(file) === "index.ts" && path.basename(path.dirname(file)) === "item17") return path.dirname(file);
}

/** Enumerate the candidates before admission; never load the discovered modules. */
export async function walkDoctorSources({
	cwd,
	home,
	agentDir,
	settings,
	explicit = [],
}: DiscoveryInputs): Promise<DoctorSource[]> {
	const ctx: LoadContext = { cwd, home, agentDir, repoRoot: await findRepoRoot(cwd) };
	ctx.extensionRoots = {
		explicit: [],
		configured: cfgExtensions.get(settings),
		configuredLevel: settings.extensionsSourceLevel(),
		mode: "merge",
	};
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	const disabledExtensions = new Set(cfgDisabledExtensions.get(settings));
	const [discovered, configured, plugins, item17] = await Promise.all([
		Promise.all(
			trustedDiscoveryIds.map(async id => {
				const capability = getCapability<{ _source: SourceMeta }>(id)!;
				const providers = capability.providers.filter(
					provider =>
						!disabledProviders.has(provider.id) && (id !== "extension-modules" || provider.id === "native"),
				);
				const results = await Promise.all(providers.map(provider => provider.load(ctx)));
				return results.flatMap(({ items }) =>
					items.flatMap(item => {
						const { _source: source } = item;
						const extensionId = capability.toExtensionId?.(item);
						return requiresSourceApproval(id, source.path) &&
							!(extensionId && disabledExtensions.has(extensionId))
							? [{ path: source.path, project: source.level === "project" }]
							: [];
					}),
				);
			}),
		),
		listPackageExtensionModules(ctx.extensionRoots.configured, cwd, {
			plugins: false,
			configuredLevel: ctx.extensionRoots.configuredLevel,
		}),
		getEnabledPlugins(cwd, { home }),
		Promise.all(
			[...ctx.extensionRoots.configured, ...explicit].map(file =>
				item17Directory(path.resolve(cwd, expandTilde(file, home))),
			),
		),
	]);
	const itemDirs = new Set(
		item17.filter((dir): dir is string => dir !== undefined).map(dir => canonicalPath(dir) ?? dir),
	);
	const candidates: DoctorSource[] = discovered.flat();
	for (const plugin of plugins) {
		for (const file of resolvePluginExtensionPaths(plugin)) {
			if (!disabledExtensions.has(`extension-module:${getExtensionNameFromPath(file)}`)) {
				candidates.push({ path: file, project: plugin.scope === "project" });
			}
		}
	}
	for (const module of configured) {
		if (!module.toggleable || !disabledExtensions.has(`extension-module:${getExtensionNameFromPath(module.path)}`)) {
			candidates.push({ path: module.path, project: module.level === "project" });
		}
	}
	for (const file of explicit) candidates.push({ path: path.resolve(cwd, expandTilde(file, home)) });
	return [
		...candidates.filter(source => {
			const file = canonicalPath(source.path) ?? source.path;
			return !itemDirs.has(path.dirname(file)) && !itemDirs.has(file);
		}),
		...Array.from(itemDirs, dir => ({
			path: dir,
			project: ctx.extensionRoots?.configuredLevel === "project",
			item17: true,
		})),
	];
}

interface TrustInputs {
	cwd: string;
	home: string;
	trustOff: boolean;
	item17Loaded?: boolean;
	processEnv: NodeJS.ProcessEnv;
	walk: () => Promise<readonly DoctorSource[]>;
	lookups?: HostLookups;
}

async function storeOwner(uid: number): Promise<string> {
	try {
		for (const line of (await Bun.file("/etc/passwd").text()).split("\n")) {
			const [name, , id] = line.split(":");
			if (id === String(uid) && name) return name;
		}
	} catch {
		// sudo also accepts a numerical uid.
	}
	return `#${uid}`;
}

function approvalStoreFix(dir: string, owner?: string): string {
	const file = path.join(dir, "trusted-extensions.json");
	const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (directory?.isDirectory() && (directory.mode & 0o722) !== 0o700) return `chmod 700 ${shellArg(dir)}`;
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (entry?.isFile() && (entry.mode & 0o622) !== 0o600) return `chmod 600 ${shellArg(file)}`;
	return `repair ${shellArg(file)}${owner ? ` as ${owner}` : ""}`;
}

/** `site.json` beside the extension: JSON with an optional `access.file`, the path of `access.md`. */
async function readSite(directory: string): Promise<{ access?: { file: string } } | undefined> {
	try {
		const site: unknown = await Bun.file(path.join(directory, "site.json")).json();
		if (!site || typeof site !== "object" || Array.isArray(site)) return;
		if (!("access" in site) || site.access === undefined) return {};
		const access = site.access;
		if (
			!access ||
			typeof access !== "object" ||
			!("file" in access) ||
			typeof access.file !== "string" ||
			!access.file
		)
			return;
		return { access: { file: access.file } };
	} catch {
		return;
	}
}

async function checkItem17(directory: string): Promise<DoctorResult[]> {
	const site = await readSite(directory);
	if (!site)
		return [
			problem(
				`Item 17 site.json is missing or invalid: ${directory}`,
				`configure site.json in ${shellArg(directory)}`,
			),
		];
	if (!site.access) return [ok(`Item 17 site.json is valid: ${directory}`)];
	const file = path.resolve(directory, site.access.file);
	const fix = `restore the site's access map at ${shellArg(file)}`;
	try {
		if ((await fs.promises.stat(file)).isFile()) return [ok("Item 17 access map present")];
	} catch (error) {
		if (!isEnoent(error)) return [problem(`Cannot read Item 17 access map at ${file}: ${errorMessage(error)}`, fix)];
	}
	return [problem(`Item 17 access map missing at ${file}`, fix)];
}

export async function checkDoctorTrust({
	cwd,
	home,
	trustOff,
	item17Loaded,
	processEnv,
	walk,
	lookups,
}: TrustInputs): Promise<DoctorResult[]> {
	const results: DoctorResult[] = [];
	let approvals: Approval[] | undefined;
	let owner: string | undefined;
	const dir = path.join(canonicalPath(home) ?? home, ".trailcam");
	if (trustOff) {
		results.push(off("extension trust is off (TRAILCAM_EXTENSION_TRUST=off)"));
	} else {
		try {
			const uid = process.getuid?.();
			const storeUid = fs.lstatSync(dir, { throwIfNoEntry: false })?.uid ?? uid;
			if (uid !== undefined && storeUid !== undefined && storeUid !== uid) owner = await storeOwner(storeUid);
			approvals = readApprovals(cwd, home, storeUid);
		} catch (error) {
			let fix = `review ownership and permissions on ${shellArg(dir)}`;
			try {
				fix = approvalStoreFix(dir, owner);
			} catch {
				// A directory we cannot stat cannot safely be repaired with chmod alone.
			}
			results.push(problem(`Cannot read the extension approval store: ${errorMessage(error)}`, fix));
		}
	}

	let sources: readonly DoctorSource[];
	try {
		sources = await walk();
	} catch (error) {
		return [
			...results,
			problem(
				`Could not inspect extension sources: ${errorMessage(error)}`,
				"review extension paths and permissions in /settings",
			),
		];
	}
	const unique = new Map<string, DoctorSource>();
	for (const source of sources) {
		const absolute = path.resolve(cwd, source.path);
		const canonical = canonicalPath(absolute) ?? absolute;
		const prior = unique.get(canonical);
		unique.set(canonical, {
			path: canonical,
			project: prior?.project || source.project || isProjectPath(absolute, canonical, cwd, home),
			item17: prior?.item17 || source.item17,
		});
	}
	if (approvals) {
		for (const source of unique.values()) {
			const project = source.project === true;
			const match = approvals.find(entry => matchesApproval(entry, source.path, project, lookups));
			if (match) {
				if (followsAdminUpdates(match, source.path, project, lookups)) {
					results.push(ok(`${source.path} is approved and follows administrator updates`));
				}
				continue;
			}
			const previous = approvals.find(entry => entry.path === source.path);
			const prefix = owner ? `sudo -u ${shellArg(owner)} ` : "";
			const fix = `${prefix}trailcam trust ${project ? "--project " : ""}${shellArg(source.path)}`;
			try {
				const current = fingerprint(source.path);
				const changed = previous !== undefined && previous.sha256 !== current.sha256;
				results.push(
					problem(
						`${source.item17 ? "Item 17: " : ""}${source.path} ${changed ? "changed since approved" : "not approved"}`,
						fix,
					),
				);
			} catch (error) {
				results.push(
					problem(
						`Cannot fingerprint ${source.path}: ${errorMessage(error)}`,
						`restore a readable regular file or directory at ${shellArg(source.path)}`,
					),
				);
			}
		}
		if (!results.some(result => result.status === "PROBLEM"))
			results.push(ok("No pending extension trust approvals"));
	}
	const itemDirs = [...unique.values()].filter(source => source.item17);
	if (!itemDirs.length) {
		const host = findItem17Host(home, processEnv);
		if (host?.state === "installed")
			results.push(ok("Item 17 is installed, without its optional operator extension"));
		else if (host?.state === "incomplete")
			results.push(
				problem(
					"Item 17 is only partly installed",
					"trailcam item17 install (in a desktop session, where its setup page offers to undo the partial install)",
				),
			);
		else results.push(off("Item 17 is not installed"));
	} else results.push(...(await Promise.all(itemDirs.map(source => checkItem17(source.path)))).flat());
	if (item17Loaded !== undefined) {
		results.push(
			item17Loaded ? ok("Item 17 is loaded in this session") : off("Item 17 is not loaded in this session"),
		);
	}
	return results;
}
