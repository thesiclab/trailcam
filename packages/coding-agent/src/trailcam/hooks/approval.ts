import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, logger } from "@thesiclab/trailcam-utils";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { errorMessage } from "@thesiclab/trailcam-utils/type-guards";
import { executablePolicy } from "../../extensibility/executable-policy";
import type { ExtensionAPI, ToolCallEvent } from "../../extensibility/extensions/types";
import type { ThreadId } from "../../thread/identity";
import type { ThreadService } from "../../thread/services";
import { isShellEnvironmentAssignment, tokenizeShellSegments } from "../../tools/shell-tokenize";
import {
	type Approval,
	approvalStore,
	approve,
	canonicalPath,
	displayPath,
	fingerprint,
	launchHome,
	readApprovals,
	type ReviewedFile,
	reviewFile,
} from "../trust-store";
import { askApproval, mainScreen } from "./ask";
import { type Content, line, whyLines } from "./change-reason";
import { hooksFilePath, readSwitch, type UserHook, type UserHooksFile } from "./file";
import { runCommands } from "./shell";
import { shippedHooks } from "./shipped";
import { currentHooks } from "./state";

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

/** Whether a word is the command text of a shell, as in bash -lc "python3 x.py". In doubt it is not. */
function isShellText(words: readonly string[], at: number): boolean {
	// Only these letters, and not find's -exec: after bash -norc or -exec the word is a file.
	if (!/^-(?!exec$)[efilux]*c$/.test(words[at - 1] ?? "")) return false;
	for (let shell = at - 2; shell >= 0; shell--) {
		const word = words[shell]!;
		if (/^(?:\/.*\/)?(?:sh|bash|zsh|dash|ksh)$/.test(word)) return true;
		if (/^-[efilux]+$/.test(word)) continue;
		// An option with its name, as in -euo pipefail.
		if (!/^[a-z]+$/.test(word) || !/^[-+][efilux]*o$/.test(words[shell - 1] ?? "")) return false;
		shell--;
	}
	return false;
}

