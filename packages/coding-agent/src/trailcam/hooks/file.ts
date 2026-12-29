import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { type Document, isMap, isNode, isScalar, LineCounter, parseDocument } from "yaml";
import { reconcileYamlConfig } from "../../config/yaml-reconcile";
import { writeFileAtomically } from "../../utils/atomic-file";
import { approveSettingsEdit } from "./approval";

export const hookWhens = [
	"session-start",
	"message",
	"before-tool",
	"after-tool",
	"reply",
	"before-compact",
	"session-end",
] as const;
export type HookWhen = (typeof hookWhens)[number];

export interface UserHook {
	name: string;
	/** Required with `run`. */
	when?: HookWhen;
	/** A regular expression on the event's value: the tool name, or the reason a session started. */
	match?: string;
	/** A shell command. A hook has this or `file`. */
	run?: string;
	/** A .ts or .js extension module. */
	file?: string;
	/** Seconds. */
	timeout?: number;
	"if-it-fails"?: "continue" | "block";
	/** Added to the JSON a command reads. */
	settings?: Record<string, unknown>;
	/** On when omitted. */
	switch?: "on" | "off" | boolean;
}

export interface UserHooksFile {
	version: 1;
	/** Switches and settings of the hooks that ship with Trailcam, by hook name. */
	trailcam: Record<string, unknown>;
	hooks: UserHook[];
}

/** A hooks.yml that cannot be used, and the line to fix. */
export class HooksFileError extends Error {
	constructor(
		readonly file: string,
		readonly line: number,
		readonly problem: string,
	) {
		super(`${file}:${line}: ${problem}`);
		this.name = "HooksFileError";
	}
}

export function hooksFilePath(agentDir: string): string {
	return path.join(agentDir, "hooks.yml");
}

/** The switch a value holds. YAML 1.2 reads `on` and `off` as text. */
export function readSwitch(value: unknown): boolean | undefined {
	if (value === "on" || value === true) return true;
	if (value === "off" || value === false) return false;
	return undefined;
}

function isRegExp(source: string): boolean {
	try {
		new RegExp(source);
		return true;
	} catch {
		return false;
	}
}

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** What each key of an own hook must hold. */
const hookKeys: Record<keyof UserHook, { valid: (value: unknown) => boolean; expected: string }> = {
	name: { valid: isText, expected: "a name" },
	when: { valid: value => hookWhens.some(when => when === value), expected: `one of ${hookWhens.join(", ")}` },
	match: { valid: value => isText(value) && isRegExp(value), expected: "a regular expression" },
	run: { valid: isText, expected: "a shell command" },
	file: {
		valid: value => isText(value) && /\.[cm]?[jt]s$/.test(value),
		expected: "a .ts or .js file",
	},
	timeout: { valid: value => typeof value === "number" && value > 0, expected: "a number of seconds above 0" },
	"if-it-fails": { valid: value => value === "continue" || value === "block", expected: "continue or block" },
	settings: { valid: isRecord, expected: "a list of names and values" },
	switch: { valid: value => readSwitch(value) !== undefined, expected: "on or off" },
};

