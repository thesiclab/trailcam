import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TRAILCAM_PACKAGE } from "./version";

export type InstallManager = "bun" | "npm";

/** One Trailcam copy: a global Bun or npm install, or something else. */
export interface TrailcamInstall {
	/** The `trailcam` launcher on PATH; undefined for a running copy that is not on PATH. */
	bin: string | undefined;
	/** The launcher's resolved file. */
	target: string;
	manager: InstallManager | undefined;
	/** npm: the global prefix. Bun: the global dir (holds `package.json` and `node_modules`). */
	root: string | undefined;
}

export function realpath(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/** Bun's global install directory, which holds the global `package.json` and `node_modules`. */
export function bunGlobalDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
	return env.BUN_INSTALL_GLOBAL_DIR || path.join(env.BUN_INSTALL || path.join(home, ".bun"), "install", "global");
}

/** Which manager owns a resolved Trailcam file, from where it lives. */
export function classifyInstall(
	file: string,
	bin: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	home = os.homedir(),
): TrailcamInstall {
	const target = realpath(file);
	const bunGlobal = bunGlobalDir(env, home);
	const relative = path.relative(realpath(path.join(bunGlobal, "node_modules")), target);
	if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative))
		return { bin, target, manager: "bun", root: bunGlobal };
	// npm global installs live in `<prefix>/lib/node_modules`; a project's node_modules is not a global copy.
	const marker = path.join(path.sep, "lib", "node_modules", TRAILCAM_PACKAGE, path.sep);
	const at = target.lastIndexOf(marker);
	if (at >= 0) return { bin, target, manager: "npm", root: target.slice(0, at) || path.sep };
	return { bin, target, manager: undefined, root: undefined };
}

/** Every distinct `trailcam` on PATH, in PATH order: the first is the one a shell runs. */
export function findTrailcamInstalls(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): TrailcamInstall[] {
	const installs: TrailcamInstall[] = [];
	const seen = new Set<string>();
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const bin = path.join(dir, "trailcam");
		try {
			if (!fs.statSync(bin).isFile()) continue;
			fs.accessSync(bin, fs.constants.X_OK);
		} catch {
			continue;
		}
		const install = classifyInstall(bin, bin, env, home);
		if (seen.has(install.target)) continue;
		seen.add(install.target);
		installs.push(install);
	}
	return installs;
}

/** The command that removes one copy, or undefined when it is not a global Bun or npm install. */
export function removeCommand(install: TrailcamInstall): string | undefined {
	if (install.manager === "bun") return `bun remove -g ${TRAILCAM_PACKAGE}`;
	if (install.manager === "npm") return `npm rm -g --prefix ${shellArg(install.root!)} ${TRAILCAM_PACKAGE}`;
}

function shellArg(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function describeInstall(install: TrailcamInstall): string {
	const where = install.bin ?? install.target;
	if (install.manager === "bun") return `${where} (Bun)`;
	if (install.manager === "npm") return `${where} (npm)`;
	return `${where} (not a global Bun or npm install)`;
}

/** What to tell the user when more than one `trailcam` is on PATH; undefined when there is one or none. */
export function duplicateInstallReport(installs: readonly TrailcamInstall[]): string | undefined {
	if (installs.length < 2) return;
	const [first, ...others] = installs;
	const lines = [
		`Trailcam is installed ${installs.length} times. Your shell runs the first on PATH: ${describeInstall(first)}.`,
		"Remove the other copies so updates reach the one you run:",
	];
	for (const other of others) {
		const command = removeCommand(other);
		lines.push(`  ${describeInstall(other)}: ${command ?? `remove ${other.bin} by hand`}`);
	}
	return lines.join("\n");
}
