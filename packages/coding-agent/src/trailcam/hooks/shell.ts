import * as path from "node:path";
import { astMatch } from "@oh-my-pi/pi-natives";
import { isShellEnvironmentAssignment, lexShellCommand } from "../../tools/shell-tokenize";

/** Text only the shell can fill in: a variable, a command's output, or a {placeholder}. */
export const unreadable = /[$`]|\{[^}]*\}/;

/**
 * The commands in a shell source, each as its words without quotes. Heredoc text, comments and quoted prose are not
 * commands. `broken` when the source does not parse; the commands are then a guess.
 */
export async function parseShell(source: string): Promise<{ commands: string[][]; broken: boolean }> {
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
		broken: !!parseErrors?.length,
	};
}

/** `args` from the first word that is not an option. `valued` are the options whose value is the next word. */
export function skipOptions(args: string[], valued: readonly string[] = []): string[] {
	let index = 0;
	while (args[index]?.startsWith("-")) index += valued.includes(args[index]) ? 2 : 1;
	return args.slice(index);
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
