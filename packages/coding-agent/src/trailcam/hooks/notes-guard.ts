import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { getActiveProfile, pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { getLaunchShellEnv } from "@oh-my-pi/pi-utils/env";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { findScopedSettings } from "../../config/settings";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { resolveLocalRoot } from "../../internal-urls/local-root";
import { BUILTIN_CONTEXT_FILE_NAMES, cfgContextFilesExtra } from "../../session/context-settings";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { insideRepository } from "../../utils/active-repo-context";
import { EssenceProfile } from "../essence/consent";
import { askYesNo, clip, masker } from "../essence/page-picker";
import { launchHome } from "../trust-store";
import { tellUserOnce } from "./ask";
import questionPrompt from "./notes-guard-question.md" with { type: "text" };
import systemPrompt from "./notes-guard.md" with { type: "text" };
import {
	agreedFiles,
	allowChange,
	askAboutChange,
	changeText,
	editParts,
	targetPath,
	targetsOf,
} from "./protected-files";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "notes-guard";
/** The folders of the Essence store that take notes. */
const essenceFolders = ["sketchbook", "landscapes", "cards", "strokes", "brushes"];
/** In the system's temporary folder: texts on their way to GitHub. */
const draftsFolder = "trailcam-drafts";
/** The most a save waits for the small model, and the most characters it reads. */
const limitMs = 5_000;
const maxRead = 24_000;
/** The largest copied file that is read. */
const maxCopied = 256 * 1024;

const unchecked =
	"Notes saved to Essence are not checked for rules about the agent's behavior right now: the small model gave no usable answer. They are saved anyway.";

/** Files that agents load as instructions, beside those Trailcam's context files name. */
const instructionNames = new Set([
	...Object.keys(BUILTIN_CONTEXT_FILE_NAMES),
	"gemini.md",
	"system.md",
	"system_template.md",
	"append_system.md",
	"title_system.md",
	"rules.md",
	"watchdog.md",
	"copilot-instructions.md",
	".cursorrules",
	".windsurfrules",
	".clinerules",
]);

function isInstructions(file: string): boolean {
	const base = path.basename(file).toLowerCase();
	// CLAUDE.local.md loads like CLAUDE.md, and so does each file in a folder such as .claude/rules.
	if (instructionNames.has(base.replace(/\.local(?=\.md$)/, ""))) return true;
	if (/[\\/]\.[\w-]+[\\/]rules[\\/].*\.mdc?$/i.test(file)) return true;
	const settings = findScopedSettings();
	return !!settings && cfgContextFilesExtra.get(settings).some(extra => extra.trim().toLowerCase() === base);
}

const isNote = (file: string) => /\.(?:md|txt)$/i.test(file);

/** The folder of this profile's Essence store, also while Essence is off. */
function essenceStore(cwd: string, home: string): string | undefined {
	const legacy = getLaunchShellEnv()?.ESSENCE_DIR;
	if (legacy) return approvalCacheKeyForPath(path.resolve(cwd, expandTilde(legacy, home)));
	try {
		const profile = new EssenceProfile(home, getActiveProfile(), cwd);
		const saved = profile.readForManagement();
		if (!saved) return undefined;
		return approvalCacheKeyForPath(saved.mode === "off" ? (saved.last?.path ?? profile.freshPath) : saved.path);
	} catch {
		// Without readable settings no store is known.
		return undefined;
	}
}

function inRepository(file: string): boolean {
	let folder = path.dirname(file);
	while (!fs.existsSync(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
	return insideRepository(folder);
}

async function copiedText(file: string | undefined): Promise<string[]> {
	const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
	return file && stat?.isFile() && stat.size <= maxCopied ? [await Bun.file(file).text()] : [];
}

/** The text an Essence tool saves. Undefined for any other tool. */
function essenceToolText(tool: string, input: Record<string, unknown>): string | undefined {
	if (tool !== "essence_note" && tool !== "essence_propose") return undefined;
	const title = isRecord(input.card) ? input.card.title : undefined;
	return [title, input.text].filter(part => typeof part === "string").join("\n");
}

/**
 * Keeps an agent's notes in the places for them: a `.md` or `.txt` file elsewhere, and a file that agents load as
 * instructions, need a yes from the person at the terminal. So does text for Essence that a small model reads as a rule
 * about the agent's behavior or as its identity.
 */
export function notesGuard(pi: ExtensionAPI, agentDir: string, home = launchHome): void {
	/** The notes the person allowed, each in its session. */
	const allowed = new Set<string>();

	pi.on("tool_call", async (event, ctx) => {
		if (!shippedHookOn(agentDir, name)) return;
		const input = event.input as Record<string, unknown>;
		const toolText = essenceToolText(event.toolName, input);
		const targets = toolText === undefined ? await targetsOf(event, ctx.cwd, agentDir) : [];
		const written = targets.flatMap(target => {
			if (target.removes || target.address) return [];
			const file = targetPath(target);
			return isNote(file) || isInstructions(file) ? [{ ...target, file }] : [];
		});
		if (toolText === undefined && !written.length) return;

		const store = essenceStore(ctx.cwd, home);
		// Not through a link in its place.
		const drafts = path.join(approvalCacheKeyForPath(os.tmpdir()), draftsFolder);
		const free = [drafts, ...sessionFolders(ctx)];
		const placeOf = (file: string) => {
			const within = (folder: string) => pathIsWithinLexical(folder, file);
			if (store && within(store))
				return essenceFolders.some(folder => within(path.join(store, folder))) ? "essence" : "elsewhere";
			if (free.some(within)) return "free";
			if (isInstructions(file)) return "instructions";
			return inRepository(file) ? "free" : "elsewhere";
		};
		const hits = written.map(target => ({ ...target, place: placeOf(target.file) }));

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
			return answer === "no"
				? "It did not get their yes, which only the person at the terminal can give."
				: "It is too long to show the person in one question.";
		}
		const names = (some: Hit[]) => [...new Set(some.map(({ file }) => file))].join(", ");

		const key = (file: string) => `${ctx.sessionManager.getSessionId()}\0${file}`;
		const agreed = agreedFiles(event);
		const open = hits.filter(({ file }) => !agreed.includes(file));
		const elsewhere = open.filter(({ place, file }) => place === "elsewhere" && !allowed.has(key(file)));
		if (elsewhere.length) {
			const why = await refused(
				elsewhere,
				"write a note outside the places for notes",
				"Allow this file for this session",
			);
			if (why) {
				const essence = `${essenceFolders.join(", ")} in the Essence store${store ? ` (${store})` : ""}`;
				return {
					block: true,
					reason: `Blocked: ${names(elsewhere)} is a note outside the places for notes. ${why} Notes go in ${essence}; a text for GitHub goes in ${drafts}. Use one of these, or tell the person what you wanted to write and why.`,
				};
			}
			for (const { file } of elsewhere) allowed.add(key(file));
		}

		const instructions = open.filter(({ place }) => place === "instructions");
		if (instructions.length) {
			const why = await refused(instructions, "change instructions that agents load", allowChange);
			if (why) {
				return {
					block: true,
					reason: `Blocked: agents load ${names(instructions)} as instructions, so the person decides about each change. ${why} Leave the file as it is, and tell them which change you wanted to make and why.`,
				};
			}
		}

		const kept = hits.filter(({ place }) => place === "essence");
		if (toolText === undefined && !kept.length) return;
		const copied = (await Promise.all(kept.map(({ from }) => copiedText(from)))).flat();
		const edited = typeof input.input === "string" ? partsOf(kept) : [];
		const text =
			toolText ?? [...(edited.length ? edited : [await changeText(event, kept[0].file)]), ...copied].join("\n");
		const rule = await askYesNo(
			ctx,
			name,
			systemPrompt,
			() => prompt.render(questionPrompt, { text: clip(masker(ctx)(text), maxRead) }),
			limitMs,
		);
		if (rule === undefined) await tellUserOnce(unchecked);
		if (!rule) return;
		const why = await refused(
			kept,
			"save a rule about its own behavior, or who it is, in Essence",
			allowChange,
			copied,
		);
		if (!why) return;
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
