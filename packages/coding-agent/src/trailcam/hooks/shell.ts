import * as path from "node:path";
import { AstMatchStrictness, astMatch } from "@thesiclab/trailcam-natives";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { isShellEnvironmentAssignment, lexShellCommand, readShellWord } from "../../tools/shell-tokenize";
import { launchHome } from "../trust-store";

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
	/** Its words, with the variables filled in that are known. The files it writes are among them. */
	args: string[];
	/** The folder it runs in. */
	folder: string;
	/** The repositories that the source makes before it. */
	repositories: string[];
	/** The source itself holds the text it writes: `echo`, `printf`, a heredoc or a `<<<` string. */
	ownText: boolean;
	/** The source makes a link or has `..` in a path, so only the shell knows which files its paths name. */
	indirect: boolean;
}

/** Where a shell source starts. */
export interface ShellStart {
	cwd: string;
	env(): Record<string, string | undefined>;
}

/** The file or folder a shell word names, seen from `folder`. */
export const shellPath = (folder: string, word: string) => path.resolve(folder, expandTilde(word, launchHome));

/** Options that make sed and perl edit in place, also behind options that take no value, as in `-Ei` and `-0pi`. */
const inPlaceOption: Record<string, RegExp> = {
	sed: /^(?:-[bnErsuz]*i|--in-place(?:=|$))/,
	perl: /^-(?:0[xX][\da-fA-F]+)?[acfnpsStTuUwWXlC\d]*i/,
};

/** Options of git itself whose value is the next word. */
const gitValued = ["-C", "-c", "--git-dir", "--work-tree"];
/** Options of `git clone` and `git init` whose value is the next word. */
const repositoryValued =
	/^(?:-[bcoju]|--(?:branch|bundle-uri|config|depth|filter|initial-branch|jobs|object-format|origin|reference|reference-if-able|separate-git-dir|server-option|shallow-exclude|shallow-since|template|upload-pack))$/;

/** The words from the command itself on, without assignments and a redirection in front. */
function commandWords(words: string[]): string[] {
	const start = words.findIndex(
		(word, index) =>
			!isShellEnvironmentAssignment(word) && !word.startsWith(">") && !/^>>?$/.test(words[index - 1] ?? ""),
	);
	return start === -1 ? [] : words.slice(start);
}

