import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { findScopedSettings } from "../../config/settings";
import { cfgExtensions } from "../../extensibility/settings";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import {
	type Approval,
	approvalCoversPath,
	canonicalPath,
	fingerprint,
	launchHome,
	readApprovals,
} from "../trust-store";
import { type Target, targetPath, wildcard } from "./protected-files";

const module = /\.(?:[cm]?js|ts)$/i;
const moduleFolders = ["extensions", "tools", "commands"];
const servers = ["mcp.json", ".mcp.json"];
const openCode = ["opencode.json", "opencode.jsonc"];
/** The files of a project that can start a tool server or run a command. */
const projectFiles = [
	...[...servers, "settings.json", "config.yml"].map(file => path.join(CONFIG_DIR_NAME, file)),
	...servers.map(file => path.join(".claude", file)),
	path.join(".codex", "config.toml"),
	...openCode.map(file => path.join(".opencode", file)),
	...servers,
	...openCode,
];

function approvedSources(cwd: string): Approval[] {
	try {
		return readApprovals(cwd);
	} catch {
		// A missing or unreadable store approves nothing.
		return [];
	}
}

/** Whether Trailcam can ask about a file, or files in a folder, as an extension, tool or tool server. */
export function isSource(file: string, cwd: string, agentDir: string): boolean {
	const project = path.join(cwd, CONFIG_DIR_NAME);
	const is = (known: string) => approvalCacheKeyForPath(known) === file;
	if (servers.some(name => is(path.join(agentDir, name)))) return true;
	if (projectFiles.some(name => is(path.join(cwd, name)))) return true;
	const settings = findScopedSettings();
	const folders = [
		...[agentDir, project].flatMap(root => moduleFolders.map(folder => path.join(root, folder))),
		...(settings ? cfgExtensions.get(settings) : []).map(entry => path.resolve(cwd, expandTilde(entry, launchHome))),
	];
	if (folders.some(folder => pathIsWithinLexical(approvalCacheKeyForPath(folder), file)))
		return module.test(file) || !path.extname(file) || wildcard.test(file);
	return approvedSources(cwd).some(entry => approvalCoversPath(entry, file));
}

/** The hash of each such file that the targets of a call name, by the path of its approval. All must be sources. */
export function sourceContents(targets: readonly Target[]): Map<string, string> {
	const found = new Map<string, string>();
	for (const target of targets) {
		const at = targetPath(target);
		const start = wildcard.test(at) ? path.dirname(at.slice(0, at.search(wildcard) + 1)) : at;
		const isFolder = fs.statSync(start, { throwIfNoEntry: false })?.isDirectory();
		const files = isFolder ? new Bun.Glob("**/*.{ts,js,mjs,cjs}").scanSync({ cwd: start, absolute: true }) : [start];
		for (const file of files) {
			if (isFolder && file.includes(`${path.sep}node_modules${path.sep}`)) continue;
			const canonical = canonicalPath(file);
			if (!canonical) continue;
			try {
				found.set(canonical, fingerprint(canonical).sha256);
			} catch {
				// What cannot be read cannot be approved either.
			}
		}
	}
	return found;
}
