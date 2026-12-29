import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import type { ExtensionAPI } from "../../extensibility/extensions/types";
import { readShellWord } from "../../tools/shell-tokenize";
import { type RunCommand, runCommands, skipOptions } from "./shell";
import { shippedHookOn } from "./shipped";
import { recordFired } from "./state";

const name = "ai-credit";
const tools = "claude|anthropic|openai|chatgpt|codex|gpt|gemini|copilot|devin[- ]ai|aider|trailcam";
const credit = new RegExp(
	`co-authored-by:[^\\n]*\\b(?:${tools}|cursor)|generated (?:with|by) \\[?(?:${tools})|noreply@anthropic\\.com`,
	"i",
);

const gitValued = ["-C", "-c", "--git-dir", "--work-tree"];
const gitMessages = ["commit", "commit-tree", "merge", "rebase", "cherry-pick", "am"];

/** Whether a command writes a commit message, or a pull request's title or body. */
function writesMessage({ name: tool, args }: RunCommand): boolean {
	if (tool === "git") return gitMessages.includes(skipOptions(args, gitValued)[0]);
	if (tool !== "gh") return false;
	const [group, ...rest] = skipOptions(args, ["-R", "--repo"]);
	if (group === "api") return rest.some(arg => /\bpulls\b|\bmerges?\b/.test(arg));
	return group === "pr" && ["create", "edit", "merge"].includes(skipOptions(rest, ["-R", "--repo"])[0]);
}

/** The files a command takes its message from. */
function messageFiles({ args }: RunCommand): string[] {
	return args.flatMap((arg, index) => {
		if (/^(?:-[A-Za-z]*F|--file|--body-file|--template|--input)$/.test(arg)) {
			// `gh api -F body=@file` names it inside a field.
			const value = args[index + 1] ?? "";
			return [value.replace(/^\w+=@/, "")];
		}
		const [, attached] = /^(?:-F|--(?:file|body-file|template|input)=)(.+)$/.exec(arg) ?? [];
		return attached ? [attached] : [];
	});
}

async function readMessage(file: string): Promise<string> {
	try {
		// Never opens a pipe or device: opening one can hang.
		return fs.statSync(file).isFile() ? await Bun.file(file).slice(0, 200_000).text() : "";
	} catch {
		// Not there yet: what the same command writes into it is in the command's own text.
		return "";
	}
}

/** The AI credit a shell command would put in a commit or pull request, from its own text or a file it names. */
export async function shellCredit(source: string, cwd: string): Promise<string | undefined> {
	if (!/\b(?:git|gh)\b/.test(source)) return undefined;
	const { commands } = await runCommands(source);
	if (!commands.some(writesMessage)) return undefined;
	const own = credit.exec(source);
	if (own) return own[0];
	const files: string[] = [];
	let dir = cwd;
	for (const command of commands) {
		const { name: tool, args } = command;
		const resolve = (file: string, from = dir) => path.resolve(from, expandTilde(file));
		if (tool === "cd") dir = resolve(args[0] ?? "~");
		else if (tool === "cat") files.push(...args.filter(arg => !arg.startsWith("-")).map(arg => resolve(arg)));
		else if (writesMessage(command)) {
			const inside = tool === "git" ? args.indexOf("-C") : -1;
			const from = inside === -1 ? dir : resolve(args[inside + 1] ?? "");
			files.push(...messageFiles(command).map(file => resolve(file, from)));
		}
	}
	for (const { index } of source.matchAll(/(?<!<)<(?![<(&])/g)) {
		const word = readShellWord(source.slice(index + 1));
		if (word && word !== "unterminated") files.push(path.resolve(dir, expandTilde(word.value)));
	}
	for (const file of new Set(files)) {
		const found = credit.exec(await readMessage(file));
		if (found) return found[0];
	}
	return undefined;
}

/** Blocks AI credit lines in commit messages and in pull request titles and bodies. */
export function aiCredit(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event, ctx) => {
		if (!shippedHookOn(agentDir, name)) return;
		const input = event.input as Record<string, unknown>;
		let found: string | undefined;
		if (event.toolName === "bash" && typeof input.command === "string") {
			const cwd = typeof input.cwd === "string" ? path.resolve(ctx.cwd, expandTilde(input.cwd)) : ctx.cwd;
			found = await shellCredit(input.command, cwd);
		} else if (event.toolName === "github" && (input.op === "pr_create" || input.op === "pr_update")) {
			found = credit.exec(`${input.title ?? ""}\n${input.body ?? ""}`)?.[0];
		} else if (event.toolName === "eval" && typeof input.code === "string" && /\bcommit\s*\(/.test(input.code)) {
			found = credit.exec(input.code)?.[0];
		}
		if (!found) return;
		recordFired(agentDir, name);
		return {
			block: true,
			reason: `Blocked: the commit or pull request text credits an AI tool (${found.slice(0, 80)}). Remove that line and try again. The person turns this check on and off with ${name} in /hooks.`,
		};
	});
}