/** The folder of the repository or worktree that `git clone`, `git init` or `git worktree add` makes. */
function newRepository(words: string[]): string | undefined {
	const [command, ...args] = commandWords(words);
	if (!command || path.posix.basename(command) !== "git") return undefined;
	const [verb, ...rest] = skipOptions(args, gitValued);
	if (verb === "worktree" && rest[0] === "add") return skipOptions(rest.slice(1), ["-b", "-B", "--reason"])[0];
	if (verb !== "clone" && verb !== "init") return undefined;
	const operands = rest.filter(
		(word, index) => !word.startsWith("-") && !repositoryValued.test(rest[index - 1] ?? ""),
	);
	if (verb === "init") return operands[0] ?? ".";
	const [from, to] = operands;
	return (
		to ??
		from
			?.replace(/\/*(?:\.git)?\/*$/, "")
			.split(/[/:]/)
			.pop()
	);
}

/** Whether a word has `..` in a path. */
export const goesUp = (word: string) => /(?:^|[/=])\.\.(?:\/|$)/.test(word);

/** Whether a command makes a link, also behind `sudo` or inside `bash -c`. */
function makesLink(words: string[]): boolean {
	if (words.some(word => /\bln\b/.test(word))) return true;
	return (
		words.some(word => path.posix.basename(word) === "cp") &&
		words.some(word => /^(?:-[a-zA-Z]*[sl]|--(?:symbolic-)?link$)/.test(word))
	);
}

/** Whether a command prints text that stands in the source. `line` is the source from the command to its line's end. */
function printsOwnText({ words, text }: { words: string[]; text: string }, line: string): boolean {
	const tool = path.posix.basename(commandWords(words)[0] ?? "");
	if (tool === "cat" || tool === "tee") return line.includes("<<");
	// `echo "exit $?"` reports on a command.
	if ((tool !== "echo" && tool !== "printf") || text.includes("$?")) return false;
	const literal = text
		.slice(text.indexOf(tool) + tool.length)
		.replace(/^(?:\s+-[neE]+(?=\s))+/, "")
		// What the shell fills in, and escapes such as `\n`.
		.replace(/\$\((?:[^()]|\([^()]*\))*\)|\$\{[^}]*\}|\$[\w?#@*!]+|`[^`]*`|\\[a-z\d]+/g, "");
	return /[\p{L}\p{N}]/u.test(tool === "printf" ? literal.replace(/%[-+ #\d.*]*[a-zA-Z]/g, "") : literal);
}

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
			const [verb, ...rest] = skipOptions(args, gitValued);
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

/**
 * What a shell source writes, as far as its own text says. With `start`, variables that the source sets or the
 * environment holds are filled in; a word that still has a `$` or a backtick cannot be read.
 */
export async function shellWrites(source: string, start?: ShellStart): Promise<ShellWrite[]> {
	const match = (selector: string, patterns: string[]) =>
		astMatch({
			source,
			lang: "bash",
			limit: source.length * patterns.length,
			patterns,
			selector,
			strictness: AstMatchStrictness.Signature,
		});
	// Parse first: heredoc text, comments, and quoted prose must not become command syntax.
	const [{ commands, sources }, redirects, assigned] = await Promise.all([
		parseShell(source),
		source.includes(">") ? match("file_redirect", ["echo >$$$", "echo 2>$$$"]) : undefined,
		start && source.includes("=") ? match("variable_assignment", ["A=$B", "A="]) : undefined,
	]);
	const bytes = Buffer.from(source);
	const steps = commands.map((words, index) => {
		const { text, at } = sources[index];
		return { text, at, end: at + Buffer.byteLength(text), words, write: writeOf(words) };
	});
	const outer = steps.filter(step => !steps.some(other => other.at < step.at && step.at < other.end));
	const ownText = (at: number) => {
		const from = outer.findLast(step => step.at <= at);
		return !!from && printsOwnText(from, bytes.toString("utf8", from.at).split("\n", 1)[0]);
	};
	for (const { text, byteStart } of redirects?.matches ?? []) {
		const operator = /^(?:\d+|&)?(?:>>?|>\|)(?:[|&])?/.exec(text);
		const target = operator && readShellWord(text.slice(operator[0].length));
		if (!target || target === "unterminated") continue;
		// `2>&1` and `>&-` name no file.
		if (operator[0].endsWith("&") && /^(?:\d+|-)$/.test(target.value)) continue;
		steps.push({ text, at: byteStart, end: byteStart, words: [], write: { tool: ">", args: [target.value] } });
	}
	const values = (assigned?.matches ?? []).flatMap(({ text, byteStart: at }) => {
		const [head, name, adds] = /^(\w+)(\+?)=/.exec(text) ?? [];
		// `A=1 command` sets it for that command only, after its words are filled in.
		if (
			!head ||
			steps.some(step => step.at <= at && at < step.end && isShellEnvironmentAssignment(step.words[0] ?? ""))
		)
			return [];
		const word = readShellWord(text.slice(head.length));
		const list = text.startsWith("(", head.length) || word === "unterminated";
		return [{ at, name, adds: !!adds, value: list ? "$()" : typeof word === "object" ? word.value : "" }];
	});
	const moves: { at: number; to: string }[] = [];
	const scoped = values.length > 0 || commands.some(([name]) => name === "cd" || name === "pushd");
	const subshells = scoped ? await subshellRanges(source) : [];
	// A subshell keeps its folder and its variables to itself.
	const reaches = (from: number, at: number) =>
		from < at && subshells.every(({ byteStart, byteEnd }) => from < byteStart || from >= byteEnd || at < byteEnd);
	const folderAt = (at: number) =>
		moves
			.filter(move => reaches(move.at, at))
			.reduce((folder, move) => shellPath(folder, move.to), start?.cwd ?? "/");
	const loops = new Set(Array.from(source.matchAll(/\b(?:for|select)\s+(\w+)/g), ([, name]) => name));
	const known: { at: number; name: string; value: string }[] = [];
	const valueAt = (name: string, at: number) =>
		loops.has(name)
			? undefined
			: (known.findLast(item => item.name === name && reaches(item.at, at))?.value ??
				(name === "PWD" ? folderAt(at) : name === "HOME" ? launchHome : start?.env()[name]));
	const fill = (word: string, at: number) =>
		start
			? word.replace(
					/\$\(pwd\)|\$(?:(\w+)|\{(\w+)\})/g,
					(all, bare, braced) => valueAt(bare ?? braced ?? "PWD", at) ?? all,
				)
			: word;

	const found: Omit<ShellWrite, "indirect">[] = [];
	const repositories: string[] = [];
	let indirect = false;
	for (const event of [...steps, ...values].sort((a, b) => a.at - b.at)) {
		const { at } = event;
		if ("name" in event) {
			const before = event.adds ? (valueAt(event.name, at) ?? "$()") : "";
			const value = before + fill(event.value, at);
			known.push({ at, name: event.name, value });
			indirect ||= goesUp(value);
			continue;
		}
		const { words, write, text } = event;
		const filled = [...words, ...(write?.args ?? [])].map(word => fill(word, at));
		indirect ||= makesLink(filled) || filled.some(goesUp);
		if (words[0] === "cd" || words[0] === "pushd")
			moves.push({ at, to: fill(skipOptions(words.slice(1))[0] ?? "~", at) });
		const inside = words.indexOf("-C");
		const isGit = write?.tool === "git" || path.posix.basename(commandWords(words)[0] ?? "") === "git";
		const folder =
			isGit && inside !== -1 ? shellPath(folderAt(at), fill(words[inside + 1] ?? ".", at)) : folderAt(at);
		const repository = newRepository(words);
		if (repository) repositories.push(shellPath(folder, fill(repository, at)));
		if (!write) continue;
		const own = write.tool === ">" ? ownText(at) : write.tool === "tee" && (ownText(at) || ownText(at - 1));
		const args = write.args.map(arg => fill(arg, at));
		found.push({ tool: write.tool, args, text, folder, repositories: [...repositories], ownText: own });
	}
	return found.map(write => ({ ...write, indirect }));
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
