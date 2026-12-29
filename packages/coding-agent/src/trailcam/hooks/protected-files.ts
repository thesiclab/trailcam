import * as fs from "node:fs";
import * as path from "node:path";
import { editDiffPreview, editInspect } from "@thesiclab/trailcam-natives";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { MAIN_CONFIG_FILENAMES, pathIsWithinLexical } from "@thesiclab/trailcam-utils/dirs";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { errorMessage, isRecord } from "@thesiclab/trailcam-utils/type-guards";
import { findScopedSettings } from "../../config/settings";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "../../extensibility/extensions/types";
import {
	allowSaveOnce,
	type CfgChangeRequest,
	cfgSaveRequest,
	takeAllowedSave,
} from "../../internal-urls/cfg-protocol";
import { parseCfgUrl } from "../../internal-urls/cfg-url";
import { InternalUrlRouter } from "../../internal-urls/router";
import { formatApprovalArguments } from "../../tools/approval";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { approvalTargetKey } from "../../tools/approval-targets";
import type { EditMode } from "../../tools/details/edit";
import { expandDelimitedPathEntries, resolveToCwd } from "../../tools/path-utils";
import { clip } from "../small-model";
import { displayPath, launchHome } from "../trust-store";
import { askUser } from "./ask";
import { goesUp, type ShellWrite, shellPath, shellWrites } from "./shell";
import { shippedHook } from "./shipped";
import { recordFired } from "./state";

const name = "protected-files";
export const allowChange = "Allow this one change";
/** The longest change a popup shows. It is never cut: a longer one is refused. */
const maxShown = 100_000;
/** A longer change also names the part that touches the file first, so that nobody has to scroll to it. */
const maxGlance = 200;
/** A call with a shorter reason, such as "Writing the file", goes back once for a better one. */
const minReasonWords = 8;
/** A longer reason is cut, so that the file and the change stay on the first page of the popup. */
const maxReason = 300;
/** What the agent reads when its call goes back for a reason. */
export const giveReason = `Blocked for now: the person decides about this change, and you did not tell them why you want it. Send the same call again, with one or two plain sentences in \`i\`, at least ${minReasonWords} words, written for the person: what the change is for.`;

