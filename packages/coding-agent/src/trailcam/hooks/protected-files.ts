import * as fs from "node:fs";
import * as path from "node:path";
import { editDiffPreview } from "@oh-my-pi/pi-natives";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { MAIN_CONFIG_FILENAMES, pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import type { ExtensionAPI, ToolCallEvent } from "../../extensibility/extensions/types";
import { parseCfgUrl } from "../../internal-urls/cfg-url";
import { formatApprovalArguments, truncateForPrompt } from "../../tools/approval";
import { approvalCacheKeyForPath } from "../../tools/approval-cache";
import { resolveToCwd } from "../../tools/path-utils";
import { displayPath, launchHome } from "../trust-store";
import { askUser } from "./ask";
import { type ShellWrite, shellWrites } from "./shell";
import { shippedHook } from "./shipped";
import { recordFired } from "./state";

const name = "protected-files";
const allow = "Allow this one change";

const wildcard = /[*?[{]/;
const slashes = (file: string) => (path.sep === "\\" ? file.replaceAll("\\", "/") : file);

/** A path with its links resolved. In a pattern, those before its first wildcard. */
function realPath(file: string): string {
	const at = file.search(wildcard);
	if (at === -1) return approvalCacheKeyForPath(file);
	const folder = path.dirname(`${file.slice(0, at)}x`);
	return path.join(approvalCacheKeyForPath(folder), path.relative(folder, file));
}

interface Listed {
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

interface Target {
	path: string;
	/** The change reaches everything below the path. */
	deep?: boolean;
	/** The path can hold wildcards. */
	pattern?: boolean;
}

/** The listed file a change of `target` touches. */
function touched(list: readonly Listed[], target: Target): string | undefined {
	const file = target.pattern ? realPath(target.path) : approvalCacheKeyForPath(target.path);
	const pattern =
		target.pattern && wildcard.test(file) ? new Bun.Glob(slashes(file) + (target.deep ? "{,/**}" : "")) : undefined;
	for (const { path: listed, glob } of list) {
		if (pathIsWithinLexical(listed, file) || glob?.match(slashes(file))) return file;
		if ((target.deep && pathIsWithinLexical(file, listed)) || pattern?.match(slashes(listed))) return listed;
	}
	return undefined;
}

/** Options whose value is the next word. */
const valued: Record<string, RegExp> = {
	sed: /^(?:-[A-Za-z]*[efl]|--(?:expression|file|line-length))$/,
	perl: /^-[A-Za-z0-9.]*[eE]$/,
	truncate: /^(?:-[a-z]*[sr]|--(?:size|reference))$/,
	install: /^(?:-[A-Za-z]*[mogS]|--(?:mode|owner|group|suffix))$/,
};

/** The files a command writes or removes, not those it only reads. */
function writtenFiles({ tool, args, folders }: ShellWrite, cwd: string): Target[] {
	const resolve = (from: string, word: string) =>
		path.resolve(from, expandTilde(word.replace(/^\$(?:HOME(?!\w)|\{HOME\})/, "~"), launchHome));
	const folder = folders.reduce(resolve, cwd);
	const target = (word: string, deep = false): Target => ({ path: resolve(folder, word), deep, pattern: true });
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
			return operands.map(word => target(word, true));
		case "rm":
			return operands.map(word => target(word, true));
		case "cp":
		case "mv":
		case "install":
		case "ln":
		case "rsync": {
			const to = target(into ?? (operands.length > 1 ? operands.pop()! : "."));
			const isFolder = fs.statSync(to.path, { throwIfNoEntry: false })?.isDirectory();
			// rsync copies what is in `folder/`, not the folder. A copied folder can replace files deeper down.
			const inside = (word: string) =>
				target(path.join(to.path, tool === "rsync" && word.endsWith("/") ? "." : path.basename(word)), true);
			return [
				...(isFolder ? operands.map(inside) : [to]),
				...(tool === "mv" ? operands.map(word => target(word, true)) : []),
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

async function targetsOf(event: ToolCallEvent, cwd: string, agentDir: string): Promise<Target[]> {
	const tool = event.toolName.toLowerCase();
	const input = event.input as Record<string, unknown>;
	let targets: Target[] = [];
	if (tool === "bash" && typeof input.command === "string") {
		const folder = typeof input.cwd === "string" ? path.resolve(cwd, expandTilde(input.cwd, launchHome)) : cwd;
		for (const write of await shellWrites(input.command)) {
			const saves = write.tool === "trailcam" || write.args.some(arg => parseCfgUrl(arg)?.save);
			targets.push(...(saves ? [{ path: configFile(agentDir) }] : writtenFiles(write, folder)));
		}
		return targets;
	}
	const named = (value: unknown) =>
		(Array.isArray(value) ? value : [value]).filter(
			(item): item is string => typeof item === "string" && item.trim() !== "",
		);
	if (tool === "ast_edit") {
		targets = named(input.paths).map(file => ({ path: file, deep: true, pattern: true }));
	} else if (tool === "write" || tool === "edit") {
		const files = event.getApprovalTargets?.() ?? [...named(input.path), ...named(input.paths)];
		targets = files.flatMap(file => {
			if (tool === "edit" || file.includes("://")) return [{ path: file }];
			// `data.db:table:key` and `files.zip:member` change the file before the colon.
			return file.split(":").map((_, index, parts) => ({ path: parts.slice(0, index + 1).join(":") }));
		});
	}
	return targets.flatMap(target => {
		if (parseCfgUrl(target.path)?.save) return [{ path: configFile(agentDir) }];
		// Other addresses do not say which file they are.
		if (/^(?!file:)[a-z][a-z\d+.-]*:\/\//i.test(target.path)) return [];
		return [{ ...target, path: resolveToCwd(target.path, cwd) }];
	});
}

/** What the popup shows of the change. */
async function changeText(event: ToolCallEvent, file: string): Promise<string> {
	const input = event.input as Record<string, unknown>;
	const { command, content, old_string: before, new_string: after } = input;
	if (typeof command === "string") return command;
	if (typeof input.input === "string") return input.input;
	const diff = async (from: string, to: string) => (await editDiffPreview(from, to, file, 256))?.diff;
	if (typeof before === "string" && typeof after === "string") {
		return (await diff(before, after)) || `${before}\n→\n${after}`;
	}
	if (typeof content !== "string") return formatApprovalArguments(input).join("\n");
	if (typeof input.path === "string" && input.path.includes("://")) return `${input.path} = ${content}`;
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	if (!stat?.isFile() || stat.size > 256 * 1024) return content;
	return (await diff(await Bun.file(file).text(), content)) ?? content;
}

/** Asks the person at the terminal before an agent changes a file they listed. Without a yes the call is blocked. */
export function protectedFiles(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event, ctx) => {
		const { on, settings } = shippedHook(agentDir, name);
		if (!on || (Array.isArray(settings.files) && !settings.files.length)) return;
		const targets = await targetsOf(event, ctx.cwd, agentDir);
		if (!targets.length) return;
		const list = listedFiles(agentDir, settings.files);
		const files = [...new Set(targets.flatMap(target => touched(list, target) ?? []))];
		if (!files.length) return;
		recordFired(agentDir, name);
		const title = [
			`${ctx.agent.kind === "main" ? "The agent" : `The started agent ${ctx.agent.id}`} wants to change a file you protect`,
			...files.map(file => `File: ${displayPath(file)}`),
			`With: ${event.toolName}`,
			truncateForPrompt(sanitizeText(await changeText(event, files[0]))),
		].join("\n");
		// No comes first, so Enter alone does not allow it.
		if ((await askUser(title, ["No", allow])) === allow) return;
		return {
			block: true,
			reason: `Blocked: the person protects ${files.join(", ")}, and this change did not get their yes. Only the person at the terminal can allow it. Leave the file as it is, and tell them which change you wanted to make and why.`,
		};
	});
}
