import * as path from "node:path";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import type { LoadContext } from "../capability/types";
import { enterProductCli, type DiscoveryAdmission } from "../extensibility/executable-policy";
import { recordSkipped } from "./trust-banner";
import {
	approvalCoversPath,
	type Approval,
	canonicalPath,
	displayPath,
	fingerprint,
	isProjectPath,
	matchesApproval,
	readApprovals,
	trustDisabled,
} from "./trust-store";

const warned = new Set<string>();

function allows(file: string, cwd = process.cwd(), project = false, canonical?: string): boolean {
	const absolute = path.resolve(cwd, file);
	const target = canonical ?? canonicalPath(absolute);
	const projectSource = project || isProjectPath(absolute, target ?? absolute, cwd);
	let approvals: Approval[] = [];
	try {
		approvals = readApprovals(cwd);
		if (target && approvals.some(entry => matchesApproval(entry, target, projectSource))) return true;
	} catch {
		// A missing, unsafe or unreadable store never grants admission.
	}
	// The main thread loads what its workers load, and reports it.
	if (Bun.isMainThread && !warned.has(absolute)) {
		warned.add(absolute);
		const reason = approvals.some(approval => approvalCoversPath(approval, target ?? absolute)) ? "changed" : "new";
		let details: { sha256: string } | { error: string };
		try {
			details = target
				? { sha256: fingerprint(target).sha256 }
				: { error: `Cannot resolve ${displayPath(absolute)}` };
		} catch (error) {
			details = { error: errorMessage(error) };
		}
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
	"browser.webkitPath",
	"images.urls.command",
	"images.urls.options.command.command",
	"images.urls.options.ftp.commandBinary",
];
const commandSettings = ["live.apiKey", "auth.broker.url", "auth.broker.token"];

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

export const trustedDiscoveryIds = ["extension-modules", "hooks", "tools", "mcps"] as const;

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
		return admitted(source) ? item : undefined;
	};
}

export function enableTrailcam(): void {
	enterProductCli(trustDisabled ? undefined : { allows, discoveryAdmission });
}