export const wildcard = /[*?[{]/;
const slashes = (file: string) => (path.sep === "\\" ? file.replaceAll("\\", "/") : file);

/** A path with its links resolved. In a pattern, those before its first wildcard. */
function realPath(file: string): string {
	const at = file.search(wildcard);
	if (at === -1) return approvalCacheKeyForPath(file);
	const folder = path.dirname(`${file.slice(0, at)}x`);
	return path.join(approvalCacheKeyForPath(folder), path.relative(folder, file));
}

export interface Listed {
	path: string;
	/** For an entry with a wildcard: matches the files and all that is below them. */
	glob?: Bun.Glob;
}

/** The user's list. A relative path starts at the folder of hooks.yml; `**` at the start is any folder. */
function listedFiles(agentDir: string, files: unknown): Listed[] {
	return (Array.isArray(files) ? files : [files]).flatMap((entry): Listed[] => {
		const text = typeof entry === "string" ? entry.trim() : "";
		if (!text) return [];
		if (text.startsWith("**/")) return [{ path: `/${text}`, glob: new Bun.Glob(`${text}{,/**}`) }];
		const file = realPath(path.resolve(agentDir, expandTilde(text, launchHome)));
		return [{ path: file, glob: wildcard.test(text) ? new Bun.Glob(`${slashes(file)}{,/**}`) : undefined }];
	});
}

export interface Target {
	path: string;
	/** The change reaches everything below the path. */
	deep?: boolean;
	/** The path can hold wildcards. */
	pattern?: boolean;
	/** The part of a shell command that changes it. */
	part?: string;
	/** The `cfg://` address that saves a setting to it. */
	save?: string;
	/** The change only takes the path away. */
	removes?: boolean;
	/** The file that is copied or moved to it. */
	from?: string;
	/** The file only moves here, as it is. */
	moved?: boolean;
	/** The call itself holds the text it writes there. */
	own?: boolean;
	/** The git command that touches it can change it without saying so. */
	git?: boolean;
	/** The repositories that the same command makes first. */
	repositories?: string[];
	/** The shell command makes a link or has `..` in a path. */
	indirect?: boolean;
	/** What `ast_edit` replaces in it, as pattern and replacement. */
	rewrites?: Record<string, string>;
	/** A shell command wrote it as an internal address, such as `local://plan.md`. */
	address?: boolean;
}

/** The path of `target` with its links resolved. */
export function targetPath(target: Target): string {
	return target.pattern ? realPath(target.path) : approvalCacheKeyForPath(target.path);
}

/** The listed file a change of `target` touches. */
export function touched(list: readonly Listed[], target: Target): string | undefined {
	const file = targetPath(target);
	const pattern =
		target.pattern && wildcard.test(file) ? new Bun.Glob(slashes(file) + (target.deep ? "{,/**}" : "")) : undefined;
	for (const { path: listed, glob } of list) {
		if (pathIsWithinLexical(listed, file) || glob?.match(slashes(file))) return file;
		if ((target.deep && pathIsWithinLexical(file, listed)) || pattern?.match(slashes(listed))) return listed;
	}
	return undefined;
}

/** Addresses that do not say which file they are. */
const internalAddress = /^(?!file:)[a-z][a-z\d+.-]*:\/\//i;

/** Options whose value is the next word. */
const valued: Record<string, RegExp> = {
	sed: /^(?:-[A-Za-z]*[efl]|--(?:expression|file|line-length))$/,
	perl: /^-[A-Za-z0-9.]*[eE]$/,
	truncate: /^(?:-[a-z]*[sr]|--(?:size|reference))$/,
	install: /^(?:-[A-Za-z]*[mogS]|--(?:mode|owner|group|suffix))$/,
};

/** The files a command writes or removes, not those it only reads. */
function writtenFiles({ tool, args, folder }: ShellWrite): Target[] {
	const target = (word: string, deep = false): Target => ({
		path: shellPath(folder, word),
		deep,
		pattern: true,
		address: internalAddress.test(word),
	});
	const removed = (word: string): Target => ({ ...target(word, true), removes: true });
	if (tool === ">" || tool === "dd") return args.map(word => target(word));

	const operands: string[] = [];
	let into: string | undefined;
	let script = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") {
			operands.push(...args.slice(index + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-") operands.push(arg);
		else if (/^(?:-t|--target-directory)$/.test(arg)) into = args[++index];
		else if (arg.startsWith("--target-directory=")) into = arg.slice(arg.indexOf("=") + 1);
		else if (valued[tool]?.test(arg)) {
			script = true;
			index++;
		} else script ||= /^--(?:expression|file)=/.test(arg);
	}
	switch (tool) {
		case "sed":
			// Without -e or -f the first word is the script.
			return (script ? operands : operands.slice(1)).map(word => target(word));
		case "git":
			// Only the index changes.
			if (args.includes("--staged") && !args.includes("--worktree")) return [];
			return operands.map(word => ({ ...target(word, true), git: true }));
		case "rm":
			return operands.map(removed);
		case "cp":
		case "mv":
		case "install":
		case "ln":
		case "rsync": {
			const to = target(into ?? (operands.length > 1 ? operands.pop()! : "."));
			const isFolder = fs.statSync(to.path, { throwIfNoEntry: false })?.isDirectory();
			// rsync copies what is in `folder/`, not the folder. A copied folder can replace files deeper down.
			const inside = (word: string) => ({
				...target(path.join(to.path, tool === "rsync" && word.endsWith("/") ? "." : path.basename(word)), true),
				from: shellPath(folder, word),
				moved: tool === "mv",
			});
			return [
				...(isFolder
					? operands.map(inside)
					: [{ ...to, from: operands[0] && shellPath(folder, operands[0]), moved: tool === "mv" }]),
				...(tool === "mv" ? operands.map(removed) : []),
			];
		}
		default:
			return operands.map(word => target(word));
	}
}

/** Where Trailcam keeps the settings that `cfg://…/save` and `trailcam config set` change. */
function configFile(agentDir: string): string {
	const files = MAIN_CONFIG_FILENAMES.map(file => path.join(agentDir, file));
	return files.find(file => fs.existsSync(file)) ?? files[0];
}

/** `address` when it saves a setting to config.yml, without a read selector: the write tool drops that too. */
function saveAddress(address: string): string | undefined {
	const plain = InternalUrlRouter.instance().split(address).path;
	return parseCfgUrl(plain)?.save ? plain : undefined;
}

/** The files a tool call writes or removes, as far as the call itself says. */
export async function targetsOf(event: ToolCallEvent, cwd: string, agentDir: string): Promise<Target[]> {
	const tool = event.toolName.toLowerCase();
	const input = event.input as Record<string, unknown>;
	let targets: Target[] = [];
	if (tool === "bash" && typeof input.command === "string") {
		const folder = typeof input.cwd === "string" ? path.resolve(cwd, expandTilde(input.cwd, launchHome)) : cwd;
		const env = () => findScopedSettings()?.getShellConfig().env ?? process.env;
		for (const write of await shellWrites(input.command, { cwd: folder, env })) {
			const save = write.args.map(saveAddress).find(Boolean);
			const written =
				save || write.tool === "trailcam" ? [{ path: configFile(agentDir), save }] : writtenFiles(write);
			const own = write.ownText || write.tool === "sed" || write.tool === "perl";
			const { text: part, repositories } = write;
			const indirect = write.indirect || (typeof input.cwd === "string" && goesUp(input.cwd));
			targets.push(...written.map(target => ({ ...target, part, own, repositories, indirect })));
		}
		return targets;
	}
	const named = (value: unknown) =>
		(Array.isArray(value) ? value : [value]).filter(
			(item): item is string => typeof item === "string" && item.trim() !== "",
		);
	if (tool === "ast_edit") {
		const files = await expandDelimitedPathEntries(named(input.paths), cwd);
		const ops = Array.isArray(input.ops) ? input.ops.filter(isRecord) : [];
		const rewrites = Object.fromEntries(ops.map(op => [String(op.pat), String(op.out)]));
		targets = files.map(file => ({ path: file, deep: true, pattern: true, rewrites }));
	} else if (tool === "write" || tool === "edit") {
		const files = event.getApprovalTargets?.() ?? [...named(input.path), ...named(input.paths)];
		targets = files.flatMap(file => {
			if (tool === "edit" || file.includes("://")) return [{ path: file }];
			// `data.db:table:key` and `files.zip:member` change the file before the colon.
			return file.split(":").map((_, index, parts) => ({ path: parts.slice(0, index + 1).join(":") }));
		});
	}
	const moves = tool === "edit" ? editMoves(input, cwd) : undefined;
	return targets.flatMap((target): Target[] => {
		const save = saveAddress(target.path);
		if (save) return [{ path: configFile(agentDir), save }];
		if (internalAddress.test(target.path)) return [];
		const file = resolveToCwd(target.path, cwd);
		return [{ ...target, own: true, ...moves?.get(approvalCacheKeyForPath(file)), path: file }];
	});
}

/** The format of an edit, by the shape of its input. */
export function editFormat(input: Record<string, unknown>): EditMode {
	const text = typeof input.input === "string" ? input.input : "";
	const edits = Array.isArray(input.edits) ? input.edits.filter(isRecord) : [];
	if ([input, ...edits].some(edit => typeof edit.old_string === "string")) return "replace";
	if (Array.isArray(input.edits)) return "patch";
	if (/^\*\*\* (?:Add|Update|Delete) File: /m.test(text)) return "apply_patch";
	return /^@@:open /m.test(text) ? "sloppy" : "hashline";
}

/** The files an edit only takes away or moves, by their real path. */
function editMoves(input: Record<string, unknown>, cwd: string): Map<string, Partial<Target>> {
	const mode = editFormat(input);
	const found = new Map<string, Partial<Target>>();
	if (mode === "replace" || mode === "sloppy") return found;
	let inspection: ReturnType<typeof editInspect>;
	try {
		inspection = editInspect(mode, JSON.stringify(input));
	} catch {
		return found;
	}
	const key = (file: string) => approvalTargetKey(cwd, file.replace(/^(["'])(.*)\1$/, "$2")) ?? file;
	const count = (files: { path: string }[], file: string) => files.filter(item => key(item.path) === file).length;
	const named = inspection.paths.map(item => ({ path: item }));
	for (const { path: source, to } of inspection.fileOps) {
		const from = key(source);
		// A file that is deleted and written again in one patch is changed.
		if (count(named, from) > count(inspection.fileOps, from)) continue;
		found.set(from, { removes: true });
		if (to !== undefined && !count(inspection.entries, from)) found.set(key(to), { from, moved: true });
	}
	return found;
}

const editHeaders = [
	/^@@:open (.+)$/m,
	/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m,
	/^\[([^\]\n]+?)(?:#[\dA-Fa-f]{4})?\]$/m,
];

/** The sections of an edit of several files that change a listed one. */
export function editParts(input: string, cwd: string, list: readonly Listed[]): string[] {
	const first = (header: RegExp) => input.search(header);
	// The first header tells the format; the others can be text in it.
	const [header] = editHeaders.filter(item => first(item) !== -1).sort((a, b) => first(a) - first(b));
	if (!header) return [];
	const starts = [...input.matchAll(new RegExp(header, "gm"))];
	return starts.flatMap(({ index, 1: name }, at) => {
		const section = input.slice(index, starts[at + 1]?.index);
		const names = [name, ...Array.from(section.matchAll(/^\*\*\* Move to: (.+)$/gm), match => match[1])];
		const own = names.some(file => {
			const key = approvalTargetKey(cwd, file);
			return key !== undefined && !key.includes("://") && touched(list, { path: key }) !== undefined;
		});
		return own ? [section.trimEnd()] : [];
	});
}

/** What the popup shows of the change. */
export async function changeText(event: ToolCallEvent, file: string): Promise<string> {
	const input = event.input as Record<string, unknown>;
	const { command, content, old_string: before, new_string: after } = input;
	if (typeof command === "string") return command;
	if (typeof input.input === "string") return input.input;
	const diff = async (from: string, to: string) => (await editDiffPreview(from, to, file, 256))?.diff;
	if (typeof before === "string" && typeof after === "string") {
		return (await diff(before, after)) || `${before}\n→\n${after}`;
	}
	if (typeof content !== "string") return formatApprovalArguments(input, { maxChars: Infinity }).join("\n");
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	if (!stat?.isFile() || stat.size > 256 * 1024) return content;
	return (await diff(await Bun.file(file).text(), content)) ?? content;
}

/** A save as the settings question shows it. */
const saveText = ({ path: setting, previous, value, shadowedBy }: CfgChangeRequest) =>
	[
		`Saves the setting ${setting}: ${previous} → ${value}`,
		...(shadowedBy ? [`Overridden by your ${shadowedBy}: the saved value won't take effect here.`] : []),
	].join("\n");

/** The agent's reason for a call, on one line so that it cannot pass for another line of the popup. */
export function reasonOf({ intent = "" }: ToolCallEvent): string {
	const reason = clip(sanitizeText(intent), maxReason);
	// The agent loop drops the last period of an intent.
	return !reason || /\p{P}$/u.test(reason) ? reason : `${reason}.`;
}

/** The same for a call that the agent sends again: its session, tool and input. */
export const callKey = (event: ToolCallEvent, ctx: Pick<ExtensionContext, "sessionManager">) =>
	Bun.hash(JSON.stringify([ctx.sessionManager.getSessionId(), event.toolName, event.input]));

/** The calls that went back for a reason, by {@link callKey}: each goes back once. */
const sentBack = new Set<number | bigint>();

/** Whether a call must go back with {@link giveReason}: its reason is too short, and it did not go back before. */
export function lacksReason(event: ToolCallEvent, ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	if (event.intent === undefined || reasonOf(event).split(" ").length >= minReasonWords) return false;
	const call = callKey(event, ctx);
	if (sentBack.has(call)) return false;
	sentBack.add(call);
	return true;
}

/**
 * Shows the person at the terminal what a call changes, whole, and why, and asks for a yes. "too long" when one
 * question cannot show it; "no reason" when the agent must first say why, see {@link giveReason}. Without a person the
 * answer is no.
 */
export async function askAboutChange(
	event: ToolCallEvent,
	ctx: Pick<ExtensionContext, "agent" | "sessionManager">,
	{
		wants,
		files,
		parts,
		change,
		allow,
	}: Record<"wants" | "change" | "allow", string> & Record<"files" | "parts", string[]>,
): Promise<"yes" | "no" | "too long" | "no reason"> {
	const reason = reasonOf(event);
	const text = sanitizeText(change);
	const own = [...new Set(parts.map(sanitizeText))];
	const long = text.length > maxGlance || text.trim().split("\n").length > 5;
	const title = [
		`${ctx.agent.kind === "main" ? "The agent" : `The started agent ${ctx.agent.id}`} wants to ${wants}`,
		`Why: ${reason || "the agent gave no reason"}`,
		...files.map(file => `File: ${displayPath(file)}`),
		`With: ${event.toolName}`,
		...(long && own.length ? ["This part changes it:", ...own, "All of it:"] : []),
		text,
	].join("\n");
	if (title.length > maxShown) return "too long";
	if (lacksReason(event, ctx)) return "no reason";
	// No comes first, so Enter alone does not allow it.
	return (await askUser(title, ["No", allow])) === allow ? "yes" : "no";
}

const agreed = new WeakMap<ToolCallEvent, string[]>();

/** The files of this call that the person already allowed as protected files, so that no other hook asks again. */
export const agreedFiles = (event: ToolCallEvent): readonly string[] => agreed.get(event) ?? [];

/** Asks the person at the terminal before an agent changes a file they listed. Without a yes the call is blocked. */
export function protectedFiles(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		// Left over when a call with this ID was allowed but never ran.
		takeAllowedSave(sessionId, event.toolCallId);
		const { on, settings } = shippedHook(agentDir, name);
		if (!on || (Array.isArray(settings.files) && !settings.files.length)) return;
		const targets = await targetsOf(event, ctx.cwd, agentDir);
		if (!targets.length) return;
		const list = listedFiles(agentDir, settings.files);
		const hits = targets.flatMap(target => {
			const file = touched(list, target);
			return file === undefined ? [] : [{ target, ...target, file }];
		});
		if (!hits.length) return;
		recordFired(agentDir, name);
		const files = [...new Set(hits.map(({ file }) => file))];
		const blocked = (why: string) => ({
			block: true,
			reason: `Blocked: the person protects ${files.join(", ")}, and ${why}`,
		});

		const input = event.input as Record<string, unknown>;
		const save = hits.find(hit => hit.save)?.save;
		if (save && event.toolName === "bash") {
			return blocked(
				"a shell command cannot save a setting there. Use the write tool with the same cfg:// address.",
			);
		}
		let request: CfgChangeRequest | undefined;
		if (save) {
			const current = findScopedSettings();
			if (!current || typeof input.content !== "string") return blocked("this save cannot be read.");
			try {
				request = cfgSaveRequest(save, input.content, current);
			} catch (error) {
				return blocked(`this save is not valid: ${errorMessage(error)}`);
			}
		}
		const found = typeof input.input === "string" ? editParts(input.input, ctx.cwd, list) : [];
		const answer = await askAboutChange(event, ctx, {
			wants: "change a file you protect",
			files,
			parts: [...hits.flatMap(({ part }) => part ?? []), ...found],
			change: request ? saveText(request) : await changeText(event, files[0]),
			allow: allowChange,
		});
		if (answer === "no reason") return { block: true, reason: giveReason };
		if (answer === "too long") {
			return blocked("this change is too long to show them in one question. Make it in smaller steps.");
		}
		if (answer === "no") {
			return blocked(
				"this change did not get their yes. Only the person at the terminal can allow it. Leave the file as it is, and tell them which change you wanted to make and why.",
			);
		}
		agreed.set(
			event,
			hits.map(({ target }) => targetPath(target)),
		);
		// They saw this save whole, so the settings question need not ask again.
		if (request) allowSaveOnce(sessionId, event.toolCallId, request.path, input.content as string);
		return;
	});
}