/** What changes folder, also inside quoted text. `chdir` is dash's other name for `cd`. */
const folderChange = /(?<![\w./-])(?:cd|chdir|pushd|popd|-execdir|-okdir)(?![\w./-])|\benv\b[^]*\s(?:-\w*C|--ch)/;
/** `cd` to the folder hooks start in, and only output redirections up to the next command. */
const cdHome =
	/(?<![\w./-])cd[ \t]+("?)\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})\1(?=(?:[ \t]*\d*>(?:&\d|[ \t]*[\w./-]+(?![\w./>-])))*[ \t]*(?:[\n;&|)]|$))/;

/** Whether a command leaves the folder it starts in. One `cd "$CLAUDE_PROJECT_DIR"` does not, unless it is reassigned. */
function leavesFolder(command: string, cwd: string): boolean {
	// Without quotes the shell splits and expands the folder's name.
	const rest = command.replace(cdHome, (all, quote) => (quote || !/[\s*?[\\]/.test(cwd) ? "" : all));
	const text = tokenizeShellSegments(rest).flat().join(" ");
	return folderChange.test(text) || (rest !== command && /(?<!\$\{?)CLAUDE_PROJECT_DIR/.test(text));
}

const interpreter = /^(?:(?:ba|z|da|k)?sh|python[\d.]*|node|bun|ruby|perl)$/;
/** An interpreter's option that takes code or a module, not a script. For a shell, -e is something else. */
const takesCode =
	/^(?:\w*sh|python[\d.]*) -[efilux]*c$|^python[\d.]* -[BEIOPSbdisuv]*m$|^(?:node|bun|ruby|perl) -[lnpw]*e$/;
const bunCommand = /^(?:run|test|x|i|install|ci|add|build|pm)$/;

/** Words that can stand before a command, and programs that run the command in their arguments. */
const shellWord = /^(?:if|then|elif|else|while|until|do|!|\{)$/;
const runner = /(?:^|[/ ])(?:env|exec|command|time|nohup|setsid|timeout|xargs|nice|ionice|stdbuf|sudo|bun run|bun x)$/;
/** An output redirection to a plain name. Others stay in the way, so that the hook stays off. */
const output = /^\d*>+ ?[\w./-]+$/;

/** A command that only prints, its words joined by \0. Nothing runs that text, unless `reuse` finds what can. */
const prints = /^(?:(?:\w+=[^\0]*|if|then|elif|else|do|!|\{|\d|\d*>+[\w./-]+)\0)*(?:echo|printf(?!\0-v))\0(?![^]*\$\()/;
const reuse =
	/(?<!\|)\|(?!\|)|`|[$<]\([^)]*(?:\(|echo|printf)|>(?!&\d|>|\s*\/dev\/(?:null|std|tty))|\$\{?_\b|(?:function|alias)\s+(?:echo|printf)|(?:echo|printf)\s*\(/;

/** Whether a word is what runs: a path in the place of the command, or the first word after an interpreter. */
function isRun(words: readonly string[], at: number): boolean {
	const word = words[at]!;
	const isOutput = (i: number) =>
		[words[i]!, `${words[i - 1]} ${words[i]}`, `${words[i]} ${words[i + 1] ?? ""}`].some(text => output.test(text));
	if (/^[-+]/.test(word) || isShellEnvironmentAssignment(word) || isOutput(at)) return false;
	const before = words.slice(0, at).filter((_, i) => !isOutput(i));
	if (/^(?:\.|source)$/.test(before.at(-1) ?? "")) return true;
	if (word.includes("/")) {
		// Whether the command is still to come. After a runner, options, their values and a time can stand before it.
		const start = before.findLastIndex((name, i) => runner.test(`${before[i - 1] ?? ""} ${name}`));
		const isNext = before.slice(start + 1).every((name, i, rest) => {
			if (name.includes("=") || shellWord.test(name)) return true;
			const isValue = rest[i - 1]?.startsWith("-") || (/[$`]/.test(name) && !/^\$\{?\w+\}?\//.test(name));
			return start >= 0 && (isValue || /^(?:[-+]|\d[\d.]*[smhd]?$)/.test(name));
		});
		if (isNext || before.includes("eval")) return true;
		const option = before.at(-1)!;
		if (/^-(?:exec|ok)(?:dir)?$/.test(option) || (/^-[efilux]*c$/.test(option) && !/\s/.test(word))) return true;
	}
	const last = before.findLastIndex(name => !/^[-+]/.test(name));
	const program = path.posix.basename(before[last] ?? "");
	if (program === "bun" && last === before.length - 1 && bunCommand.test(word)) return false;
	return interpreter.test(program) && !before.slice(last + 1).some(option => takesCode.test(`${program} ${option}`));
}

/**
 * The script files a shell command names, by full path. When the command changes folder, nothing here says which file a
 * relative path means: it is given back as it is, and cannot be approved.
 */
function commandScripts(source: string, cwd: string, env: NodeJS.ProcessEnv, moved = false, piped = false): string[] {
	// A line that ends in a backslash goes on in the next one.
	const command = source.replace(/(?<!\\)((?:\\\\)*)\\\n/g, "$1");
	const strict = piped || reuse.test(command);
	const moves = moved || leavesFolder(command, cwd);
	// What `$(…)` or backticks run is a command of its own, also between quotes.
	const substituted = (moves && command.match(/\$\((?:(?!\$\()[^)])+|`[^`]+`/g)) || [];
	const commands = [command, ...substituted.map(text => text.replaceAll("`", "\n"))];
	// A comment ends with its line, whatever stands last. Any `#` can start one here.
	if (moves && /#.*\\\n/.test(source)) commands.push(source.replaceAll("\\\n", "\n"));
	return commands.flatMap(tokenizeShellSegments).flatMap(words =>
		words.flatMap((word, at) => {
			// A quoted command, as in bash -c "python3 x.py", or a message. Its script can only be missing if it runs.
			const quoted = /\s/.test(word);
			const inner = quoted && word !== command ? commandScripts(word, cwd, env, moves, strict) : [];
			const text = quoted && isShellText(words, at);
			const runs = !text && isRun(words, at);
			const canMiss = !text && (!quoted || moves || runs || /^-\w*c$/.test(words[at - 1] ?? ""));
			const expanded = word.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, braced, bare) => {
				const name = braced ?? bare;
				// These follow the folder change.
				return moves && (name === "PWD" || name === "OLDPWD") ? "." : (env[name] ?? "");
			});
			const named = [expanded, expanded.slice(expanded.indexOf("=") + 1)]
				.filter(Boolean)
				.map(name => expandTilde(name, launchHome))
				.filter(name => {
					// It may not exist here, or not look like a script.
					if (moves && runs && !path.isAbsolute(name)) return true;
					const file = path.resolve(cwd, name);
					return isScript(file) && (canMiss || fs.existsSync(file));
				})
				.map(name => (moves && !path.isAbsolute(name) ? name : path.resolve(cwd, name)));
			const found = [...inner, ...new Set(named)];
			if (strict || !prints.test(words.join("\0"))) return found;
			return found.filter(file => path.isAbsolute(file) && fs.existsSync(file));
		}),
	);
}

export const hookIsOn = (hook: UserHook) => readSwitch(hook.switch) !== false;
const sha256 = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

/** Approvals of the parts of a hooks.yml sit beside those of files, under its path, `#` and the part. */
const partPath = (agentDir: string, part: string) =>
	`${hooksFilePath(canonicalPath(agentDir) ?? path.resolve(agentDir))}#${part}`;
/** Whether an approval is for a part of this hooks.yml. */
export const isHooksPart = (entry: Approval, file: string) =>
	path.basename(file) === "hooks.yml" && entry.path.startsWith(partPath(path.dirname(file), ""));
/** Never the name of a hook: those are encoded. */
const settingsPart = "trailcam:";
/** Before the encoded path of a script whose later versions are approved too. */
const alwaysPart = `${settingsPart}always:`;

/** The user's lasting yes to a script, for the hooks of this hooks.yml only. Its content does not count. */
const alwaysApproval = (agentDir: string, script: string): Approval => ({
	path: partPath(agentDir, alwaysPart + encodeURIComponent(script)),
	sha256: sha256(script),
});

/** The script and the hooks.yml of a lasting yes. Undefined for any other approval. */
export function alwaysAllowed({ path: at }: Approval): { script: string; file: string } | undefined {
	const mark = `${path.sep}hooks.yml#${alwaysPart}`;
	const start = at.lastIndexOf(mark);
	if (start === -1) return undefined;
	return {
		script: decodeURIComponent(at.slice(start + mark.length)),
		file: hooksFilePath(at.slice(0, start)),
	};
}

function savedApprovals(cwd: string): Approval[] {
	try {
		return readApprovals(cwd);
	} catch {
		// A missing, unsafe or unreadable store approves nothing.
		return [];
	}
}

/** The approval of a hook's own entry in hooks.yml. Its switch does not count. */
function hookEntry(agentDir: string, { switch: _, ...content }: UserHook): Approval {
	return {
		path: partPath(agentDir, encodeURIComponent(content.name)),
		sha256: sha256(Object.entries(content).sort(([a], [b]) => (a < b ? -1 : 1))),
	};
}

/** The script or module files a hook names. One that is not a full path cannot be approved. */
function hookScripts(agentDir: string, hook: UserHook, cwd: string, env: NodeJS.ProcessEnv): string[] {
	if (hook.file) return [hookModule(agentDir, hook.file)];
	return [...new Set(commandScripts(hook.run ?? "", cwd, { ...env, CLAUDE_PROJECT_DIR: cwd }))];
}

const isAlways = (approvals: readonly Approval[], agentDir: string, script: string) => {
	const { path: at } = alwaysApproval(agentDir, script);
	return approvals.some(entry => entry.path === at);
};

/**
 * The hash of each content of a hooks.yml that can wait for approval, by the path of its approval, in the files that
 * `touches` picks. It is undefined for a script that is missing. Undefined as a whole while hooks.yml is broken.
 */
export function hookContents(
	agentDir: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	touches: (file: string) => boolean,
): Map<string, string | undefined> | undefined {
	const { source } = currentHooks(agentDir);
	if (!source) return undefined;
	const own = touches(hooksFilePath(agentDir))
		? [settingsApproval(agentDir, source.trailcam), ...source.hooks.map(hook => hookEntry(agentDir, hook))]
		: [];
	const found = new Map<string, string | undefined>(own.map(entry => [entry.path, entry.sha256]));
	for (const file of new Set(source.hooks.flatMap(hook => hookScripts(agentDir, hook, cwd, env)))) {
		if (!path.isAbsolute(file) || !touches(file)) continue;
		const script = canonicalPath(file) ?? file;
		try {
			found.set(script, fingerprint(script).sha256);
		} catch {
			found.set(script, undefined);
		}
	}
	return found;
}

/** One of the user's hooks: what it is approved by, and what is not approved yet. */
function reviewHook(
	approvals: readonly Approval[],
	agentDir: string,
	hook: UserHook,
	cwd: string,
	env: NodeJS.ProcessEnv,
): { entry: Approval; known?: Approval; files: ReviewedFile[]; approved: boolean } {
	const entry = hookEntry(agentDir, hook);
	const known = approvals.find(({ path }) => path === entry.path);
	const files = hookScripts(agentDir, hook, cwd, env).map((file): ReviewedFile => {
		if (!path.isAbsolute(file)) return { path: file, canonical: undefined, project: false, state: "new" };
		const canonical = canonicalPath(file);
		// A module loads only in an approved version.
		return canonical && !hook.file && isAlways(approvals, agentDir, canonical)
			? { path: file, canonical, project: false, state: "approved" }
			: reviewFile(approvals, file, cwd, false, canonical);
	});
	return {
		entry,
		known,
		files,
		approved: known?.sha256 === entry.sha256 && files.every(({ state }) => state === "approved"),
	};
}

/**
 * Whether one of the user's own hooks may run: its entry in hooks.yml and the script files it names are approved, as
 * they are now. `env` is what the hook's command runs with.
 */
export function hookApproved(agentDir: string, hook: UserHook, cwd: string, env: NodeJS.ProcessEnv): boolean {
	return !executablePolicy || reviewHook(savedApprovals(cwd), agentDir, hook, cwd, env).approved;
}

/**
 * The settings of the shipped hooks in one form, so that `x: off` equals `x: { switch: off }`. Names that do not ship,
 * such as those of an older version, are left out: they do nothing, so nothing is asked about them.
 */
function plainSettings(trailcam: Record<string, unknown>): Record<string, unknown> {
	const plain: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(trailcam)) {
		if (!shippedHooks.some(hook => hook.name === name)) continue;
		const { switch: own, ...settings } = isRecord(value) ? value : { switch: value };
		const on = readSwitch(own);
		if (on !== undefined) settings.switch = on;
		if (Object.keys(settings).length) plain[name] = settings;
	}
	// As the approval file gives them back: YAML has values that JSON does not, such as .inf.
	return JSON.parse(JSON.stringify(plain));
}

/** The last approved settings of the shipped hooks. Undefined when approval is not in use. */
export function approvedSettings(agentDir: string): Record<string, unknown> | undefined {
	if (!executablePolicy) return undefined;
	const at = partPath(agentDir, settingsPart);
	return savedApprovals(process.cwd()).find(({ path }) => path === at)?.settings ?? {};
}

const settingsApproval = (agentDir: string, trailcam: Record<string, unknown>): Approval => {
	const settings = plainSettings(trailcam);
	return { path: partPath(agentDir, settingsPart), sha256: sha256(settings), settings };
};

export const sameSettings = (a: Record<string, unknown>, b: Record<string, unknown>) =>
	Bun.deepEquals(plainSettings(a), plainSettings(b));

/**
 * Approve what `edit`, which the user confirmed, changes in the settings of the shipped hooks. It is applied to the
 * approved settings, so other changes that wait in hooks.yml still ask.
 */
export async function approveSettingsEdit(
	agentDir: string,
	file: UserHooksFile,
	edit: (file: UserHooksFile) => void,
): Promise<void> {
	const before = approvedSettings(agentDir);
	if (!before) return;
	const next = { ...structuredClone(file), trailcam: structuredClone(before) };
	edit(next);
	if (!sameSettings(before, next.trailcam)) await approve(process.cwd(), [settingsApproval(agentDir, next.trailcam)]);
}

interface Change {
	/** The same for the same content. */
	key: string;
	name: string;
	title: string;
	/** Saved when the user approves. */
	approvals: Approval[];
	/** The lasting yes the user can also give, to the new and changed scripts of a hook's command. */
	always?: Approval[];
	/** Why it cannot be approved. */
	problem?: string;
	/** The problem is only that this project never had the script. */
	absent?: boolean;
}

/** What in a hooks.yml waits for approval: the settings of the shipped hooks, and each hook that is on. */
export function hookChanges(agentDir: string, file: UserHooksFile, cwd: string, env: NodeJS.ProcessEnv): Change[] {
	const approvals = savedApprovals(cwd);
	const changes: Change[] = [];
	const where = `File: ${displayPath(hooksFilePath(agentDir))}`;
	const settings = settingsApproval(agentDir, file.trailcam);
	const before = plainSettings(approvals.find(({ path }) => path === settings.path)?.settings ?? {});
	const after = settings.settings!;
	if (!Bun.deepEquals(before, after)) {
		const text = (value: unknown) => {
			if (value === undefined) return "as shipped";
			const { switch: on, ...rest } = value as Record<string, unknown>;
			return [
				...(on === undefined ? [] : [on ? "on" : "off"]),
				...(Object.keys(rest).length ? [JSON.stringify(rest)] : []),
			].join(" ");
		};
		changes.push({
			key: settings.path + settings.sha256,
			name: "Trailcam's own hooks",
			title: [
				"Changed settings of Trailcam's own hooks",
				...whyLines(agentDir, [settings]),
				where,
				...[...new Set([...Object.keys(before), ...Object.keys(after)])]
					.filter(name => !Bun.deepEquals(before[name], after[name]))
					.map(name => line(`${name}: ${text(before[name])} → ${text(after[name])}`)),
			].join("\n"),
			approvals: [settings],
		});
	}
	for (const hook of file.hooks) {
		if (!hookIsOn(hook)) continue;
		const { entry, known, files, approved } = reviewHook(approvals, agentDir, hook, cwd, env);
		if (approved) continue;
		const change: Change = { key: entry.path + entry.sha256, name: hook.name, title: "", approvals: [entry] };
		const waiting: (Content & { new?: boolean })[] = known?.sha256 === entry.sha256 ? [] : [entry];
		const open = files.flatMap(({ canonical, state }) => (canonical && state !== "approved" ? canonical : []));
		if (hook.run && open.length) change.always = [...new Set(open)].map(script => alwaysApproval(agentDir, script));
		const rows: string[] = [];
		// Seen from another folder, only the project's scripts move. A path with a space, `:` or `=` may be misread.
		const clear = hook.run && files.every(file => !/[\s:=]/.test(path.relative(cwd, file.path)));
		const fixed = clear ? commandScripts(hook.run!, "/", { ...env, CLAUDE_PROJECT_DIR: "/" }) : undefined;
		for (const { path: script, canonical, project, state } of files) {
			rows.push(`Script (${state}): ${displayPath(script)}`);
			if (state === "approved") continue;
			try {
				if (!path.isAbsolute(script))
					throw new Error(`the command changes folder, so write the full path of ${displayPath(script)}`);
				if (!canonical) throw new Error(`${displayPath(script)} does not exist`);
				const print = fingerprint(canonical);
				change.approvals.push({ path: canonical, ...print, ...(project && { project }) });
				change.key += canonical + print.sha256;
				waiting.push({ path: canonical, sha256: print.sha256, new: state === "new" });
			} catch (error) {
				const absent =
					!!fixed && !canonical && state === "new" && path.isAbsolute(script) && !fixed.includes(script);
				if (!absent || !change.problem) change.problem = errorMessage(error);
				change.absent = absent && change.absent !== false;
			}
		}
		change.title = [
			`${known ? "Changed" : "New"} hook: ${line(hook.name)}`,
			...whyLines(agentDir, waiting),
			where,
			...Object.entries(hook)
				.filter(([key]) => key !== "name")
				.map(([key, value]) => `${key}: ${line(typeof value === "string" ? value : JSON.stringify(value))}`),
			...rows,
		].join("\n");
		changes.push(change);
	}
	return changes;
}

/** Contents the user was asked about in this session. */
const asked = new Set<string>();
let reviewing = false;
/** Open calls that change a hook, by {@link holdReview}'s key, with the worker thread they run in. */
const openCalls = new Map<string, ThreadId | undefined>();
/** The review that waits for them. */
let held: { agentDir: string; cwd: string } | undefined;

async function askAboutChanges(agentDir: string, cwd: string): Promise<void> {
	// Without the launch environment the user's own hooks never run.
	const env = getLaunchShellEnv();
	if (!executablePolicy || reviewing) return;
	reviewing = true;
	try {
		for (;;) {
			// The popup shows the reason of such a call, which is saved when it ends.
			if (openCalls.size) {
				held = { agentDir, cwd };
				return;
			}
			// Read again each time: files can change while a question is open.
			const { source } = currentHooks(agentDir);
			if (!source) return;
			const change = hookChanges(agentDir, env ? source : { ...source, hooks: [] }, cwd, env ?? {}).find(
				({ key, absent }) => !absent && !asked.has(key),
			);
			if (!change) return;
			asked.add(change.key);
			const { name, title, problem, approvals, always } = change;
			const ui = mainScreen();
			if (problem) {
				const text = `Hook ${line(name)} does not run: ${problem}`;
				if (ui) ui.notify(text, "error");
				else process.stderr.write(`Warning: ${text}\n`);
			} else if (!ui) {
				process.stderr.write(
					`Warning: ${line(name)} in hooks.yml: new or changed, and not in use until you approve it: trailcam trust ${displayPath(hooksFilePath(agentDir))}\n`,
				);
			} else {
				const text = always && `Always allow ${always.length > 1 ? "these scripts" : "this script"}`;
				const answer = await askApproval(ui, title, text);
				if (!answer) continue;
				try {
					await approve(cwd, answer === "always" ? [...approvals, ...(always ?? [])] : approvals);
					asked.delete(change.key);
				} catch (error) {
					ui.notify(`Could not save the approval: ${errorMessage(error)}`, "error");
				}
			}
		}
	} finally {
		reviewing = false;
	}
}

function endCall(key: string): void {
	if (!openCalls.delete(key) || openCalls.size || !held) return;
	const { agentDir, cwd } = held;
	held = undefined;
	reviewHooks(agentDir, cwd);
}

interface Review {
	ask(agentDir: string, cwd: string): unknown;
	hold(key: string): unknown;
	release(key: string): unknown;
}
/** A worker thread leaves the review to the main thread. */
let review: Review = { ask: askAboutChanges, hold: key => openCalls.set(key, undefined), release: endCall };

/** Ask the user about new and changed hooks, without holding up the caller. */
export function reviewHooks(agentDir: string, cwd: string): void {
	void (async () => review.ask(agentDir, cwd))().catch((error: unknown) =>
		logger.warn("Could not ask about changed hooks", { error: errorMessage(error) }),
	);
}

/** Let the review wait until {@link releaseReview} gets the same key. */
export async function holdReview(key: string): Promise<void> {
	try {
		await review.hold(key);
	} catch (error) {
		logger.warn("Could not hold the question about changed hooks", { error: errorMessage(error) });
	}
}

export function releaseReview(key: string): void {
	void (async () => review.release(key))().catch((error: unknown) =>
		logger.warn("Could not release the question about changed hooks", { error: errorMessage(error) }),
	);
}

/** Lets a worker thread have the main thread ask about hooks. */
export const hookReviewThreadService: ThreadService = {
	name: "hook-review",
	globals: ({ threadId }): Review => ({
		ask: askAboutChanges,
		hold: key => void openCalls.set(key, threadId),
		release: endCall,
	}),
	onWorkerExit({ threadId }) {
		for (const [key, thread] of openCalls) if (thread === threadId) endCall(key);
	},
	boot(globals) {
		review = globals as Review;
	},
};

/** Whether shell or eval text writes the approvals, or runs the command that does. */
async function changesApprovals(source: string, cwd: string, shell: boolean): Promise<boolean> {
	if (source.includes(path.basename(approvalStore())) && /\.trailcam\b/.test(`${cwd}\n${source}`)) return true;
	if (!/\btrailcam\b[\s\S]*\btrust\b/.test(source)) return false;
	if (!shell) return /\btrailcam\b["'`,\s]+trust\b/.test(source);
	const { commands, hidden } = await runCommands(source);
	return (
		hidden ||
		commands.some(
			({ name, args: [first, second] }) => name === "trailcam" && first === "trust" && second !== "--list",
		)
	);
}

/** Keeps every agent's tools away from the approvals. It has no switch: without it the switches mean nothing. */
export function approvalGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
		if (!executablePolicy) return;
		const input = event.input as Record<string, unknown>;
		const tool = event.toolName.toLowerCase();
		const source = tool === "bash" ? input.command : tool === "eval" ? input.code : undefined;
		const cwd = typeof input.cwd === "string" ? path.resolve(ctx.cwd, input.cwd) : ctx.cwd;
		const isStore = (file: string) => {
			const absolute = path.resolve(ctx.cwd, expandTilde(file, launchHome));
			const folder = canonicalPath(path.dirname(absolute)) ?? path.dirname(absolute);
			return (canonicalPath(absolute) ?? path.join(folder, path.basename(absolute))) === approvalStore();
		};
		const writes = tool === "write" || tool === "edit" || tool === "ast_edit";
		const targets = [
			...(event.getApprovalTargets?.() ?? []),
			...(typeof input.path === "string" ? [input.path] : []),
		];
		if (
			(typeof source === "string" && (await changesApprovals(source, cwd, tool === "bash"))) ||
			(writes && targets.some(isStore))
		) {
			return {
				block: true,
				reason:
					"Blocked: only the person approves hooks, extensions and tool servers, in Trailcam's popup or with trailcam trust in their own terminal. To see what is approved, run trailcam trust --list.",
			};
		}
	});
}
