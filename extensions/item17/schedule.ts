import * as path from "node:path";

export const scheduleReason =
	"This would run outside the Item 17 safety net. Unattended work is an Item 17 job: create it with newjob (agent-job kind).";
export const installedReason =
	"This is an installed Item 17 file or live config. Changes go through an installer, not hand edits.";
export const scheduleNote = "Implementing this job may be outside of the Item 17 safety net.";

export function schedulerTool(name: string): boolean {
	// MCP server names are namespaces, not actions.
	const tool = name.startsWith("mcp__") ? name.split("__").slice(2).join("__") : name;
	return /(?:^|[^a-z0-9])(?:cron|schedule)(?:$|[^a-z0-9])/i.test(tool.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

export function recommendsScheduler(text: string): boolean {
	if (/\b(?:item\s+17|newjob|agent-job)\b/i.test(text)) return false;
	const cue =
		/\b(?:every|daily|hourly|nightly|schedule[ds]?|recurr\w*|unattended|in the background|periodically|at (?:boot|startup))\b/i;
	const scheduler =
		/\b(?:cron(?:tab)?|systemd[ -]+timers?|systemd-run\b[^\n]*--on-[\w-]+|sleep\s+loops?)\b|\.timer\b|(?:^|[\s`])at(?:\s+(?:now|midnight|noon|teatime|today|tomorrow|\d[\d:]*)\b|\s+-|`)|\b(?:while\s+(?:true|:)|for\s*\(\(;;\)\))[\s\S]*?\bsleep\b/i;
	return cue.test(text) && scheduler.test(text);
}

interface Word {
	text: string;
	quoted: boolean;
}

interface Clause {
	words: Word[];
	redirects: { target: string; writes: boolean; hereString: boolean; quoted: boolean }[];
	end: string;
	background: boolean;
}

// This is an input check for recognizable commands, not a shell interpreter. Keep quotes as word
// boundaries, and discard here-documents before looking at any executable words or file operands.
const lexeme =
	/[ \t]+|\n|#[^\n]*|for[ \t]+\(\([ \t]*;[ \t]*;[ \t]*\)\)|(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)|&>>?|&&|\|[|&]|[;&|()]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^ \t\n;&|()<>"'\\])+/gy;
const wordPart = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;
const redirect = /^(?:\d+)?(?:<<<|<<-?|<>|<&|<|>>|>\||>&|>)$|^&>>?$/;

function clauses(script: string): Clause[] {
	const out: Clause[] = [];
	const groups: { kind: "loop" | "group"; start: number }[] = [];
	const heredocs: { delimiter: string; tabs: boolean }[] = [];
	const tokens = new RegExp(lexeme);
	let words: Word[] = [];
	let redirects: Clause["redirects"] = [];
	let pending = "";
	let closed: number | undefined;
	const flush = (end: string) => {
		const first = words[0]?.text;
		if (first === "while" || first === "until" || first === "for" || first === "for ((;;))" || first === "{") {
			groups.push({ kind: first === "{" ? "group" : "loop", start: out.length });
		} else if (first === "done" || first === "}") {
			const kind = first === "done" ? "loop" : "group";
			if (groups.at(-1)?.kind === kind) closed = groups.pop()?.start;
		}
		if (words.length || redirects.length) out.push({ words, redirects, end, background: false });
		if (end === "(") groups.push({ kind: "group", start: out.length });
		if (end === ")" && groups.at(-1)?.kind === "group") closed = groups.pop()?.start;
		if (end === "&" && out.length) {
			let start = closed ?? out.length - 1;
			while (start > 0 && /^\|&?$/.test(out[start - 1].end)) start--;
			for (let i = start; i < out.length; i++) out[i].background = true;
		}
		if (end !== ")") closed = undefined;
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
		} else {
			const arithmeticLoop = /^for[ \t]+\(\(/.test(raw);
			if (arithmeticLoop) word.text = "for ((;;))";
			words.push(word);
			if (arithmeticLoop) flush("loop-head");
		}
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
	detached: boolean;
	repeating: boolean;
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

const wrapperValues: Record<string, string[]> = {
	command: [],
	exec: ["-a"],
	env: ["-u", "--unset", "-C", "--chdir"],
	nohup: [],
	sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-C", "-D", "-R", "-p"],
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
const virtualMachine = /^qemu(?:-system-[\w-]+)?$/;

// The command that runs once assignments, control words and wrappers are skipped; its arguments start at `next`.
function executable(words: readonly Word[], next = 0): { name: string; next: number; nohup: boolean } {
	let name = "";
	let nohup = false;
	while (next < words.length) {
		const { text } = words[next++];
		if (assignment.test(text) || Object.hasOwn(control, text)) continue;
		name = path.basename(text);
		if (!Object.hasOwn(wrapperValues, name)) break;
		// `command -v` / `command -V` query rather than invoke their operands.
		if (name === "command" && /^-[vV]/.test(words[next]?.text ?? "")) break;
		nohup ||= name === "nohup";
		while (next < words.length && words[next].text.startsWith("-")) {
			const flag = words[next++].text;
			if (flag === "--") break;
			if (wrapperValues[name].includes(flag)) next++;
		}
		name = "";
	}
	return { name, next, nohup };
}

function* shellCommands(
	script: string,
	cwd: string,
	home: string,
	detached = false,
	depth = 0,
): Generator<ShellCommand> {
	const parts = clauses(script);
	for (let i = 0; i < parts.length; i++) {
		const { words, redirects, background, end } = parts[i];
		const { name, next, nohup } = executable(words);
		const args = words.slice(next);
		const runningDetached = detached || background || nohup;
		const first = words[0]?.text;
		const infinite = first === "for ((;;))" || (first === "while" && ["true", ":"].includes(words[1]?.text ?? ""));
		let repeating = false;
		if (runningDetached && infinite) {
			for (let k = i + 1, level = 0; k < parts.length; k++) {
				const body = parts[k].words;
				const head = body[0]?.text;
				if (head === "done" && level-- === 0) break;
				if (head === "for" || head === "for ((;;))" || head === "while" || head === "until") level++;
				if (path.basename(body[head === "do" ? 1 : 0]?.text ?? "") === "sleep") {
					repeating = true;
					break;
				}
			}
		}
		yield { name, args, words, redirects, cwd, detached: runningDetached, repeating };
		if (name === "cd" && args.length === 1 && (end === ";" || end === "&&" || end === "\n")) {
			cwd = absoluteTarget(args[0].text, cwd, home);
		}
		if (depth < 8 && /^(?:bash|sh|dash|zsh|ksh)$/.test(name)) {
			const option = args.findIndex(({ text }) => /^-[a-z]*c[a-z]*$/i.test(text));
			if (option !== -1 && args[option + 1])
				yield* shellCommands(args[option + 1].text, cwd, home, runningDetached, depth + 1);
		}
	}
}

function schedulerCommand({ name, args, detached, repeating }: ShellCommand): boolean {
	if (repeating) return true;
	const flag = (re: RegExp) => args.some(({ text }) => re.test(text));
	switch (name) {
		case "at":
		case "batch":
		case "disown":
		case "daemonize":
		case "start-stop-daemon":
		case "watchexec":
		case "entr":
			return true;
		case "setsid": {
			// A local VM is a test machine, not unattended work.
			const start = args.findIndex(({ text }) => !text.startsWith("-"));
			return start < 0 || !virtualMachine.test(executable(args, start).name);
		}
		case "crontab":
			return flag(/^-[^-]*e/) || operands(args, ["-u", "-T"]).length > 0;
		case "systemd-run":
			return flag(/^--on-(?:calendar|active|boot|startup|unit-active|unit-inactive)(?:=|$)/);
		case "systemctl": {
			if (flag(/^(?:-[HM].*|--(?:host|machine)(?:=|$))$/)) return false;
			const [action, ...units] = operands(args, ["--root", "--image", "--type", "--state", "--job-mode"]);
			return (
				(flag(/^--user$/) && /^(?:enable|start|restart|reenable)$/.test(action) && units.length > 0) ||
				(/^(?:enable|start)$/.test(action) && units.some(unit => unit.endsWith(".timer")))
			);
		}
		case "tmux": {
			const action = args.findIndex(({ text }) => text === "new" || text === "new-session");
			if (action < 0 || !/^(?:new|new-session)$/.test(operands(args, ["-L", "-S", "-f"])[0])) return false;
			for (let i = action + 1; i < args.length; i++) {
				const { text } = args[i];
				if (text === "--" || !text.startsWith("-")) break;
				if (/^-[A-ZabCEdfkP]*d[A-ZabCEdfkP]*$/.test(text)) return true;
				if (/^-[censFtxy]$/.test(text)) i++;
			}
			return false;
		}
		case "screen":
			return flag(/^-[dm]*d[dm]*(?:S.*)?$/) && flag(/^-[dm]*m[dm]*(?:S.*)?$/);
		case "inotifywait":
			return flag(/^(?:-[a-z]*m[a-z]*|--monitor)$/i);
		case "watch":
			return detached && flag(/^(?:-[a-z]*n|--interval(?:=|$))/i);
		default:
			return false;
	}
}

function absoluteTarget(target: string, cwd: string, home: string): string {
	return path.resolve(
		cwd,
		target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home),
	);
}

function schedulerPath(target: string, home: string): boolean {
	return (
		target.startsWith(path.join(home, ".config/systemd/user") + path.sep) ||
		target.startsWith("/etc/cron") ||
		target === "/var/spool/cron" ||
		target.startsWith("/var/spool/cron/") ||
		(target.startsWith("/etc/systemd/system/") && target.endsWith(".timer"))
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
			if (schedulerPath(file, home)) return scheduleReason;
			changesInstalled ||= installed(file);
		}
	} else if (name === "Bash" && typeof input.command === "string") {
		for (const command of shellCommands(input.command, cwd, home)) {
			if (schedulerCommand(command)) return scheduleReason;
			const tokenReason = inspectToken.commandReason(command);
			if (tokenReason) return tokenReason;
			for (const { target, scheduler } of shellWriteTargets(command)) {
				const file = absoluteTarget(target, command.cwd, home);
				if (scheduler && schedulerPath(file, home)) return scheduleReason;
				const reason = inspectToken.fileReason(file);
				if (reason) return reason;
				changesInstalled ||= installed(file);
			}
		}
	}
	return changesInstalled ? installedReason : undefined;
}

const replacements: Record<string, true> = { cp: true, mv: true, install: true, ln: true, rsync: true };

function* shellWriteTargets(command: ShellCommand): Generator<{ target: string; scheduler: boolean }> {
	const { name, args, redirects } = command;
	for (const { target, writes } of redirects) if (writes) yield { target, scheduler: true };
	if (name === "tee") {
		for (const target of operands(args, ["--output-error"])) yield { target, scheduler: true };
	} else if (Object.hasOwn(replacements, name)) {
		const scheduler = name !== "rsync";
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
			if (!implicitDirectory) yield { target, scheduler };
			for (const file of files) yield { target: path.join(target, path.basename(file)), scheduler };
		}
		if (name === "mv") for (const target of files) yield { target, scheduler: false };
	} else {
		for (const target of otherWriteOperands(name, args)) yield { target, scheduler: false };
	}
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
