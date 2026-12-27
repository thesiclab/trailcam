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
	/** Text from here-documents and here-strings. */
	input: string[];
	/** Index of the first clause piped into this one, or its own index. */
	from: number;
	end: string;
}

const opens = /^(?:while|until|for|if|\{)$/;
const closes = /^(?:done|fi|\})$/;

// This is an input check for recognizable commands, not a shell interpreter. Keep quotes as word
// boundaries, and keep here-documents apart from the executable words and file operands.
const lexeme =
	/[ \t]+|\n|#[^\n]*|(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)|&>>?|&&|\|[|&]|[;&|()]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^ \t\n;&|()<>"'\\])+/gy;
const wordPart = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;
const redirect = /^(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)$|^&>>?$/;

function clauses(script: string): Clause[] {
	const out: Clause[] = [];
	const heredocs: { delimiter: string; tabs: boolean; input: string[] }[] = [];
	const groups: number[] = [];
	const tokens = new RegExp(lexeme);
	let words: Word[] = [];
	let redirects: Clause["redirects"] = [];
	let input: string[] = [];
	let pending = "";
	let closed: number | undefined;
	let feed: number | undefined;
	const flush = (end: string) => {
		for (const { text } of words) {
			if (opens.test(text)) groups.push(out.length);
			else if (closes.test(text)) closed = groups.pop();
			if (!Object.hasOwn(control, text)) break;
		}
		if (words.length || redirects.length || input.length) {
			out.push({ words, redirects, input, from: feed ?? out.length, end });
			feed = undefined;
		}
		if (end === "(") groups.push(out.length);
		if (end === ")") closed = groups.pop();
		else {
			if (end === "|" || end === "|&") feed = out[closed ?? out.length - 1]?.from;
			closed = undefined;
		}
		words = [];
		redirects = [];
		input = [];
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
				for (const { delimiter, tabs, input } of heredocs) {
					while (at < script.length) {
						const next = script.indexOf("\n", at);
						const end = next === -1 ? script.length : next;
						const raw = script.slice(at, end);
						const line = tabs ? raw.replace(/^\t+/, "") : raw;
						at = next === -1 ? end : end + 1;
						if (line === delimiter) break;
						input.push(line);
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
		if (pending === "<<" || pending === "<<-")
			heredocs.push({ delimiter: word.text, tabs: pending === "<<-", input });
		else if (pending) {
			if (pending === "<<<") input.push(word.text);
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

const tmuxSession = ["-c", "-e", "-f", "-F", "-n", "-s", "-t", "-x", "-y"];
const tmuxWindow = ["-c", "-e", "-F", "-l", "-n", "-p", "-t"];
const tmuxRun = ["-c", "-d", "-t"];
// The tmux subcommands that start a command. All take its working directory with `-c`.
const tmuxCommands: Record<string, string[]> = {
	new: tmuxSession,
	"new-session": tmuxSession,
	neww: tmuxWindow,
	"new-window": tmuxWindow,
	splitw: tmuxWindow,
	"split-window": tmuxWindow,
	respawnp: tmuxWindow,
	"respawn-pane": tmuxWindow,
	respawnw: tmuxWindow,
	"respawn-window": tmuxWindow,
	run: tmuxRun,
	"run-shell": tmuxRun,
};
// Commands that start another command, with their options that take a separate operand.
const wrapperValues: Record<string, string[]> = {
	command: [],
	exec: ["-a"],
	env: ["-u", "--unset", "-C", "--chdir"],
	nohup: [],
	sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-C", "-D", "-R", "-p"],
	setsid: [],
	daemonize: ["-c", "-e", "-E", "-o", "-p", "-l", "-u"],
	"start-stop-daemon": [
		"-p",
		"--pidfile",
		"-d",
		"--chdir",
		"-c",
		"--chuid",
		"-n",
		"--name",
		"-u",
		"--user",
		"-g",
		"--group",
	],
	screen: ["-S", "-c", "-e", "-h", "-p", "-r", "-s", "-t", "-T"],
	entr: [],
	watch: ["-n", "--interval", "-q", "--equexit", "-s", "--shotsdir"],
	watchexec: [
		"-d",
		"--debounce",
		"-e",
		"--exts",
		"-E",
		"--env",
		"-f",
		"--filter",
		"-F",
		"--watch-file",
		"-i",
		"--ignore",
		"-j",
		"--filter-prog",
		"-o",
		"--on-busy-update",
		"-s",
		"--signal",
		"-w",
		"--watch",
		"-W",
		"--watch-non-recursive",
		"--color",
		"--delay-run",
		"--emit-events-to",
		"--filter-file",
		"--fs-events",
		"--ignore-file",
		"--initial-events",
		"--map-signal",
		"--project-origin",
		"--shell",
		"--socket",
		"--stop-signal",
		"--stop-timeout",
		"--timeout",
		"--workdir",
		"--wrap-process",
	],
	xargs: [
		"-a",
		"--arg-file",
		"-d",
		"--delimiter",
		"-E",
		"-I",
		"-L",
		"-n",
		"--max-args",
		"-P",
		"--max-procs",
		"-s",
		"--max-chars",
	],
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
		"--service-type",
		"--uid",
		"--gid",
		"--nice",
		"--timer-property",
		"--path-property",
		"--socket-property",
		"-M",
		"--machine",
		"-H",
		"--host",
	],
	tmux: ["-L", "-S", "-f"],
	...tmuxCommands,
};
// The options above that set the working directory of the started command.
const directoryOptions: Record<string, string[]> = {
	env: ["-C", "--chdir"],
	sudo: ["-D"],
	daemonize: ["-c"],
	"start-stop-daemon": ["-d", "--chdir"],
	"systemd-run": ["--working-directory"],
	watchexec: ["--workdir"],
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

// The option in this flag that takes a value, also for combined short options such as `-dmS`.
// Without a `value`, the next word holds it.
function valueOption(flag: string, takesValue: readonly string[]): { option: string; value?: string } | undefined {
	if (flag.startsWith("--")) {
		const [option] = flag.split("=", 1);
		if (!takesValue.includes(option)) return;
		return { option, value: option === flag ? undefined : flag.slice(option.length + 1) };
	}
	for (let i = 1; i < flag.length; i++) {
		const option = `-${flag[i]}`;
		if (takesValue.includes(option)) return { option, value: flag.slice(i + 1) || undefined };
	}
}

// The text `tmux send-keys` or `screen -X stuff` types into a session.
function typed(args: readonly Word[]): string {
	return operands(args, ["-c", "-N", "-t"])
		.map(text => (/^(?:Enter|KPEnter|C-m)$/i.test(text) ? "\n" : text === "Space" ? " " : text))
		.join("")
		.replace(/^\$/, "") // From `$'...'`.
		.replace(/\\[nr]|\\01[25]|\^[MJ]/g, "\n");
}

// The text `echo` or `printf` writes, as far as its arguments show it.
function printed(name: string, args: readonly Word[]): string {
	if (name !== "echo" && name !== "printf") return "";
	const texts = args.map(({ text }) => text);
	while (/^-(?:[neE]+|-)$/.test(texts[0] ?? "")) texts.shift();
	let text = "";
	if (name === "echo") text = texts.join(" ");
	else {
		const [format = "", ...values] = texts;
		do text += format.replace(/%[a-z]/g, () => values.shift() ?? "");
		while (values.length && /%[a-z]/.test(format));
	}
	return text.replaceAll("\\n", "\n");
}

const cronFile = /^\/(?:etc\/(?:crontab$|cron\.d\/)|var\/spool\/cron\/)/;
const cronLine = /^\s*(?:@\w+|[^\s#=]+(?:\s+[^\s=]+){4})\s+(\S.*)$/;
// A word that holds a whole script, as tmux, watch, watchexec and entr take it.
const scriptWord = /[\s;&|<>]/;

function* shellCommands(script: string, cwd: string, home: string, depth = 0, stdin = ""): Generator<ShellCommand> {
	const parts = clauses(script);
	const outputs: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const { words, redirects, input, from, end } = parts[i];
		let j = 0;
		let name = "";
		let dir = cwd;
		while (j < words.length) {
			const { text } = words[j++];
			if (assignment.test(text) || Object.hasOwn(control, text)) continue;
			name = scriptWord.test(text) ? text : path.basename(text);
			if (!Object.hasOwn(wrapperValues, name)) break;
			// `command -v` / `command -V` query rather than invoke their operands.
			if (name === "command" && /^-[vV]/.test(words[j]?.text ?? "")) break;
			while (j < words.length && words[j].text.startsWith("-")) {
				const flag = words[j++].text;
				if (flag === "--") break;
				const set = valueOption(flag, wrapperValues[name]);
				if (!set) continue;
				const value = set.value ?? words[j++]?.text;
				const directory = Object.hasOwn(tmuxCommands, name) ? ["-c"] : directoryOptions[name];
				if (value && directory?.includes(set.option)) dir = absoluteTarget(value, dir, home);
			}
			name = "";
		}
		const args = words.slice(j);
		const command = { name, args, words, redirects, cwd: dir };
		yield command;
		if (name === "cd" && args.length === 1 && (end === ";" || end === "&&" || end === "\n")) {
			cwd = absoluteTarget(args[0].text, cwd, home);
		}
		const output = [printed(name, args), ...input].join("\n");
		// The first command of a pipeline reads the script's own input, unless it has other text.
		outputs.push(from === i && !output.trim() ? stdin : output);
		if (depth >= 8) continue;
		const text = outputs.slice(from, i + 1).join("\n");
		if (name === "at" || name === "batch") yield* shellCommands(text, dir, home, depth + 1);
		else if (text.trim()) {
			let file: string | undefined;
			if (name !== "crontab")
				for (const target of shellWriteTargets(command)) {
					const absolute = absoluteTarget(target, dir, home);
					if (cronFile.test(absolute)) file = absolute;
				}
			if (file || name === "crontab")
				for (const line of text.split("\n")) {
					const job = cronLine.exec(line)?.[1];
					// Lines in /etc name the user before the command. Cron starts in the home folder.
					if (job)
						yield* shellCommands(
							file?.startsWith("/etc/") ? job.replace(/^\S+\s+/, "") : job,
							home,
							home,
							depth + 1,
						);
				}
		}
		if (/^(?:bash|sh|dash|zsh|ksh)$/.test(name)) {
			const option = args.findIndex(({ text }) => /^-[a-z]*c[a-z]*$/i.test(text));
			if (option !== -1) {
				if (args[option + 1]) yield* shellCommands(args[option + 1].text, dir, home, depth + 1, text);
			} else if (
				args.some(({ text }) => /^-[a-z]*s[a-z]*$/.test(text)) ||
				operands(args, ["-o", "-O", "--rcfile", "--init-file"]).every(file => file === "-")
			)
				// Without a script argument, a shell runs its input.
				yield* shellCommands(text, dir, home, depth + 1);
		} else if (/^(?:send|send-keys|stuff)$/.test(name)) yield* shellCommands(typed(args), dir, home, depth + 1);
		else if (scriptWord.test(name)) yield* shellCommands(name, dir, home, depth + 1);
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
