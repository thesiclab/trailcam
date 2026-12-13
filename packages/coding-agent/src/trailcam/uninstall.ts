import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ESSENCE_PACKAGE } from "./essence/client";
import { TRAILCAM_HOME } from "./environment";
import { bunGlobalDir, classifyInstall, findTrailcamInstalls, realpath } from "./installs";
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

/** The commands that remove every global Bun and npm copy found, and the copies no manager owns. */
function packageRemovals(entry: string, bun: string, npm: string | undefined, env: NodeJS.ProcessEnv, home: string) {
	const bunGlobal = bunGlobalDir(env, home);
	const copies = [classifyInstall(entry, undefined, env, home), ...findTrailcamInstalls(env, home)];
	// A Bun copy whose bin directory is not on PATH is still a copy.
	copies.push(classifyInstall(path.join(bunGlobal, "node_modules", TRAILCAM_PACKAGE), undefined, env, home));
	const removals: Removal[] = [];
	const unmanaged = new Set<string>();
	const done = new Set<string>();
	for (const copy of copies) {
		if (!copy.manager) {
			if (copy.bin) unmanaged.add(copy.bin);
			continue;
		}
		const key = `${copy.manager}:${copy.root}`;
		if (done.has(key)) continue;
		done.add(key);
		if (copy.manager === "bun") {
			let dependencies: Record<string, string> = {};
			try {
				dependencies = JSON.parse(fs.readFileSync(path.join(bunGlobal, "package.json"), "utf8")).dependencies ?? {};
			} catch {}
			const packages = PACKAGES.filter(name => Object.hasOwn(dependencies, name));
			if (packages.length > 0)
				removals.push({
					argv: [bun, "remove", "--global", ...packages],
					reinstall: `bun add --global ${TRAILCAM_PACKAGE}`,
				});
			continue;
		}
		const modules = path.join(copy.root!, "lib", "node_modules");
		const packages = PACKAGES.filter(name => fs.existsSync(path.join(modules, name)));
		if (packages.length === 0) continue;
		if (!npm) throw new Error("npm not found in PATH; it is needed to remove the npm package.");
		removals.push({
			argv: [npm, "uninstall", "--global", "--prefix", copy.root!, ...packages],
			reinstall: `npm install --global ${TRAILCAM_PACKAGE}`,
		});
	}
	return { removals, unmanaged: [...unmanaged] };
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
	const { removals, unmanaged } = packageRemovals(entry, bun, npm, env, home);
	if (folders.length === 0 && removals.length === 0) {
		write("Nothing to uninstall: no Trailcam folders and no global Trailcam package found.\n");
		return 0;
	}

	let plan = "trailcam uninstall will:\n";
	if (folders.length > 0) {
		plan += `  move these folders aside (renamed to <folder>${suffix}, not deleted):\n`;
		plan += folders.map(folder => `    ${folder}\n`).join("");
	}
	if (removals.length > 0) {
		plan += `  then remove ${removals.length === 1 ? "the package" : `all ${removals.length} copies`}:\n`;
		plan += removals.map(removal => `    ${display(removal.argv)}\n`).join("");
	}
	if (unmanaged.length > 0) {
		plan += "  leave in place (not a global npm or Bun install; remove by hand):\n";
		plan += unmanaged.map(bin => `    ${bin}\n`).join("");
	} else if (removals.length === 0) {
		plan += `  leave the Trailcam program in place (not a global npm or Bun install: ${realpath(entry)})\n`;
	}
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
	if (!failure) {
		const failed: string[] = [];
		for (const removal of removals) {
			const child = Bun.spawn(removal.argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
			const exit = await child.exited;
			if (exit !== 0) {
				status = exit;
				failed.push(`  ${display(removal.argv)}`);
			}
		}
		if (failed.length > 0) failure = `Package removal failed. Run it yourself:\n${failed.join("\n")}`;
	}
	const reinstall = !failure && removals.length > 0 ? removals[0].reinstall : undefined;

	let summary = "";
	if (moved.length > 0) {
		summary += `Moved aside:\n${moved.map(folder => `  ${folder}${suffix}\n`).join("")}`;
		summary += `Delete them once you are sure:\n  rm -rf ${moved.map(folder => quote(folder + suffix)).join(" ")}\n`;
		summary += "To undo, move them back";
		summary += reinstall ? " and reinstall:\n" : ":\n";
		summary += moved.map(folder => `  mv ${quote(folder + suffix)} ${quote(folder)}\n`).join("");
		if (reinstall) summary += `  ${reinstall}\n`;
	} else if (reinstall) {
		summary += `Trailcam is uninstalled. To undo: ${reinstall}\n`;
	}
	if (failure) summary += `${failure}\n`;
	write(summary);
	return status;
}
