import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { executablePolicy } from "../../extensibility/executable-policy";
import { tokenizeShellSegments } from "../../tools/shell-tokenize";
import { launchHome } from "../trust-store";
import { hooksFilePath, type UserHook } from "./file";

/** The module a `file` hook names. A relative path starts at the folder of hooks.yml. */
export function hookModule(agentDir: string, file: string): string {
	return path.resolve(agentDir, expandTilde(file, launchHome));
}

function isScript(file: string): boolean {
	const named = /^[^*?]+\.(?:py|sh|bash|zsh|[cm]?[jt]s|rb|pl)$/.test(file);
	let fd: number | undefined;
	try {
		// Never opens a pipe or device: opening one can hang.
		if (!fs.statSync(file).isFile()) return false;
		if (named) return true;
		fd = fs.openSync(file, "r");
		const start = Buffer.alloc(2);
		return fs.readSync(fd, start) === 2 && start.toString() === "#!";
	} catch {
		// A script that is not where the command says, as after a `cd`, cannot be approved, so its hook does not run.
		return named;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** The script files a shell command names. */
function commandScripts(command: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
	return tokenizeShellSegments(command)
		.flat()
		.flatMap(word => {
			// A quoted command, as in bash -c "python3 x.py".
			const inner = /\s/.test(word) && word !== command ? commandScripts(word, cwd, env) : [];
			const expanded = word.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, braced, bare) => env[braced ?? bare] ?? "");
			const named = [expanded, expanded.slice(expanded.indexOf("=") + 1)]
				.filter(Boolean)
				.map(name => path.resolve(cwd, expandTilde(name, launchHome)));
			return [...inner, ...new Set(named.filter(isScript))];
		});
}

/**
 * Whether one of the user's own hooks may run: hooks.yml and the script files the hook names are approved, as they
 * are now, in the trust store. `env` is what the hook's command runs with.
 */
export function hookApproved(agentDir: string, hook: UserHook, cwd: string, env: NodeJS.ProcessEnv): boolean {
	const scripts = hook.file
		? [hookModule(agentDir, hook.file)]
		: commandScripts(hook.run ?? "", cwd, { ...env, CLAUDE_PROJECT_DIR: cwd });
	// Every file is asked about, so all that is missing is reported at once.
	return [hooksFilePath(agentDir), ...scripts]
		.map(file => executablePolicy?.allows(file, cwd) !== false)
		.every(Boolean);
}
