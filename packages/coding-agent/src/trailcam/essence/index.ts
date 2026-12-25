// SPDX-License-Identifier: MIT
// Adapted from Essence adapters/omp, relicensed MIT by its author.
// Copyright (c) 2026 Essence contributors.
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "../../extensibility/extensions/types";
import { createClaudeHookExtension } from "../hooks/runner";
import { canonicalPath, isProjectPath, launchHome } from "../trust-store";

type Fields = Record<string, unknown>;

function record(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function nonblank(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function localPath(cwd: string, home: string, file: string): string {
	return file.startsWith("~/") ? path.resolve(home, file.slice(2)) : path.resolve(cwd, file);
}

function readConfig(file: string, implicit: boolean): Fields | undefined {
	const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
	if (implicit) {
		const parent = fs.lstatSync(path.dirname(file));
		if (
			!parent.isDirectory() ||
			(process.platform !== "win32" && (parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0))
		) {
			return;
		}
	}
	const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | (implicit ? (O_NOFOLLOW ?? 0) : 0));
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return;
		if (
			implicit &&
			(stat.nlink !== 1 ||
				(process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)))
		) {
			return;
		}
		return record(JSON.parse(fs.readFileSync(fd, "utf8")));
	} finally {
		fs.closeSync(fd);
	}
}

/** The launcher supplies an environment stripped of project dotenv values. */
export function createEssenceExtension(
	cwd: string,
	env: NodeJS.ProcessEnv,
	home = launchHome,
): ExtensionFactory | undefined {
	if (env.TRAILCAM_NO_ESSENCE === "1") return;
	const trailcamHome = path.join(home, ".trailcam");
	let config: Fields | undefined;
	try {
		if (env.ESSENCE_HOOKS_FILE) {
			config = readConfig(localPath(cwd, home, env.ESSENCE_HOOKS_FILE), false);
		} else {
			const file = path.join(trailcamHome, "essence-hooks.json");
			const canonical = canonicalPath(file);
			if (canonical && !isProjectPath(file, canonical, cwd)) config = readConfig(file, true);
		}
	} catch {
		// Missing or unusable installations don't register any handlers.
		return;
	}
	if (!config || config.disableAllHooks === true) return;
	const defaults: Record<string, string> = {};
	const defaultDir = path.join(trailcamHome, "essence");
	const configuredDir = env.ESSENCE_DIR || nonblank(record(config.env).ESSENCE_DIR);
	const essenceDir = configuredDir ? localPath(cwd, home, configuredDir) : defaultDir;
	try {
		const implicit = !env.ESSENCE_DIR && essenceDir === defaultDir;
		const data = implicit ? fs.lstatSync(essenceDir) : fs.statSync(essenceDir);
		if (!data.isDirectory()) return;
		if (implicit && process.platform !== "win32" && (data.uid !== process.getuid?.() || (data.mode & 0o022) !== 0))
			return;
	} catch {
		return;
	}
	for (const [key, value] of Object.entries(record(config.env))) {
		if (key.startsWith("ESSENCE_") && typeof value === "string") defaults[key] = value;
	}
	const hookEnv = { ...defaults, ...env, HOME: home, ESSENCE_DIR: essenceDir };
	return createClaudeHookExtension(record(config.hooks), hookEnv);
}
