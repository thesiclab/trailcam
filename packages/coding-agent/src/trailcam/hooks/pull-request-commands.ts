import * as path from "node:path";
import { AstMatchStrictness, astMatch } from "@thesiclab/trailcam-natives";
import { expandTilde } from "@thesiclab/trailcam-utils/path";
import { isShellEnvironmentAssignment, lexShellCommand, tokenizeShellSegments } from "../../tools/shell-tokenize";

/** A pull request a tool call opens or merges. */
export interface PullRequestCall {
	verb: "create" | "merge";
	/** The folder it runs in; undefined when that cannot be told. */
	cwd?: string;
	/** The repo as the call names it: `owner/name` or an address. */
	repo?: string;
	title?: string;
	body?: string;
	/** A file that holds the body. */
	bodyFile?: string;
	/** The branch to open it from. */
	head?: string;
	/** The number, address or branch of the pull request to merge. */
	target?: string;
}

interface Range {
	start: number;
	end: number;
}
interface Command extends Range {
	words: string[];
}
interface Input {
	cwd?: string;
	/** What it reads on standard input, when the source shows it. */
	stdin?: string;
	/** The source before the command, where its variables and its piped input come from. */
	before: string;
	/** Files the same source writes, by full path. */
	written: ReadonlyMap<string, string>;
}

const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);
/** Programs that run the text they are given. */
const runners = new Set([...shells, "eval", "source", "ssh"]);
/** Programs that run the command in their arguments. */
const wrappers = new Set(
	"sudo doas env nohup time timeout nice ionice stdbuf setsid exec command builtin xargs watch".split(" "),
);
/** The flags of `gh pr create` and `gh pr merge` that take a value. */
const valued: Record<PullRequestCall["verb"], Record<string, string>> = {
	create: {
		t: "title",
		b: "body",
		F: "body-file",
		R: "repo",
		H: "head",
		B: "base",
		a: "assignee",
		l: "label",
		m: "milestone",
		p: "project",
		r: "reviewer",
		T: "template",
		recover: "recover",
	},
	merge: {
		t: "subject",
		b: "body",
		F: "body-file",
		R: "repo",
		A: "author-email",
		"match-head-commit": "match-head-commit",
	},
};

const base = (word: string | undefined) => path.posix.basename(word ?? "");
const decode = (bytes: string) => Buffer.from(bytes, "latin1").toString("utf8");
const runsText = ({ words }: Command) =>
	/^\.$|[$`]/.test(words[0] ?? "") || words.some(word => runners.has(base(word)));

/** A folder or file named in the shell; undefined when only the shell can tell. */
function resolveIn(cwd: string | undefined, target: string): string | undefined {
	if (target === "-" || /[$`*?]/.test(target)) return undefined;
	const expanded = expandTilde(target);
	return path.isAbsolute(expanded) ? expanded : cwd && path.resolve(cwd, expanded);
}