export function parseUserHooks(file: string, source: string): UserHooksFile {
	const lines = new LineCounter();
	const doc = parseDocument(source, { lineCounter: lines });
	const [syntax] = doc.errors;
	if (syntax) {
		throw new HooksFileError(file, lines.linePos(syntax.pos[0]).line, syntax.message.split(/ at line \d+/)[0]);
	}
	const fail = (at: readonly (string | number)[], problem: string): never => {
		throw new HooksFileError(file, lines.linePos(offsetOf(doc, at)).line, problem);
	};
	const data: unknown = doc.toJS() ?? {};
	if (!isRecord(data)) return fail([], "expected version, trailcam and hooks");
	for (const key of Object.keys(data)) {
		if (key !== "version" && key !== "trailcam" && key !== "hooks") fail([key], `unknown key "${key}"`);
	}
	if (data.version !== undefined && data.version !== 1) fail(["version"], "this Trailcam reads version 1");
	const trailcam = data.trailcam ?? {};
	if (!isRecord(trailcam)) return fail(["trailcam"], "trailcam must hold hook names with on, off or settings");
	for (const [name, value] of Object.entries(trailcam)) {
		if (isRecord(value)) {
			if (value.switch !== undefined && readSwitch(value.switch) === undefined)
				fail(["trailcam", name, "switch"], `${name}: switch must be on or off`);
		} else if (readSwitch(value) === undefined) {
			fail(["trailcam", name], `${name} must be on, off or settings`);
		}
	}
	const hooks = data.hooks ?? [];
	if (!Array.isArray(hooks)) return fail(["hooks"], "hooks must be a list");
	const names = new Set<string>();
	for (const [index, hook] of hooks.entries()) {
		if (!isRecord(hook)) return fail(["hooks", index], "a hook needs a name, and run or file");
		const label = isText(hook.name) ? hook.name : `hook ${index + 1}`;
		for (const [key, value] of Object.entries(hook)) {
			if (!Object.hasOwn(hookKeys, key)) fail(["hooks", index, key], `${label}: unknown key "${key}"`);
			const rule = hookKeys[key as keyof UserHook];
			if (!rule.valid(value)) fail(["hooks", index, key], `${label}: ${key} must be ${rule.expected}`);
		}
		if (!isText(hook.name)) return fail(["hooks", index], `${label} needs a name`);
		if (names.has(hook.name)) fail(["hooks", index, "name"], `two hooks are named ${hook.name}`);
		names.add(hook.name);
		if ((hook.run === undefined) === (hook.file === undefined)) fail(["hooks", index], `${label} needs run or file`);
		if (hook.run !== undefined && hook.when === undefined) fail(["hooks", index], `${label} needs when`);
	}
	return { version: 1, trailcam, hooks };
}

/** Where the key or list item at `at` starts in the source. */
function offsetOf(doc: Document.Parsed, at: readonly (string | number)[]): number {
	const parent = at.length ? doc.getIn(at.slice(0, -1), true) : undefined;
	const last = at.at(-1);
	const key = isMap(parent) && parent.items.find(pair => isScalar(pair.key) && pair.key.value === last)?.key;
	const node = key || doc.getIn(at, true);
	return (isNode(node) && node.range?.[0]) || 0;
}

async function readSource(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/** The user's hooks file. A missing file is empty; a broken one throws {@link HooksFileError}. */
export async function readUserHooks(agentDir: string): Promise<UserHooksFile> {
	const file = hooksFilePath(agentDir);
	return parseUserHooks(file, await readSource(file));
}

/**
 * Change the user's hooks file under a lock, keeping its comments. A broken file, or an edit that breaks it, throws.
 * What `edit` changes under `trailcam` counts as approved, unless the user did not confirm it: then the popup asks.
 */
export async function editUserHooks(
	agentDir: string,
	edit: (file: UserHooksFile) => void,
	confirmed = true,
): Promise<void> {
	const file = hooksFilePath(agentDir);
	await fs.mkdir(agentDir, { recursive: true });
	await withFileLock(file, async () => {
		const source = await readSource(file);
		const next = parseUserHooks(file, source);
		const before = structuredClone(next);
		edit(next);
		if (Bun.deepEquals(before, next)) return confirmed ? approveSettingsEdit(agentDir, before, edit) : undefined;
		const target: Record<string, unknown> = { version: 1 };
		if (Object.keys(next.trailcam).length || Object.keys(before.trailcam).length) target.trailcam = next.trailcam;
		if (next.hooks.length || before.hooks.length) target.hooks = next.hooks;
		const text = reconcileYamlConfig(file, source.trim() ? source : "version: 1\n", target, "name");
		parseUserHooks(file, text);
		// A linked file stays a link.
		const destination = await fs.realpath(file).catch(error => {
			if (isEnoent(error)) return file;
			throw error;
		});
		await writeFileAtomically(destination, text);
		if (confirmed) await approveSettingsEdit(agentDir, before, edit);
	});
}
