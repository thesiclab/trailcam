import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EditSession, EditStore } from "@thesiclab/trailcam-natives";
import * as vcs from "@thesiclab/trailcam-natives/vcs";
import { prompt } from "@thesiclab/trailcam-utils";
import { CONFIG_DIR_NAME, getActiveProfile, pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { isRecord } from "@thesiclab/trailcam-utils/type-guards";
import { findScopedSettings } from "../../config/settings";
import { AGENT_DIR_CANDIDATES } from "../../discovery/agents";
import { cfgEditFuzzyMatch, cfgEditFuzzyThreshold } from "../../edit/settings";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "../../extensibility/extensions/types";
import { resolveLocalRoot } from "../../internal-urls/local-root";
import { BUILTIN_CONTEXT_FILE_NAMES, cfgContextFilesExtra } from "../../session/context-settings";
import { formatApprovalArguments } from "../../tools/approval";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { resolveToCwd } from "../../tools/path-utils";
import { insideRepository } from "../../utils/active-repo-context";
import { EssenceProfile } from "../essence/consent";
import {
	type ChangedLines,
	changedLines,
	checkedKey,
	checkedLines,
	linesBetween,
	readAgain,
	type Replacement,
} from "../essence/content";
import { askYesNo } from "../essence/page-picker";
import { clip, masker } from "../small-model";
import { launchHome } from "../trust-store";
import { tellUserOnce } from "./ask";
import { callKey, giveReason } from "./call-reason";
import questionPrompt from "./notes-guard-question.md" with { type: "text" };
import systemPrompt from "./notes-guard.md" with { type: "text" };
import {
	agreedFiles,
	allowChange,
	askAboutChange,
	changeText,
	editFormat,
	editParts,
	type Target,
	targetPath,
	targetsOf,
	touched,
	wildcard,
} from "./protected-files";
import { shippedHookOn } from "./shipped";
import { managedSkillTarget, skillTargets } from "./skill-files";
import { recordFired } from "./state";

const name = "notes-guard";
/** The folders of the Essence store that take notes. */
const essenceFolders = ["sketchbook", "landscapes", "cards", "strokes", "brushes"];
/** The pages of the store that say who the agent is and how it behaves. */
const ownPages = ["always.md", "portrait.md"];
/** In the system's temporary folder: texts on their way to GitHub. */
const draftsFolder = "trailcam-drafts";
/** The most a save waits for the small model, and the most characters it reads. */
const limitMs = 5_000;
const maxRead = 24_000;
/** The largest file that is read for the small model. */
const maxFile = 256 * 1024;

const unchecked =
	"Notes saved to Essence are not checked for rules about the agent's behavior right now: the small model gave no usable answer. They are saved anyway.";

/** What the agent reads when its edit has the tag of an older read: only the read tool gives a new one. */
const olderRead =
	"Nothing was saved: this edit was made for an older read of the page. Read the file again with the `read` tool, then send the edit with the new tag.";

/** Files that agents load as instructions from any folder, beside those Trailcam's context files name. */
const instructionNames = new Set([
	...Object.keys(BUILTIN_CONTEXT_FILE_NAMES),
	"watchdog.md",
	".cursorrules",
	".windsurfrules",
	".clinerules",
]);
/** Files that Trailcam loads as instructions only from its config folders. */
const configNames = new Set(["system.md", "system_template.md", "append_system.md", "title_system.md", "rules.md"]);
const configFolders = new Set<string>([CONFIG_DIR_NAME, ...AGENT_DIR_CANDIDATES]);

function isInstructions(file: string, agentDir: string): boolean {
	const base = path.basename(file).toLowerCase();
	// CLAUDE.local.md loads like CLAUDE.md, and so does each file in a folder such as .claude/rules.
	if (instructionNames.has(base.replace(/\.local(?=\.md$)/, ""))) return true;
	if (/[\\/]\.[\w-]+[\\/]rules[\\/].*\.mdc?$/i.test(file)) return true;
	const folder = path.dirname(file);
	if (
		configNames.has(base) &&
		(configFolders.has(path.basename(folder)) || folder === approvalCacheKeyForPath(agentDir))
	)
		return true;
	const settings = findScopedSettings();
	return !!settings && cfgContextFilesExtra.get(settings).some(extra => extra.trim().toLowerCase() === base);
}

/** Lists that programs read, not notes. */
const dataFile = /^(?:[\w.-]*(?:requirements|constraints)[\w.-]*|cmakelists|robots)\.txt$/i;

/** A `.md` file, or a `.txt` file when the call itself holds its text: a command's output or a copy is data. */
function isNote(file: string, own: boolean | undefined): boolean {
	return /\.md$/i.test(file) || (!!own && /\.txt$/i.test(file) && !dataFile.test(path.basename(file)));
}

/** The folder of this profile's Essence store, also while Essence is off. */
function essenceStore(cwd: string, home: string): string | undefined {
	const legacy = getLaunchShellEnv()?.ESSENCE_DIR;
	if (legacy) return approvalCacheKeyForPath(path.resolve(cwd, expandTilde(legacy, home)));
	try {
		const saved = new EssenceProfile(home, getActiveProfile(), cwd).guardedStore();
		return saved && approvalCacheKeyForPath(saved);
	} catch {
		// Without a home folder there is no store.
		return undefined;
	}
}

/** The deepest folder of `file` that exists. */
export function folderOf(file: string): string {
	let folder = path.dirname(file);
	while (!fs.existsSync(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
	return folder;
}

/** Whether `target` is in a repository with a remote, also when that cannot be told. */
async function mayHaveRemote(target: Target): Promise<boolean> {
	const file = targetPath(target);
	// The same command can clone it.
	if (target.repositories?.some(made => pathIsWithinLexical(approvalCacheKeyForPath(made), file))) return true;
	const folder = folderOf(file);
	if (!insideRepository(folder)) return false;
	try {
		return (await vcs.requireGit(folder).remoteList()).length > 0;
	} catch {
		return true;
	}
}

/** Whether `file`, a path with its links resolved, can still change a file in another place. */
function leadsElsewhere(file: string): boolean {
	try {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (stat?.isFile()) return stat.nlink > 1;
		// Only a link to something that does not exist yet is left in the path.
		for (let part = file; part !== path.dirname(part); part = path.dirname(part))
			if (fs.lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
		return false;
	} catch {
		return true;
	}
}

async function fileText(file: string | undefined): Promise<string> {
	const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
	return file && stat?.isFile() && stat.size <= maxFile ? await Bun.file(file).text() : "";
}

/** Whether an edit has fields of more than one format: only the edit tool knows which of them it reads. */
function mixedFormats(input: Record<string, unknown>): boolean {
	const has = (item: Record<string, unknown>, ...names: string[]) =>
		names.some(field => (item[field] ?? null) !== null);
	const edits = Array.isArray(input.edits) ? input.edits.filter(isRecord) : [];
	const formats = [has(input, "old_string", "new_string"), has(input, "edits"), has(input, "input", "_input")];
	return (
		formats.filter(Boolean).length > 1 ||
		(edits.some(edit => has(edit, "old_string", "new_string")) &&
			edits.some(edit => has(edit, "op", "diff", "rename")))
	);
}

/** What a call adds to `file`: its new lines, without those that are on the page already. */
async function addedText(input: Record<string, unknown>, { file, from, part }: Target & { file: string }, cwd: string) {
	// Any of its fields can be the one that is saved.
	if (mixedFormats(input)) return formatApprovalArguments(input, { maxChars: Infinity }).join("\n");
	const added: string[] = [];
	const old = [await fileText(file)];
	/** The lines that a diff adds. */
	const plus = (diff: string) => diff.split("\n").flatMap(line => (line.startsWith("+") ? [line.slice(1)] : []));
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	if (typeof input.command === "string") {
		// The first half of `s/old/new/` is what sed looks for.
		const edit = part && /^(?:\S*\/)?(?:sed|perl)\s/.test(part) ? part : "";
		const without = edit.replace(/\bs([/|#,:@!])(?:\\.|(?!\1)[^\n\\])*\1/g, "s$1$1");
		added.push(
			input.command.replace(edit, () => without),
			await fileText(from),
		);
	} else if (typeof input.input === "string") {
		const parts = editParts(input.input, cwd, [{ path: file }]);
		for (const part of parts) {
			if (!part.startsWith("@@:open ")) added.push(...plus(part));
			else {
				let into: string[] | undefined;
				for (const line of part.split("\n")) {
					const header = /^@@:(\w+)/.exec(line)?.[1];
					if (header) into = header === "find" ? old : header === "open" ? undefined : added;
					else into?.push(line.replace(/^\\(?=\\*@@:)/, ""));
				}
			}
		}
		if (!parts.length) added.push(input.input);
	} else {
		const edits = Array.isArray(input.edits) ? input.edits.filter(isRecord) : [];
		for (const edit of [input, ...edits]) {
			old.push(text(edit.old_string));
			added.push(text(edit.content), text(edit.new_string));
			added.push(...(edit.op === "create" ? [text(edit.diff)] : plus(text(edit.diff))));
		}
		if (Array.isArray(input.ops)) added.push(...input.ops.filter(isRecord).map(op => text(op.out)));
	}
	const known = new Set(old.flatMap(part => part.split("\n")).map(line => line.trim()));
	const lines = added.flatMap(part => part.split("\n")).filter(line => !line.trim() || !known.has(line.trim()));
	return lines.join("\n").trim();
}

/**
 * The text of `file` after an edit, from the edit engine itself, which writes nothing here. Null when the edit was made
 * for an older read of a file.
 */
async function editedText(
	input: Record<string, unknown>,
	file: string,
	cwd: string,
): Promise<string | null | undefined> {
	const settings = findScopedSettings();
	const store = new EditStore();
	// A hashline edit names the text it was made for: only the page as it is now is known here.
	store.recordSnapshotFile(file);
	const session = new EditSession(store, {
		cwd,
		mode: editFormat(input),
		allowFuzzy: settings ? cfgEditFuzzyMatch.get(settings) : cfgEditFuzzyMatch.default,
		fuzzyThreshold: settings ? cfgEditFuzzyThreshold.get(settings) : cfgEditFuzzyThreshold.default,
		enforceSeenLines: false,
		maxColumns: 0,
		blockAutoGenerated: false,
		planActive: false,
		urlSchemes: [],
		urlAliasSchemes: [],
		planWritableRoots: [],
		homeDir: os.homedir(),
		rawInput: false,
	});
	let text: string | undefined;
	try {
		session.setArgsJson(JSON.stringify(input));
		session.finish();
		const { errorKind } = await session.apply(
			{ lspFlush: false },
			async (_error, { path: written, content = "" }) => {
				if (approvalCacheKeyForPath(written) === approvalCacheKeyForPath(file)) text = content;
				return { written: content };
			},
		);
		if (errorKind === "unknown_tag" || errorKind === "stale_tag") return null;
	} finally {
		session.close();
		store.close();
	}
	return text;
}

/** One `s` of plain words, where `.` alone is special, in one file: sed and perl read it the same way as here. */
const plainReplacement =
	/^(?:sed\s+-i|perl\s+-pi)\s+(?:-e\s+)?(['"])s([/|#,:!])((?:(?!\1|\2)[^\\*[\]^$&+?(){}|`@\n])+)\2((?:(?!\1|\2)[^\\$&`@\n])*)\2(g?)\1\s+[^\s;|&<>]+$/;

/**
 * The whole lines that a direct change of an existing page rewords or takes away, and those it adds; lines that stay on
 * the page count as neither. Undefined when the call does not say for certain what the page becomes, null when it was
 * made for an older read of the page.
 */
async function directChange(
	event: ToolCallEvent,
	{ file, part }: Target & { file: string },
	cwd: string,
): Promise<ChangedLines | null | undefined> {
	const input = event.input as Record<string, unknown>;
	const tool = event.toolName.toLowerCase();
	const page = await fileText(file);
	if (!page) return undefined;
	let next: string | null | undefined;
	if (tool === "write" && typeof input.path === "string" && typeof input.content === "string") {
		// `page.md:part` is not the page itself.
		const whole = approvalCacheKeyForPath(resolveToCwd(input.path, cwd)) === approvalCacheKeyForPath(file);
		next = whole ? input.content : undefined;
	} else if (tool === "edit") {
		next = mixedFormats(input) ? undefined : await editedText(input, file, cwd).catch(() => undefined);
	} else if (part && typeof input.command === "string" && input.command.trim() === part.trim()) {
		// Only as the whole command: the lines do not show what the rest of a longer one does.
		const [, , , old, added, all] = plainReplacement.exec(part.trim()) ?? [];
		if (old !== undefined) {
			const find = new RegExp(old, all ? "gu" : "u");
			next = page
				.split("\n")
				.map(line => line.replace(find, () => added!))
				.join("\n");
		}
	}
	if (next === null) return null;
	if (next === undefined || next === page) return undefined;
	const { before, after } = linesBetween(page, next);
	const without = (lines: string, other: string) => {
		const stay = new Set(other.split("\n").map(line => line.trim()));
		return lines
			.split("\n")
			.filter(line => !line.trim() || !stay.has(line.trim()))
			.join("\n")
			.trim();
	};
	return { before: without(before, next), after: without(after, page) };
}

/** The text an Essence tool saves. Undefined for any other tool. */
function essenceToolText(tool: string, input: Record<string, unknown>): string | undefined {
	if (tool !== "essence_note" && tool !== "essence_save") return undefined;
	const card = isRecord(input.card) ? input.card : {};
	const changed = isRecord(input.replace) ? input.replace.new : undefined;
	return [card.title, card.words, input.text, input.create, changed]
		.flat()
		.filter(part => typeof part === "string")
		.join("\n");
}

const pageFolders: Record<string, string> = { landscape: "landscapes", stroke: "strokes", brush: "brushes" };

/** The text of the page that `replace` of essence_save changes. Undefined for an id that the save itself refuses. */
async function replacedPage(store: string | undefined, id: unknown): Promise<string | undefined> {
	const [, kind, slug] = /^(landscape|stroke|brush):([\w-]+)$/.exec(String(id)) ?? [];
	if (!kind) return undefined;
	return store ? fileText(path.join(store, pageFolders[kind]!, `${slug}.md`)).catch(() => "") : "";
}

type Place = "own page" | "store" | "skill" | "instructions" | "elsewhere" | "essence" | "free";

/**
 * Whether a small model reads in these lines a rule about the agent's behavior, or its identity. Undefined without a
 * usable answer. `replace`: the change that makes the lines.
 */
export function readsRule(
	ctx: ExtensionContext,
	{ before, after }: ChangedLines,
	replace?: Replacement,
): Promise<boolean | undefined> {
	const mask = masker(ctx);
	// Of longer lines the model would miss the middle, so it reads what the call itself replaces.
	const [was, will] =
		replace && [before, after].some(part => mask(part).length > maxRead)
			? [replace.old, replace.new]
			: [before, after];
	const shown = (part: string) => clip(mask(part), maxRead, true);
	return askYesNo(
		ctx,
		findScopedSettings(),
		name,
		systemPrompt,
		() => prompt.render(questionPrompt, { text: shown(will), before: shown(was) }),
		limitMs,
	);
}

/** The calls that went back for a reason after the small model read a rule in them, by {@link callKey}. */
const judgedRules = new Set<number | bigint>();

/**
 * Keeps an agent's notes in the places for them: a note elsewhere, a file that agents load as instructions, a skill,
 * and the Essence pages outside the folders for notes need a yes from the person at the terminal. So does text for
 * Essence that a small model reads as a rule about the agent's behavior or as its identity.
 */
export function notesGuard(pi: ExtensionAPI, agentDir: string, home = launchHome): void {
	/** The notes the person allowed, each in its session. */
	const allowed = new Set<string>();

	pi.on("tool_call", async (event, ctx) => {
		// Left over when a call with this ID was checked before.
		checkedLines.delete(checkedKey(ctx.sessionManager.getSessionId(), event.toolCallId));
		if (!shippedHookOn(agentDir, name)) return;
		const input = event.input as Record<string, unknown>;
		const toolText = essenceToolText(event.toolName, input);
		const targets =
			toolText === undefined
				? [...(await targetsOf(event, ctx.cwd, agentDir)), ...managedSkillTarget(event.toolName, input)].filter(
						// The shell alone knows where a path with an unknown variable leads.
						target =>
							!target.address && !(target.part !== undefined && /[$`]/.test(target.path.replace(ctx.cwd, ""))),
					)
				: [];
		if (toolText === undefined && !targets.length) return;

		const store = essenceStore(ctx.cwd, home);
		const skills = await skillTargets(targets, ctx);
		const systemTemp = approvalCacheKeyForPath(os.tmpdir());
		const drafts = path.join(systemTemp, draftsFolder);
		// Not through a link in the place of ~/tmp.
		const temporary = [systemTemp, path.join(approvalCacheKeyForPath(home), "tmp")];
		const shared = new Set<Target>();
		for (const target of targets) {
			const file = targetPath(target);
			if (!temporary.some(folder => pathIsWithinLexical(folder, file)) || !isInstructions(file, agentDir)) continue;
			if (await mayHaveRemote(target)) shared.add(target);
		}
		const placeOf = (target: Target): Place => {
			const file = targetPath(target);
			const within = (folder: string) => pathIsWithinLexical(folder, file);
			if (store && touched([{ path: store }], target) !== undefined) {
				if (essenceFolders.some(folder => within(path.join(store, folder))))
					return target.removes ? "free" : "essence";
				const own = touched(
					ownPages.map(page => ({ path: path.join(store, page) })),
					target,
				);
				return own === undefined ? "store" : "own page";
			}
			if (skills.has(target)) return "skill";
			const instructions = isInstructions(file, agentDir);
			if (target.removes || !(instructions || isNote(file, target.own))) return "free";
			if (sessionFolders(ctx).some(within)) return "free";
			// A wildcard can also match a link or a checkout.
			const known = !target.indirect && !(target.pattern && wildcard.test(file));
			const scratch = known && temporary.some(within) && !leadsElsewhere(file);
			if (instructions) return scratch && !shared.has(target) ? "free" : "instructions";
			if (scratch || insideRepository(folderOf(file))) return "free";
			return target.repositories?.some(made => within(approvalCacheKeyForPath(made))) ? "free" : "elsewhere";
		};
		const hits = targets.flatMap(target => {
			const place = placeOf(target);
			// A note that only gets another name or folder is not a new one.
			const from = target.moved && target.from && fs.existsSync(target.from) ? target.from : undefined;
			const renamed =
				(place === "elsewhere" || place === "essence") && from && placeOf({ path: from, own: true }) === place;
			return place === "free" || renamed ? [] : [{ ...target, file: targetPath(target), place }];
		});

		type Hit = (typeof hits)[number];
		const partsOf = (some: Hit[]) =>
			typeof input.input === "string"
				? editParts(
						input.input,
						ctx.cwd,
						some.map(({ file }) => ({ path: file })),
					)
				: some.flatMap(({ part }) => part ?? []);
		/** Undefined on a yes, else why the call stops. */
		async function refused(some: Hit[], wants: string, allow: string, more: string[] = []) {
			recordFired(agentDir, name);
			const files = [...new Set(some.map(({ file }) => file))];
			const answer = await askAboutChange(event, ctx, {
				wants,
				files,
				parts: partsOf(some),
				change: [await changeText(event, files[0] ?? ""), ...more].join("\n"),
				allow,
			});
			if (answer === "yes") return undefined;
			if (answer === "no reason") return giveReason;
			return answer === "no"
				? "It did not get their yes, which only the person at the terminal can give."
				: "It is too long to show the person in one question.";
		}
		const names = (some: Hit[]) => [...new Set(some.map(({ file }) => file))].join(", ");

		const key = (file: string) => `${ctx.sessionManager.getSessionId()}\0${file}`;
		const agreed = agreedFiles(event);
		const open = hits.filter(({ file }) => !agreed.includes(file));
		for (const [place, wants, what] of [
			["store", "change a page of Essence outside the folders for notes", "is a page of Essence"],
			["elsewhere", "write a note outside the places for notes", "is a note"],
		] as const) {
			const some = open.filter(hit => hit.place === place && !allowed.has(key(hit.file)));
			if (!some.length) continue;
			const why = await refused(some, wants, "Allow this file for this session");
			if (why === giveReason) return { block: true, reason: why };
			if (why) {
				const essence = `${essenceFolders.join(", ")} in the Essence store${store ? ` (${store})` : ""}`;
				return {
					block: true,
					reason: `Blocked: ${names(some)} ${what} outside the places for notes. ${why} Notes go in ${essence}; a text for GitHub goes in ${drafts}. Use one of these, or tell the person what you wanted to change and why.`,
				};
			}
			for (const { file } of some) allowed.add(key(file));
		}

		for (const [place, wants, what] of [
			["own page", "change its always page or portrait", "say who you are and how you behave"],
			["skill", "change a skill", "belong to a skill that agents load"],
			["instructions", "change instructions that agents load", "are instructions that agents load"],
		] as const) {
			const some = open.filter(hit => hit.place === place);
			if (!some.length) continue;
			const why = await refused(some, wants, allowChange);
			if (why === giveReason) return { block: true, reason: why };
			if (why) {
				return {
					block: true,
					reason: `Blocked: these files ${what}, so the person decides about each change: ${names(some)}. ${why} Leave them as they are, and tell the person which change you wanted to make and why.`,
				};
			}
		}

		const kept = hits.filter(({ place, file }) => place === "essence" && isNote(file, true));
		const page = event.toolName === "essence_save" && input.replace ? await replacedPage(store, input.id) : undefined;
		const replace = input.replace as Replacement;
		const lines = page === undefined ? undefined : changedLines(page, replace);
		// Without the whole lines there is nothing to judge.
		if (page !== undefined && !lines) return { block: true, reason: readAgain };
		if (lines) checkedLines.set(checkedKey(ctx.sessionManager.getSessionId(), event.toolCallId), lines);
		const direct = await Promise.all(
			kept.map(async hit => {
				const change = await directChange(event, hit, ctx.cwd);
				return change === undefined ? { before: "", after: await addedText(input, hit, ctx.cwd) } : change;
			}),
		);
		if (direct.includes(null)) return { block: true, reason: olderRead };
		const joined = (side: keyof ChangedLines) =>
			[...new Set(direct.map(change => change?.[side] ?? ""))].join("\n").trim();
		const before = lines?.before ?? joined("before");
		const text = lines?.after ?? toolText ?? joined("after");
		if (!text.trim() && !before.trim()) return;
		const call = callKey(event, ctx);
		// Another answer to the same call must not save the rule without the person.
		const rule =
			judgedRules.has(call) || (await readsRule(ctx, { before, after: text }, lines ? replace : undefined));
		if (rule === undefined) await tellUserOnce(unchecked);
		if (!rule) return;
		if (event.toolName === "essence_note" && input.scrapbook === true) {
			recordFired(agentDir, name);
			return {
				block: true,
				reason:
					"Blocked: this text tells you how to behave with the person, or who you are, and that never goes in the scrapbook. Tell the person which rule you wanted to keep and why.",
			};
		}
		const why = await refused(
			kept,
			"save a rule about its own behavior, or who it is, in Essence",
			allowChange,
			lines || before
				? ["The lines as they were:", before, "As they will be:", text]
				: await Promise.all(kept.map(({ from }) => fileText(from))),
		);
		if (!why) return;
		if (why === giveReason) {
			judgedRules.add(call);
			return { block: true, reason: why };
		}
		return {
			block: true,
			reason: `Blocked: this text tells you how to behave with the person, or who you are, and the person decides about that. ${why} Facts, product decisions, steps and technical traps can be saved without it. Tell the person which rule you wanted to keep and why.`,
		};
	});
}

/** Where Trailcam keeps this session's own files, `local://` included. */
function sessionFolders({ sessionManager, localProtocolOptions }: ExtensionContext): string[] {
	const artifacts = sessionManager.getArtifactsDir();
	const local = resolveLocalRoot(
		localProtocolOptions ?? { getArtifactsDir: () => artifacts, getSessionId: () => sessionManager.getSessionId() },
	);
	return [...(artifacts ? [artifacts] : []), local].map(approvalCacheKeyForPath);
}
