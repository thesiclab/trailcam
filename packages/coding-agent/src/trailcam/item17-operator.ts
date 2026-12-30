import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import { shellArg } from "./doctor-result";
import { stockItem17 } from "./item17-stock";
import {
	type Approval,
	approvalCoversPath,
	canonicalPath,
	displayPath,
	fingerprint,
	isProjectPath,
	matchesApproval,
	readApprovals,
} from "./trust-store";

/** Only the Item 17 package's own entry, never the name of its containing folder. */
export function item17Package(file: string) {
	const real = canonicalPath(file);
	for (const entry of new Set([file, real])) {
		if (!entry || path.basename(entry) !== "index.ts") continue;
		const dir = canonicalPath(path.dirname(entry));
		if (!dir) continue;
		try {
			const manifest = path.join(dir, "package.json");
			// Recognize even a linked manifest so it cannot fall through to a file-only import.
			// A directory fingerprint below rejects links before either implementation can run.
			if (!fs.statSync(manifest).isFile()) continue;
			const bytes = fs.readFileSync(manifest);
			const pkg = JSON.parse(bytes.toString());
			if (pkg?.name === "trailcam-item17") {
				const extensions = (pkg.omp ?? pkg.pi)?.extensions;
				return {
					dir,
					real,
					bytes,
					mode: pkg.trailcamItem17 as unknown,
					declaresIndex:
						Array.isArray(extensions) &&
						extensions.some(
							(name: unknown) =>
								typeof name === "string" && path.resolve(dir, name) === path.join(dir, "index.ts"),
						),
				};
			}
		} catch {
			// Not an operator package.
		}
	}
}

type Approvals = (cwd: string) => readonly Approval[];
/** Check the provenance before discovery or the exact allowlist discards it. */
export function checkItem17Scope(
	file: string,
	cwd: string,
	project = false,
	approvals: Approvals = readApprovals,
): void {
	const pkg = item17Package(file);
	if (!pkg || (!project && !isProjectPath(path.resolve(file), pkg.real ?? pkg.dir, cwd))) return;
	if (!approvals(cwd).some(entry => entry.directory && matchesApproval(entry, pkg.dir, true))) {
		throw new Error(
			`Item 17 requires project-scoped directory approval for ${displayPath(pkg.dir)}. Review it before using trailcam trust --project.`,
		);
	}
}

/** Ordinary unknown project extensions are skipped. A stale approval for a selected operator,
 * however, cannot be silently turned into an unguarded launch by ambient discovery. */
export function checkSkippedItem17(
	file: string,
	cwd: string,
	project: boolean,
	approvals: Approvals = readApprovals,
): void {
	const pkg = item17Package(file);
	if (!pkg) return;
	project ||= isProjectPath(file, pkg.real ?? pkg.dir, cwd);
	if (
		approvals(cwd).some(entry => entry.directory && (!project || entry.project) && approvalCoversPath(entry, pkg.dir))
	) {
		throw new Error(
			`The Item 17 directory changed since approval: ${displayPath(pkg.dir)}. Review the directory before restarting.`,
		);
	}
}

const digest = (bytes: Buffer | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const nonImplementation = new Set([
	"package.json",
	"site.json",
	"site.example.json",
	"README.md",
	"mcp.json",
	".mcp.json",
]);

/** Substitute a static factory at the ordinary entry's position, including for inherited worker paths.
 * No automatic trust writes. A file-only approval cannot authorize sibling settings or a custom module graph.
 * A selected operator that lost its directory approval must not start an unguarded session. */
export async function item17Factory(
	file: string,
	cwd: string,
	approvals: Approvals = readApprovals,
	expectedApproval?: string,
): Promise<{ factory?: ExtensionFactory; approval: string } | undefined> {
	const pkg = item17Package(file);
	if (!pkg) return;
	const { dir, real, bytes, mode } = pkg;
	const project = isProjectPath(file, real ?? dir, cwd);
	const siteFile = path.join(dir, "site.json");
	const denied = `Item 17 cannot start without its reviewed operator directory. Review ${displayPath(dir)}, run trailcam trust${project ? " --project" : ""} ${shellArg(dir)}, then restart.`;
	if (real !== path.join(dir, "index.ts")) throw new Error(denied);
	for (const approval of approvals(cwd)) {
		if (expectedApproval !== undefined && approval.sha256 !== expectedApproval) continue;
		if (!approval.directory || (project && !approval.project) || !approvalCoversPath(approval, dir)) continue;
		const files = new Map<string, string>();
		try {
			const current = fingerprint(approval.path, (name, sha256) => {
				if (name.startsWith(dir + path.sep)) files.set(path.relative(dir, name).split(path.sep).join("/"), sha256);
			});
			if (!current.directory || current.sha256 !== approval.sha256 || files.get("package.json") !== digest(bytes))
				continue;
		} catch {
			// A stale ancestor (e.g. a link elsewhere in it) does not invalidate a narrower approval.
			continue;
		}
		// The approved old implementation runs normally if it was customized. Other entries in a
		// multi-entry manifest, MCP settings, commands, etc. retain their ordinary loaders and trust checks.
		if (mode === "custom") return { approval: approval.sha256 };
		if (mode === undefined) {
			const code = [...files.keys()]
				.filter(name => !nonImplementation.has(name) && !/^commands\/[^/]+\.md$/.test(name))
				.sort();
			if (!stockItem17.has(digest(code.map(name => `${name}:${files.get(name)}\n`).join(""))))
				return { approval: approval.sha256 };
		} else if (mode !== "bundled") throw new Error("Unknown trailcamItem17 mode; choose bundled or custom.");
		if (!files.has("site.json")) throw new Error(`Item 17 needs site.json in ${displayPath(dir)}.`);
		const site = fs.readFileSync(siteFile);
		if (digest(site) !== files.get("site.json")) throw new Error(denied);
		const siteText = site.toString();
		const { default: item17 } = await import("../../../../extensions/item17/index");
		return { approval: approval.sha256, factory: api => item17(api, { siteFile, siteText }) };
	}
	throw new Error(denied);
}
