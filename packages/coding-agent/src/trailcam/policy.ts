import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import type { LoadContext } from "../capability/types";
import { enterProductCli, type DiscoveryAdmission } from "../extensibility/executable-policy";
import { recordSkipped } from "./trust-banner";
import { checkItem17Scope, checkSkippedItem17 } from "./item17-operator";
import { type Approval, displayPath, fingerprint, readApprovals, reviewFile, trustDisabled } from "./trust-store";

const warned = new Set<string>();

function allows(file: string, cwd = process.cwd(), project = false, canonical?: string): boolean {
	let approvals: Approval[] = [];
	try {
		approvals = readApprovals(cwd);
	} catch {
		// A missing, unsafe or unreadable store never grants admission.
	}
	const source = reviewFile(approvals, file, cwd, project, canonical);
	if (source.state === "approved") return true;
	// The main thread loads what its workers load, and reports it.
	if (Bun.isMainThread) {
		const { path: absolute, canonical: target, project: projectSource, state: reason } = source;
		let details: { sha256: string } | { error: string };
		try {
			details = target
				? { sha256: fingerprint(target).sha256 }
				: { error: `Cannot resolve ${displayPath(absolute)}` };
		} catch (error) {
			details = { error: errorMessage(error) };
		}
		// Once for each content.
		const key = JSON.stringify([absolute, details]);
		if (warned.has(key)) return false;
		warned.add(key);
		const shown = recordSkipped({ path: absolute, canonical: target, project: projectSource, reason, ...details });
		if (!shown) {
			process.stderr.write(
				`Warning: Trailcam blocked untrusted code or executable config at ${displayPath(absolute)}; review it and use trailcam trust${projectSource ? " --project" : ""} <path>.\n`,
			);
		}
	}
	return false;
}

// Settings files can contain ordinary preferences alongside executable values.
// Remove just the latter before merging so they cannot shadow approved values.
const executableSettings = [
	"shellPath",
	"shellCommandPrefix",
	"python.interpreter",
	"binja.installDir",
	"binja.python",
	"ghidra.installDir",
	"ghidra.python",
	"ida.installDir",
	"ida.python",
	"ovnfs.path",
	"browser.webkit",
	"browser.webkitPath",
	"images.urls.command",
	"images.urls.options.command.command",
	"images.urls.options.ftp.commandBinary",
];
const commandSettings = ["auth.broker.url", "auth.broker.token"];

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripSetting(data: Record<string, unknown>, id: string, commandOnly: boolean): Record<string, unknown> {
	let result = data;
	if (Object.hasOwn(data, id)) {
		const value = data[id];
		if (!commandOnly || (typeof value === "string" && value.trimStart().startsWith("!"))) {
			result = { ...data };
			delete result[id];
		}
	}
	const dot = id.indexOf(".");
	if (dot !== -1) {
		const group = id.slice(0, dot);
		const child = data[group];
		if (Object.hasOwn(data, group) && record(child)) {
			const filtered = stripSetting(child, id.slice(dot + 1), commandOnly);
			if (filtered !== child) {
				if (result === data) result = { ...data };
				if (Object.keys(filtered).length === 0) delete result[group];
				else result[group] = filtered;
			}
		}
	}
	return result;
}

export const trustedDiscoveryIds = ["extension-modules", "tools", "mcps"] as const;

export function requiresSourceApproval(id: string, file: string): boolean {
	return id !== "tools" || /\.(?:ts|js|mjs|cjs)$/i.test(file);
}

function discoveryAdmission(id: string, ctx: LoadContext): DiscoveryAdmission | undefined {
	if (id !== "settings" && !trustedDiscoveryIds.some(capability => capability === id)) return undefined;
	const checked = new Map<string, boolean>();
	const admitted = (source: { level: string; path: string }): boolean => {
		const key = `${source.level}:${source.path}`;
		const previous = checked.get(key);
		if (previous !== undefined) return previous;
		const current = allows(source.path, ctx.cwd, source.level === "project");
		checked.set(key, current);
		return current;
	};
	return item => {
		const source = item._source;
		if (id === "settings") {
			if (source.level !== "project" || !("data" in item) || !record(item.data)) return item;
			const original = item.data;
			let filtered = original;
			for (const setting of executableSettings) filtered = stripSetting(filtered, setting, false);
			for (const setting of commandSettings) filtered = stripSetting(filtered, setting, true);
			return filtered === original || admitted(source) ? item : { ...item, data: filtered };
		}
		// Catalog-only custom tools are not executable modules.
		if (!requiresSourceApproval(id, source.path)) return item;
		if (!admitted(source)) {
			if (id === "extension-modules") checkSkippedItem17(source.path, ctx.cwd, source.level === "project");
			return;
		}
		// A project-selected operator needs a project-scoped directory approval, not just its entry.
		if (id === "extension-modules" && source.level === "project") checkItem17Scope(source.path, ctx.cwd, true);
		return item;
	};
}

export function enableTrailcam(): void {
	enterProductCli(trustDisabled ? undefined : { allows, discoveryAdmission });
}
