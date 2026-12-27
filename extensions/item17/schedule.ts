import * as path from "node:path";

export const installedReason =
	"This is an installed Item 17 file or live config. Changes go through an installer, not hand edits.";

interface Word {
	text: string;
	quoted: boolean;
}

interface Clause {
	words: Word[];
	redirects: { target: string; writes: boolean; hereString: boolean; quoted: boolean }[];
	end: string;
}

// This is an input check for recognizable commands, not a shell interpreter. Keep quotes as word
// boundaries, and discard here-documents before looking at any executable words or file operands.
const lexeme =
	/[ \t]+|\n|#[^\n]*|(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)|&>>?|&&|\|[|&]|[;&|()]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^ \t\n;&|()<>"'\\])+/gy;
const wordPart = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;
const redirect = /^(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)$|^&>>?$/;

function clauses(script: string): Clause[] {
	const out: Clause[] = [];
	const heredocs: { delimiter: string; tabs: boolean }[] = [];
	const tokens = new RegExp(lexeme);
	let words: Word[] = [];
	let redirects: Clause["redirects"] = [];
	let pending = "";
	const flush = (end: string) => {
		if (words.length || redirects.length) out.push({ words, redirects, end });
		words = [];
		redirects = [];
		pending = "";
	};
	for (let at = 0; at < script.length;) {
		tokens.lastIndex = at;
		const raw = tokens.exec(script)?.[0];
		if (!raw) break; // Incomplete quoting is not an executable command.
		at = tokens.lastIndex;
		if (raw[0] === "#" || /^[ \t]/.test(raw) || raw === "\\\n") continue;
		if (/^(?:\n|;|&&?|\|[|&]?|[()])$/.test(raw)) {
			flush(raw);
			if (raw === "\n") {
				for (const { delimiter, tabs } of heredocs) {
					while (at < script.length) {
						const next = script.indexOf("\n", at);
						const end = next === -1 ? script.length : next;
						const line = script.slice(at, end);
						at = next === -1 ? end : end + 1;
						if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
					}
				}
				heredocs.length = 0;
			}
			continue;
		}
		if (redirect.test(raw)) {
			pending = raw.replace(/^\d+/, "");
			continue;
		}
		const word = {
			text: raw.replace(
				wordPart,
				(_match, single, double, escaped) =>
					single ??
					double?.replace(/\\(["\\$`\n])/g, (_escape: string, char: string) => (char === "\n" ? "" : char)) ??
					(escaped === "\n" ? "" : escaped),
			),
			quoted: /['"]/.test(raw),
		};
		if (pending === "<<" || pending === "<<-") heredocs.push({ delimiter: word.text, tabs: pending === "<<-" });
		else if (pending) {
			const descriptor = pending.endsWith("&") && /^(?:\d+|-)$/.test(word.text);
			if (!descriptor)
				redirects.push({
					target: word.text,
					writes: pending.includes(">"),
					hereString: pending === "<<<",
					quoted: word.quoted,
				});
		} else words.push(word);
		pending = "";
	}
	flush("");
	return out;
}

export interface ShellCommand {
	name: string;
	args: Word[];
	words: Word[];
	redirects: Clause["redirects"];
	cwd: string;
}

// Options with separate operands must not be mistaken for a command or a write target.
function operands(args: readonly Word[], takesValue: string[] = []): string[] {
	const result: string[] = [];
	let options = true;
	for (let i = 0; i < args.length; i++) {
		const { text } = args[i];
		if (options && text === "--") options = false;
		else if (options && text.startsWith("-") && text !== "-") {
			if (takesValue.includes(text)) i++;
		} else result.push(text);
	}
	return result;
}

const tmuxSession = ["-c", "-e", "-f", "-F", "-n", "-s", "-ds", "-t", "-x", "-y"];
// Commands that start another command, with their options that take a separate operand.
const wrapperValues: Record<string, string[]> = {
	command: [],
	exec: ["-a"],
	env: ["-u", "--unset", "-C", "--chdir"],
	nohup: [],
	sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-C", "-D", "-R", "-p"],
	setsid: [],
	daemonize: ["-c", "-e", "-E", "-o", "-p", "-l", "-u"],
	"start-stop-daemon": ["-p", "--pidfile", "-d", "--chdir", "-c", "--chuid"],
	screen: ["-S", "-dmS", "-c", "-e", "-h", "-p", "-r", "-s", "-t", "-T"],
	"systemd-run": [
		"-u",
		"--unit",
		"-p",
		"--property",
		"-E",
		"--setenv",
		"--slice",
		"--description",
		"--working-directory",
		"--on-active",
		"--on-boot",
		"--on-startup",
		"--on-unit-active",
		"--on-unit-inactive",
		"--on-calendar",
	],
	tmux: ["-L", "-S", "-f"],
	// The tmux subcommand that starts a command.
	new: tmuxSession,
	"new-session": tmuxSession,
};
const control: Record<string, true> = {
	if: true,
	then: true,
	elif: true,
	else: true,
	do: true,
	while: true,
	until: true,
	"!": true,
	"{": true,
	time: true,
};
const assignment = /^[a-z_][a-z_0-9]*\+?=/i;

function* shellCommands(script: string, cwd: string, home: string, depth = 0): Generator<ShellCommand> {
	const parts = clauses(script);
	for (let i = 0; i < parts.length; i++) {
		const { words, redirects, end } = parts[i];
		let j = 0;
		let name = "";
		while (j < words.length) {
			const { text } = words[j++];
			if (assignment.test(text) || Object.hasOwn(control, text)) continue;
			name = path.basename(text);
			if (!Object.hasOwn(wrapperValues, name)) break;
			// `command -v` / `command -V` query rather than invoke their operands.
			if (name === "command" && /^-[vV]/.test(words[j]?.text ?? "")) break;
			while (j < words.length && words[j].text.startsWith("-")) {
				const flag = words[j++].text;
				if (flag === "--") break;
				if (wrapperValues[name].includes(flag)) j++;
			}
			name = "";
		}
		const args = words.slice(j);
		yield { name, args, words, redirects, cwd };
		if (name === "cd" && args.length === 1 && (end === ";" || end === "&&" || end === "\n")) {
			cwd = absoluteTarget(args[0].text, cwd, home);
		}
		if (depth < 8 && /^(?:bash|sh|dash|zsh|ksh)$/.test(name)) {
			const option = args.findIndex(({ text }) => /^-[a-z]*c[a-z]*$/i.test(text));
			if (option !== -1 && args[option + 1]) yield* shellCommands(args[option + 1].text, cwd, home, depth + 1);
		} else if (depth < 8 && name && /\s/.test(words[j - 1].text)) {
			// tmux takes a whole script as one word.
			yield* shellCommands(words[j - 1].text, cwd, home, depth + 1);
		}
	}
}

function absoluteTarget(target: string, cwd: string, home: string): string {
	return path.resolve(
		cwd,
		target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home),
	);
}

export function absolutePath(value: unknown): value is string {
	return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

export function validInstalledPath(value: unknown): value is string {
	if (!absolutePath(value)) return false;
	const { dir, base } = path.parse(value);
	return !dir.includes("*") && (base === "**" ? value.endsWith("/**") : !base.includes("**"));
}

export function installedMatcher(entries: readonly string[], required: readonly string[]): (target: string) => boolean {
	const files = new Set(required);
	const trees: string[] = [];
	const globs: RegExp[] = [];
	for (const entry of entries) {
		const normalized = path.resolve(entry);
		if (normalized.endsWith("/**")) trees.push(path.dirname(normalized));
		else if (normalized.includes("*"))
			globs.push(
				new RegExp(
					`^${normalized
						.split("*")
						.map(part => RegExp.escape(part))
						.join("[^/]*")}$`,
				),
			);
		else files.add(normalized);
	}
	return target =>
		files.has(target) ||
		trees.some(tree => target === tree || target.startsWith(tree === "/" ? tree : tree + "/")) ||
		globs.some(glob => glob.test(target));
}

export interface TokenInspector {
	commandReason(command: ShellCommand): string | undefined;
	fileReason(file: string): string | undefined;
}

export function localToolReason({
	name,
	input,
	approvalTargets,
	cwd,
	home,
	installed,
	inspectToken,
}: {
	name: string;
	input: Record<string, unknown>;
	approvalTargets?: readonly string[];
	cwd: string;
	home: string;
	installed: (target: string) => boolean;
	inspectToken: TokenInspector;
}): string | undefined {
	let changesInstalled = false;
	if (name === "Write" || name === "Edit") {
		const targets =
			typeof input.path === "string" ? [...(approvalTargets ?? []), input.path] : (approvalTargets ?? []);
		for (const target of targets) {
			if (target.includes("://")) continue;
			const file = absoluteTarget(target, cwd, home);
			changesInstalled ||= installed(file);
		}
	} else if (name === "Bash" && typeof input.command === "string") {
		for (const command of shellCommands(input.command, cwd, home)) {
			const tokenReason = inspectToken.commandReason(command);
			if (tokenReason) return tokenReason;
			for (const target of shellWriteTargets(command)) {
				const file = absoluteTarget(target, command.cwd, home);
				const reason = inspectToken.fileReason(file);
				if (reason) return reason;
				changesInstalled ||= installed(file);
			}
		}
	}
	return changesInstalled ? installedReason : undefined;
}

const replacements: Record<string, true> = { cp: true, mv: true, install: true, ln: true, rsync: true };

function* shellWriteTargets({ name, args, redirects }: ShellCommand): Generator<string> {
	for (const { target, writes } of redirects) if (writes) yield target;
	if (name === "tee") yield* operands(args, ["--output-error"]);
	else if (Object.hasOwn(replacements, name)) {
		let directory: string | undefined;
		for (let i = 0; i < args.length; i++) {
			const { text } = args[i];
			if (text === "--") break;
			if (text === "-t" || text === "--target-directory") directory = args[++i]?.text;
			else if (text.startsWith("--target-directory=")) directory = text.slice("--target-directory=".length);
			else if (text.startsWith("-t") && text.length > 2) directory = text.slice(2);
		}
		const files = operands(args, [
			"-t",
			"--target-directory",
			"-S",
			"--suffix",
			"-m",
			"--mode",
			"-o",
			"--owner",
			"-g",
			"--group",
		]);
		const implicitDirectory = directory === undefined && name === "ln" && files.length === 1;
		const target = directory ?? (implicitDirectory ? "." : files.pop());
		if (target !== undefined) {
			if (!implicitDirectory) yield target;
			for (const file of files) yield path.join(target, path.basename(file));
		}
		if (name === "mv") yield* files;
	} else yield* otherWriteOperands(name, args);
}

function* otherWriteOperands(name: string, args: readonly Word[]): Generator<string> {
	switch (name) {
		case "rm":
			yield* operands(args);
			break;
		case "truncate":
			yield* operands(args, ["-s", "--size", "-r", "--reference"]);
			break;
		case "chmod":
		case "chown": {
			const files = operands(args, ["--reference", "--from"]);
			if (!args.some(({ text }) => /^--reference(?:=|$)/.test(text))) files.shift();
			yield* files;
			break;
		}
		case "sed":
		case "perl": {
			if (!args.some(({ text }) => /^-[a-z]*i|^--in-place(?:=|$)/.test(text))) break;
			const files = operands(args, [
				"-e",
				"--expression",
				"-f",
				"--file",
				"-pe",
				"-ne",
				"-pie",
				"-nie",
				"-pei",
				"-nei",
			]);
			if (!args.some(({ text }) => /^--(?:expression|file)(?:=|$)|^-[a-z]*e|^-f/.test(text))) files.shift();
			yield* files;
			break;
		}
		case "dd":
			for (const { text } of args) if (text.startsWith("of=")) yield text.slice(3);
			break;
	}
}
