import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ESSENCE_PACKAGE } from "./essence/client";
import { TRAILCAM_HOME } from "./environment";
import { bunGlobalDir, isBunGlobalEntry, realpath } from "./update-notice";
import { TRAILCAM_PACKAGE } from "./version";

const PACKAGES = [TRAILCAM_PACKAGE, ESSENCE_PACKAGE];
const XDG = [
	["XDG_DATA_HOME", ".local/share"],
	["XDG_CONFIG_HOME", ".config"],
	["XDG_CACHE_HOME", ".cache"],
	["XDG_STATE_HOME", ".local/state"],
] as const;
const LEFT_ALONE = "Bun, ~/.omp, ~/.claude, your project folders and lines in your shell profile";

interface Removal {
	argv: string[];
	reinstall: string;
}

export interface UninstallOptions {
	yes: boolean;
	confirm: (question: string) => Promise<boolean>;
	/** The running Trailcam entry file (`Bun.main`). */
	entry?: string;
	/** The Bun running Trailcam. */
	bun?: string;
	npm?: string;
	env?: NodeJS.ProcessEnv;
	home?: string;
	uid?: number;
	now?: Date;
	write?: (text: string) => void;
}

function inside(parent: string, child: string): boolean {
	const relative = path.relative(parent, child);
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function quote(p: string): string {
	return `'${p.replaceAll("'", "'\\''")}'`;
}

function stamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** The folders Trailcam may have created for this user, whether or not they exist. */
function trailcamFolders(home: string, env: NodeJS.ProcessEnv): string[] {
	// Same rule as the launcher: an unset or empty PI_CONFIG_DIR means `.trailcam` (an empty one is OMP's home).
	const trailcamHome = path.resolve(home, env.PI_CONFIG_DIR || TRAILCAM_HOME);
	if (!inside(home, trailcamHome) || [".omp", ".claude"].some(d => !path.relative(path.join(home, d), trailcamHome)))
		throw new Error(`PI_CONFIG_DIR points at ${trailcamHome}; uninstall only moves a Trailcam home inside ${home}.`);
	const xdg = XDG.map(([key, fallback]) => path.join(env[key] || path.join(home, fallback), "trailcam"));
	return [...new Set([trailcamHome, path.join(home, ".trailcam-essence"), ...xdg])];
}

/** The command that removes the global packages, from the manager that installed the running copy. */
function packageRemoval(entry: string, bun: string, npm: string | undefined, env: NodeJS.ProcessEnv, home: string) {
	const bunGlobal = bunGlobalDir(env, home);
	if (isBunGlobalEntry(entry, bunGlobal)) {
		let dependencies: Record<string, string> = {};
		try {
			dependencies = JSON.parse(fs.readFileSync(path.join(bunGlobal, "package.json"), "utf8")).dependencies ?? {};
		} catch {}
		const packages = PACKAGES.filter(name => Object.hasOwn(dependencies, name));
		if (packages.length === 0) return;
		return { argv: [bun, "remove", "--global", ...packages], reinstall: `bun add --global ${TRAILCAM_PACKAGE}` };
	}
	// npm global installs live in `<prefix>/lib/node_modules`; a project's node_modules is not ours to change.
	const marker = path.join(path.sep, "node_modules", TRAILCAM_PACKAGE, path.sep);
	const real = realpath(entry);
	const at = real.lastIndexOf(marker);
	if (at < 0) return;
	const modules = path.join(real.slice(0, at), "node_modules");
	if (path.basename(path.dirname(modules)) !== "lib") return;
	if (!npm) throw new Error("npm not found in PATH; it is needed to remove the npm package.");
	const packages = PACKAGES.filter(name => fs.existsSync(path.join(modules, name)));
	return { argv: [npm, "uninstall", "--global", ...packages], reinstall: `npm install --global ${TRAILCAM_PACKAGE}` };
}

function display(argv: string[]): string {
	return [path.basename(argv[0]), ...argv.slice(1)].join(" ");
}

/** Show the plan, ask, move Trailcam's folders aside and remove the package. Returns the exit code. */
export async function runUninstall({
	yes,
	confirm,
	entry = Bun.main,
	bun = process.execPath,
	npm,
	env = process.env,
	home = os.homedir(),
	uid = process.getuid?.(),
	now = new Date(),
	write = text => process.stdout.write(text),
}: UninstallOptions): Promise<number> {
	if (uid === 0) throw new Error("Run trailcam uninstall as the user who installed Trailcam, not as root.");

	const realHome = realpath(home);
	const suffix = `.old-${stamp(now)}`;
	const folders: string[] = [];
	const outside: string[] = [];
	for (const folder of trailcamFolders(home, env)) {
		const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
		if (!stat) continue;
		if (stat.isSymbolicLink()) {
			const target = realpath(folder);
			if (!inside(realHome, target) && !inside(home, target)) outside.push(`${folder} -> ${target}`);
		}
		if (fs.lstatSync(folder + suffix, { throwIfNoEntry: false }))
			throw new Error(`${folder + suffix} already exists; try again in a minute.`);
		folders.push(folder);
	}
	if (outside.length > 0) {
		write(
			`Not uninstalling: these are symlinks to places outside ${home}. Move or remove them yourself, then run trailcam uninstall again:\n${outside.map(line => `  ${line}\n`).join("")}`,
		);
		return 1;
	}
	const removal: Removal | undefined = packageRemoval(entry, bun, npm, env, home);
	if (folders.length === 0 && !removal) {
		write("Nothing to uninstall: no Trailcam folders and no global Trailcam package found.\n");
		return 0;
	}

	let plan = "trailcam uninstall will:\n";
	if (folders.length > 0) {
		plan += `  move these folders aside (renamed to <folder>${suffix}, not deleted):\n`;
		plan += folders.map(folder => `    ${folder}\n`).join("");
	}
	plan += removal
		? `  then remove the package:\n    ${display(removal.argv)}\n`
		: `  leave the Trailcam program in place (not a global npm or Bun install: ${realpath(entry)})\n`;
	plan += `It leaves alone: ${LEFT_ALONE}.\n`;
	write(plan);
	if (!yes && !(await confirm("Uninstall Trailcam? [y/N] "))) {
		write("Nothing changed.\n");
		return 0;
	}

	const moved: string[] = [];
	let failure: string | undefined;
	try {
		for (const folder of folders) {
			fs.renameSync(folder, folder + suffix);
			moved.push(folder);
		}
	} catch (error) {
		failure = `Stopped: ${error instanceof Error ? error.message : String(error)}. The package was not removed.`;
	}
	let status = failure ? 1 : 0;
	if (!failure && removal) {
		const child = Bun.spawn(removal.argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
		status = await child.exited;
		if (status !== 0) failure = `Package removal failed (exit ${status}). Run it yourself: ${display(removal.argv)}`;
	}

	let summary = "";
	if (moved.length > 0) {
		summary += `Moved aside:\n${moved.map(folder => `  ${folder}${suffix}\n`).join("")}`;
		summary += `Delete them once you are sure:\n  rm -rf ${moved.map(folder => quote(folder + suffix)).join(" ")}\n`;
		summary += "To undo, move them back";
		summary += removal && !failure ? " and reinstall:\n" : ":\n";
		summary += moved.map(folder => `  mv ${quote(folder + suffix)} ${quote(folder)}\n`).join("");
		if (removal && !failure) summary += `  ${removal.reinstall}\n`;
	} else if (removal && !failure) {
		summary += `Trailcam is uninstalled. To undo: ${removal.reinstall}\n`;
	}
	if (failure) summary += `${failure}\n`;
	write(summary);
	return status;
}
