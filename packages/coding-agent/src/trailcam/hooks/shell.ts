import * as path from "node:path";
import { AstMatchStrictness, astMatch } from "@oh-my-pi/pi-natives";
import { isShellEnvironmentAssignment, lexShellCommand, readShellWord } from "../../tools/shell-tokenize";

/** Text only the shell can fill in: a variable, a command's output, or a {placeholder}. */
export const unreadable = /[$`]|\{[^}]*\}/;

/**
 * The commands in a shell source, each as its words without quotes. Heredoc text, comments and quoted prose are not
 * commands. `sources` has each as written and where it begins. `broken` when the source does not parse; the commands are then a guess.
 */
export async function parseShell(source: string): Promise<{
	commands: string[][];
	sources: { text: string; at: number }[];
	broken: boolean;
}> {
	const { matches, parseErrors } = await astMatch({
		source,
		lang: "bash",
		patterns: ["$COMMAND"],
		selector: "command",
		limit: source.length,
	});
	return {
		commands: matches.map(({ text }) =>
			lexShellCommand(text.replaceAll("\\\n", "")).flatMap(token => (token.kind === "word" ? [token.value] : [])),
		),
		sources: matches.map(({ text, byteStart }) => ({ text, at: byteStart })),
		broken: !!parseErrors?.length,
	};
}

/** `args` from the first word that is not an option. `valued` are the options whose value is the next word. */
export function skipOptions(args: string[], valued: readonly string[] = []): string[] {
	let index = 0;
	while (args[index]?.startsWith("-")) index += valued.includes(args[index]) ? 2 : 1;
	return args.slice(index);
}

/** A command that writes files, or a redirection, whose tool is `>`. */
export interface ShellWrite {
	tool: string;
	/** As written. */
	text: string;
	/** Its words. The files it writes are among them. */
	args: string[];
	/** The folders the shell changed to before it, in order. */
	folders: string[];
}

/** Options that make sed and perl edit in place, also behind options that take no value, as in `-Ei` and `-0pi`. */
const inPlaceOption: Record<string, RegExp> = {
	sed: /^(?:-[bnErsuz]*i|--in-place(?:=|$))/,
	perl: /^-(?:0[xX][\da-fA-F]+)?[acfnpsStTuUwWXlC\d]*i/,
};

function writeOf(words: string[]): Pick<ShellWrite, "tool" | "args"> | undefined {
	let index = 0;
	while (index < words.length && isShellEnvironmentAssignment(words[index])) index++;
	if (words[index] === "command") index++;
	const command = words[index++];
	if (!command) return undefined;
	const tool = path.posix.basename(command);
	const args = words.slice(index);
	switch (tool) {
		case "tee":
		case "cp":
		case "mv":
		case "install":
		case "ln":
		case "rsync":
		case "truncate":
		case "rm":
			return { tool, args };
		case "dd":
			return { tool, args: args.flatMap(arg => (arg.startsWith("of=") ? [arg.slice(3)] : [])) };
		case "sed":
		case "perl": {
			const end = args.indexOf("--");
			const inPlace = args.some((arg, i) => (end === -1 || i < end) && inPlaceOption[tool].test(arg));
			return inPlace ? { tool, args } : undefined;
		}
		case "git": {
			const [verb, ...rest] = skipOptions(args, ["-C", "-c", "--git-dir", "--work-tree"]);
			return verb === "mv" || verb === "checkout" || verb === "restore" ? { tool, args: rest } : undefined;
		}
		case "trailcam": {
			if (args[0] !== "config") return undefined;
			const [action] = skipOptions(args.slice(1), ["--scope", "--config"]);
			// Writes config.yml, which it does not name.
			return action === "set" || action === "reset" ? { tool, args: [] } : undefined;
		}
		default:
			return undefined;
	}
}

async function subshellRanges(source: string): Promise<{ byteStart: number; byteEnd: number }[]> {
	if (!source.includes("(")) return [];
	const match = (selector: string, patterns: string[]) =>
		astMatch({ source, lang: "bash", limit: source.length * patterns.length, selector, patterns });
	const found = await Promise.all([
		match("subshell", ["($A)", "($$$A)"]),
		match("command_substitution", ["echo $($A)", "echo $($$$A)"]),
	]);
	return found.flatMap(({ matches }) => matches);
}

/** What a shell source writes, as far as its own text says. */
export async function shellWrites(source: string): Promise<ShellWrite[]> {
	// Parse first: heredoc text, comments, and quoted prose must not become command syntax.
	const [{ commands, sources }, redirects] = await Promise.all([
		parseShell(source),
		source.includes(">")
			? astMatch({
					source,
					lang: "bash",
					limit: source.length,
					patterns: ["echo >$$$", "echo 2>$$$"],
					selector: "file_redirect",
					strictness: AstMatchStrictness.Signature,
				})
			: undefined,
	]);
	const steps = commands.map((words, index) => ({ ...sources[index], words, write: writeOf(words) }));
	for (const { text, byteStart } of redirects?.matches ?? []) {
		const operator = /^(?:\d+|&)?(?:>>?|>\|)(?:[|&])?/.exec(text);
		const target = operator && readShellWord(text.slice(operator[0].length));
		if (!target || target === "unterminated") continue;
		// `2>&1` and `>&-` name no file.
		if (operator[0].endsWith("&") && /^(?:\d+|-)$/.test(target.value)) continue;
		steps.push({ text, at: byteStart, words: [], write: { tool: ">", args: [target.value] } });
	}
	const found: ShellWrite[] = [];
	const moves: { at: number; to: string }[] = [];
	const subshells = commands.some(([name]) => name === "cd" || name === "pushd") ? await subshellRanges(source) : [];
	for (const { text, at, words, write } of steps.sort((a, b) => a.at - b.at)) {
		if (words[0] === "cd" || words[0] === "pushd") moves.push({ at, to: skipOptions(words.slice(1))[0] ?? "~" });
		if (!write) continue;
		// A subshell keeps its folder to itself.
		const reaches = (from: number) =>
			subshells.every(({ byteStart, byteEnd }) => from < byteStart || from >= byteEnd || at < byteEnd);
		const folders = moves.filter(move => reaches(move.at)).map(move => move.to);
		const inside = write.tool === "git" ? words.indexOf("-C") : -1;
		found.push({ ...write, text, folders: inside === -1 ? folders : [...folders, words[inside + 1] ?? "."] });
	}
	return found;
}

export interface RunCommand {
	name: string;
	args: string[];
}

const programs = ["gh", "git", "curl", "wget", "cat", "cd", "eval", "ssh", "su", "trailcam"];
const shell = /^(?:ba|z|da|k)?sh$/;
/** Programs that run the command in their arguments. */
const runners = "sudo doas env xargs nohup time command exec builtin coproc nice setsid timeout find".split(" ");
const sshValued = [..."BbcDEeFIiJLlmOopQRSWw"].map(letter => `-${letter}`);

/** What a command's words run: the command itself, or what follows `sudo`, `env`, `xargs` and the like. */
function unwrap(words: string[]): RunCommand[] {
	const start = words.findIndex(word => !isShellEnvironmentAssignment(word));
	if (start === -1) return [];
	const at = (index: number) => ({ name: path.posix.basename(words[index]), args: words.slice(index + 1) });
	const first = at(start);
	if (!runners.includes(first.name)) return [first];
	// A runner's options can take values, as in `sudo -u git gh`, so every program known here may be the one it runs.
	const found: RunCommand[] = [];
	for (let index = start + 1; index < words.length; index++) {
		const command = at(index);
		if (shell.test(command.name) || programs.includes(command.name)) found.push(command);
	}
	if (found.length) return found;
	const variable = words.findIndex((word, index) => index > start && unreadable.test(word));
	return [variable === -1 ? first : at(variable)];
}

/**
 * Every command `source` runs, those inside `bash -c`, `eval` and `ssh` included. `hidden` when it also runs
 * something that cannot be read here: a source that does not parse, a shell fed from a pipe, or `$COMMAND`.
 */
export async function runCommands(source: string): Promise<{ commands: RunCommand[]; hidden: boolean }> {
	const parsed = await parseShell(source);
	const found: RunCommand[] = [];
	let hidden = parsed.broken;
	for (const command of parsed.commands.flatMap(unwrap)) {
		const { name, args } = command;
		let inner: string | undefined;
		if (shell.test(name) || name === "su") {
			const option = args.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg));
			if (option !== -1) inner = skipOptions(args.slice(option + 1))[0];
			// Without a script file it reads its commands from a pipe, a heredoc or a <<< string.
			else if (/^(?:<|$)/.test(skipOptions(args)[0] ?? "")) hidden = true;
		} else if (name === "eval") inner = args.join(" ");
		else if (name === "ssh") {
			inner = skipOptions(args, sshValued).slice(1).join(" ");
			// Without a command it reads them from standard input.
			if (!inner) hidden = true;
		} else {
			if (unreadable.test(name)) hidden = true;
			found.push(command);
		}
		if (!inner) continue;
		const nested = await runCommands(inner);
		found.push(...nested.commands);
		hidden ||= nested.hidden;
	}
	return { commands: found, hidden };
}
