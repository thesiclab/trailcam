import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
import { alwaysAllowed, hookChanges, isHooksPart } from "./hooks/approval";
import { hooksFilePath, readUserHooks } from "./hooks/file";
import {
	type Approval,
	approve,
	canonicalPath,
	displayPath,
	editApprovals,
	fingerprint,
	isProjectPath,
	launchHome,
	readApprovals,
} from "./trust-store";

const usage = "Usage: trailcam trust [--project] <path> | --list | --remove <path>\n";

async function confirmed(question: string): Promise<boolean> {
	process.stdout.write(`${question} [y/N] `);
	const inputLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	let answer: string | undefined;
	try {
		for await (const line of inputLines) {
			answer = line;
			break;
		}
	} finally {
		inputLines.close();
	}
	process.stdout.write("\n");
	return /^y(?:es)?$/i.test(answer?.trim() ?? "");
}

/** Approve what is new or changed in a hooks.yml, with the scripts its hooks name. */
async function trustHooks(agentDir: string, cwd: string): Promise<void> {
	const pending = async () => hookChanges(agentDir, await readUserHooks(agentDir), cwd, getLaunchShellEnv() ?? {});
	const changes = await pending();
	for (const { name, problem } of changes) {
		if (problem) process.stderr.write(`Warning: hook ${displayPath(name)} cannot be approved: ${problem}\n`);
	}
	const reviewed = changes.filter(({ problem }) => !problem);
	if (!reviewed.length) {
		process.stdout.write("Nothing in this file waits for approval.\n");
		return;
	}
	for (const { title } of reviewed) process.stdout.write(`${title}\n\n`);
	if (!(await confirmed("Approve all of this?"))) throw new Error("Approval cancelled");
	const now = new Set((await pending()).map(({ key }) => key));
	if (!reviewed.every(({ key }) => now.has(key)))
		throw new Error("The hooks changed during approval; review them again");
	await approve(
		cwd,
		reviewed.flatMap(({ approvals }) => approvals),
	);
	process.stdout.write(`Approved ${displayPath(hooksFilePath(agentDir))}.\n`);
}

export async function runTrustCommand(args: string[]): Promise<number> {
	try {
		const { values, positionals } = parseArgs({
			args,
			allowPositionals: true,
			options: {
				help: { type: "boolean", short: "h" },
				list: { type: "boolean" },
				remove: { type: "boolean" },
				project: { type: "boolean" },
			},
		});
		if (values.help) {
			process.stdout.write(usage);
			return 0;
		}
		const cwd = process.cwd();
		if (values.list && !values.remove && !values.project && positionals.length === 0) {
			const entries = readApprovals(cwd).sort((a, b) => a.path.localeCompare(b.path));
			if (entries.length === 0) process.stdout.write("No approved extension paths.\n");
			for (const entry of entries) {
				const always = alwaysAllowed(entry);
				if (always) {
					process.stdout.write(`${displayPath(always.script)}\talways allowed in ${displayPath(always.file)}\n`);
					continue;
				}
				process.stdout.write(`${displayPath(entry.path)}\t${entry.sha256}${entry.project ? "\tproject" : ""}\n`);
			}
			return 0;
		}
		if (values.list || (values.remove && values.project) || positionals.length !== 1 || !positionals[0]) {
			throw new Error(usage.trimEnd());
		}
		const input = positionals[0];
		const expanded =
			input === "~" ? launchHome : input.startsWith("~/") ? path.join(launchHome, input.slice(2)) : input;
		const absolute = path.resolve(cwd, expanded);
		const canonical = canonicalPath(absolute);
		if (values.remove) {
			let removed: string | undefined;
			await editApprovals(cwd, entries => {
				const named = (entry: Approval) => {
					const file = alwaysAllowed(entry)?.script ?? entry.path;
					return file === absolute || file === canonical || isHooksPart(entry, absolute);
				};
				if (!entries.some(named)) return undefined;
				removed = entries.find(entry => entry.path === absolute || entry.path === canonical)?.path ?? absolute;
				return entries.filter(entry => !named(entry));
			});
			if (!removed) throw new Error(`No approval for ${displayPath(absolute)}`);
			process.stdout.write(`Removed approval for ${displayPath(removed)}.\n`);
			return 0;
		}
		if (!canonical) throw new Error(`Cannot resolve ${displayPath(absolute)}`);
		if (hooksFilePath(path.dirname(absolute)) === absolute) {
			await trustHooks(path.dirname(absolute), cwd);
			return 0;
		}
		const reviewed = fingerprint(canonical);
		const project = values.project === true || isProjectPath(absolute, canonical, cwd);
		process.stdout.write(
			`Path: ${displayPath(canonical)}\nSHA-256: ${reviewed.sha256}\nScope: ${project ? "including project sources" : "non-project sources only"}\n`,
		);
		if (!(await confirmed("Allow this path to execute code?"))) throw new Error("Approval cancelled");
		await editApprovals(cwd, entries => {
			const current = fingerprint(canonical);
			if (
				canonicalPath(absolute) !== canonical ||
				current.sha256 !== reviewed.sha256 ||
				current.directory !== reviewed.directory
			) {
				throw new Error("The path changed during approval; review it again");
			}
			return [
				...entries.filter(entry => entry.path !== canonical),
				{ path: canonical, ...reviewed, ...(project && { project }) },
			];
		});
		process.stdout.write(`Approved ${displayPath(canonical)}.\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}