function parseGh(args: string[], { cwd, stdin, before, written }: Input): PullRequestCall[] {
	if (args[0] !== "pr") return [];
	const rest = args.slice(1);
	let at = 0;
	while (rest[at]?.startsWith("-")) at += rest[at] === "-R" || rest[at] === "--repo" ? 2 : 1;
	const [name] = rest.splice(at, 1);
	// gh knows `new` as another name for `create`.
	const verb = name === "new" ? "create" : name;
	if (verb !== "create" && verb !== "merge") return [];

	const flags = new Map<string, string>();
	const longNames = new Set(Object.values(valued[verb]));
	let target: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i];
		if (word.startsWith("--")) {
			const equals = word.indexOf("=");
			const flag = word.slice(2, equals < 0 ? undefined : equals);
			flags.set(flag, equals >= 0 ? word.slice(equals + 1) : longNames.has(flag) ? (rest[++i] ?? "") : "true");
		} else if (word.startsWith("-") && word.length > 1) {
			for (let j = 1; j < word.length; j++) {
				const flag = valued[verb][word[j]];
				if (flag) {
					flags.set(flag, word.slice(j + 1).replace(/^=/, "") || (rest[++i] ?? ""));
					break;
				}
				flags.set(word[j], "true");
			}
		} else target ??= word;
	}
	const isSet = (...names: string[]) => names.some(flag => flags.get(flag) === "true");
	if (isSet("help", "h", "dry-run", "disable-auto")) return [];

	const call: PullRequestCall = { verb, cwd, target, repo: flags.get("repo") };
	if (verb === "merge") return [call];
	call.title = flags.get("title");
	call.head = flags.get("head");
	call.body = flags.get("body");
	let file = flags.get("body-file");
	if (file === "-") call.body = stdin ?? before;
	else {
		file ??= /^\$\(\s*(?:cat\s+|<\s*)(["']?)([^\s"'`|;&()<>]+)\1\s*\)$/.exec(call.body?.trim() ?? "")?.[2];
		const full = file && resolveIn(cwd, file);
		call.body = (full && written.get(full)) || call.body;
		if (full && !written.has(full)) call.bodyFile = full;
	}
	// A variable holds what an earlier part of the source gave it.
	if (call.body && /\$[\w{]/.test(call.body)) call.body += `\n${before}`;
	return [call];
}

/** The pull request calls one simple command makes, itself or through a shell or a wrapper. */
async function callsOf(command: string[], input: Input): Promise<PullRequestCall[]> {
	const words = command.slice();
	while (words.length && isShellEnvironmentAssignment(words[0])) words.shift();
	const program = base(words[0]);
	const args = words.slice(1);
	const here = args.indexOf("<<<");
	const [, given] = here < 0 ? [] : args.splice(here, 2);
	if (program === "gh") {
		const repo = command.find(word => word.startsWith("GH_REPO="))?.slice("GH_REPO=".length);
		const calls = parseGh(args, { ...input, stdin: given ?? input.stdin });
		return repo ? calls.map(call => ({ ...call, repo: call.repo ?? repo })) : calls;
	}
	if (program === "eval") return pullRequestCommands(args.join(" "), input.cwd);
	if (program === "ssh") {
		// The first argument that is not an option or its value is the host; the rest runs there, in an unknown folder.
		for (let i = 1; i < args.length; i++) {
			const calls = await pullRequestCommands(args.slice(i).join(" "), undefined);
			if (calls.length) return calls;
		}
		return [];
	}
	if (shells.has(program)) {
		const option = args.findIndex(arg => /^-[a-zA-Z]*c$/.test(arg));
		const script = option < 0 ? given : args.slice(option + 1).find(arg => !arg.startsWith("-"));
		return script ? pullRequestCommands(script, input.cwd) : [];
	}
	if (wrappers.has(program)) {
		let afterOption = false;
		for (const [i, arg] of args.entries()) {
			if (/^(?:-|\d|\{\}$)/.test(arg) || isShellEnvironmentAssignment(arg)) {
				afterOption = arg.startsWith("-");
				continue;
			}
			const calls = await callsOf(args.slice(i), input);
			// A word after an option can be its value, as in `sudo -u name gh ...`.
			if (calls.length || !afterOption) return calls;
			afterOption = false;
		}
	}
	return [];
}

/**
 * The pull requests a shell command opens or merges. Text that only mentions the command, in a search, a message or
 * a heredoc that no shell runs, is not one.
 */
export async function pullRequestCommands(source: string, cwd: string | undefined): Promise<PullRequestCall[]> {
	if (!/\bgh\b[\s\S]*\bpr\b/.test(source)) return [];
	let broken = false;
	const match = async (selector: string, patterns: string[], strictness?: AstMatchStrictness): Promise<Range[]> => {
		const { matches, parseErrors } = await astMatch({
			source,
			lang: "bash",
			limit: source.length * patterns.length,
			selector,
			patterns,
			strictness,
		});
		broken ||= !!parseErrors?.length;
		const ranges = new Map(matches.map(m => [`${m.byteStart}:${m.byteEnd}`, { start: m.byteStart, end: m.byteEnd }]));
		return [...ranges.values()].sort((a, b) => a.start - b.start || b.end - a.end);
	};
	const [nodes, subshells, substitutions, bodies] = await Promise.all([
		match("command", ["$COMMAND", "$COMMAND $$$"]),
		match("subshell", ["($A)", "($$$A)"]),
		match("command_substitution", ["echo $($A)", "echo $($$$A)"]),
		match("heredoc_body", ["cat <<A\nx\nA"], AstMatchStrictness.Signature),
	]);
	const calls: PullRequestCall[] = [];
	if (broken) {
		// Not readable as a whole: take each line as a command, and any ticket in the text as its ticket.
		for (const words of source.split("\n").flatMap(tokenizeShellSegments)) {
			if (words[0] === "cd") cwd = resolveIn(cwd, words[1] ?? "~");
			for (const call of await callsOf(words, { cwd, before: "", written: new Map() }))
				calls.push({ ...call, body: source, bodyFile: undefined });
		}
		return calls;
	}

	// Matches count bytes, so the source is read as one character per byte.
	const bytes = Buffer.from(source).toString("latin1");
	const lineEnd = (at: number) => {
		const end = bytes.indexOf("\n", at);
		return end < 0 ? bytes.length : end;
	};
	const wordsOf = ({ start, end }: Range): string[] => {
		let text = "";
		let at = start;
		for (const inner of substitutions) {
			if (inner.start < at || inner.end > end) continue;
			// Its quotes are its own, so it stays one piece.
			text += `${bytes.slice(at, inner.start)}\0${inner.start}:${inner.end}\0`;
			at = inner.end;
		}
		text += bytes.slice(at, end);
		// Arguments after a redirection are outside the command's own node.
		const more = bytes
			.slice(end, lineEnd(end))
			.replace(/(?<!<)\d*(?:&>>?|<<-?|[<>]>?[&|]?)\s*(?:"[^"]*"|'[^']*'|[^\s;&|()<>]+)/g, " ");
		text += /^[^;&|()`]*/.exec(more)![0];
		return lexShellCommand(text.replaceAll("\\\n", " ")).flatMap(token =>
			token.kind === "word"
				? [decode(token.value.replace(/\0(\d+):(\d+)\0/g, (_, from, to) => bytes.slice(+from, +to)))]
				: [],
		);
	};
	const commands: Command[] = nodes.map(node => ({ ...node, words: wordsOf(node) }));
	const scopes = [...subshells, ...substitutions];
	/** Whether what happens at `from` still holds at `to`: a subshell keeps its folder to itself. */
	const reaches = (from: number, to: number) =>
		scopes.every(({ start, end }) => from < start || from >= end || (to >= start && to < end));
	const moves = commands.filter(({ words }) => words[0] === "cd" || words[0] === "pushd");
	const cwdAt = (at: number) => {
		let folder = cwd;
		for (const { start, words } of moves) {
			if (start < at && reaches(start, at))
				folder = resolveIn(folder, words.slice(1).find(word => !/^-./.test(word)) ?? "~");
		}
		return folder;
	};
	const pipedAfter = (from: number, to: number) => {
		const stop = bytes.slice(from, to).search(/;|&&|\|\|/);
		return commands.filter(({ start }) => start > from && start < (stop < 0 ? to : from + stop));
	};

	const stdin = new Map<Command, string>();
	const written = new Map<string, string>();
	for (const body of bodies) {
		const text = decode(bytes.slice(body.start, body.end));
		const opener = bytes.lastIndexOf("<<", body.start);
		const receiver = commands.findLast(({ start }) => start < opener && reaches(start, opener));
		const readers = [...(receiver ? [receiver] : []), ...pipedAfter(opener, body.start)];
		for (const { start, end } of subshells) {
			if (start < opener && opener < end && /^\s*\|[^|]/.test(bytes.slice(end, end + 80)))
				readers.push(...pipedAfter(end, lineEnd(end)));
		}
		for (const reader of readers) stdin.set(reader, text);
		const around = commands.filter(({ start, end }) => start < opener && end > body.start);
		const files = [
			...Array.from(
				bytes.slice(receiver?.start ?? opener, body.start).matchAll(/>[>|]?\s*("[^"]*"|'[^']*'|[^\s;&|()<>]+)/g),
				match => decode(match[1].replace(/["']/g, "")),
			),
			...readers.flatMap(({ words }) => (words[0] === "tee" ? words.slice(1).filter(word => word[0] !== "-") : [])),
		].filter(file => !file.startsWith("/dev/"));
		for (const file of files) {
			const full = resolveIn(cwdAt(opener), file);
			if (full) written.set(full, text);
		}
		const runners = [
			...[...readers, ...around].filter(runsText),
			...commands.filter(
				command =>
					command.start >= body.end &&
					files.some(
						file =>
							base(command.words[0]) === base(file) ||
							(runsText(command) && bytes.slice(command.start, lineEnd(command.end)).includes(base(file))),
					),
			),
		];
		if (runners.length) {
			const remote = runners.some(({ words }) => words.some(word => base(word) === "ssh"));
			calls.push(...(await pullRequestCommands(text, remote ? undefined : cwdAt(runners[0].start))));
		}
	}
	for (const command of commands) {
		calls.push(
			...(await callsOf(command.words, {
				cwd: cwdAt(command.start),
				stdin: stdin.get(command),
				before: decode(bytes.slice(0, command.start)),
				written,
			})),
		);
	}
	return calls;
}
