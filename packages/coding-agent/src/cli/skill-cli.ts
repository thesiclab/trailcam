/**
 * `omp skill <action>` handlers. All of them work offline on local files.
 */
import * as path from "node:path";
import { CliUsageError } from "@thesiclab/trailcam-utils/cli";
import { uninstallSkillPackages } from "../skillshare/installed";
import { bumpVersion } from "../skillshare/version";
import { handleSkillList } from "./skill-list";

/** A parsed `omp skill` invocation minus the action that selects its handler. */
interface SkillInvocation {
	args: string[];
	cwd: string;
	flags: {
		global?: boolean;
		json?: boolean;
	};
}

export interface SkillCommandArgs extends SkillInvocation {
	action: SkillAction;
}

export const SKILL_USAGE = `Usage: trailcam skill <action> [...]

  list [dir] [--json]                             Skills a session in dir resolves, with warnings
  version <patch|minor|major|x.y.z> [dir]         Bump metadata.version in SKILL.md
  uninstall <@scope/name...> [-g]                 Remove skill packages installed from a registry
`;

async function handleVersion(cmd: SkillInvocation): Promise<number> {
	const kind = cmd.args[0];
	if (!kind) throw new CliUsageError("usage: trailcam skill version <patch|minor|major|x.y.z> [dir]");
	const version = await bumpVersion(path.resolve(cmd.cwd, cmd.args[1] ?? "."), kind);
	process.stdout.write(`v${version}\n`);
	return 0;
}

async function handleUninstall({ args, flags, cwd }: SkillInvocation): Promise<number> {
	if (args.length === 0) throw new CliUsageError("usage: trailcam skill uninstall <@scope/name...> [-g]");
	const removed = await uninstallSkillPackages({ names: args, global: flags.global === true, cwd });
	for (const id of removed) process.stdout.write(`- ${id}\n`);
	return 0;
}

const HANDLERS = {
	list: ({ args, cwd, flags }) => handleSkillList(args, cwd, flags.json === true),
	version: handleVersion,
	uninstall: handleUninstall,
} satisfies Record<string, (cmd: SkillInvocation) => Promise<number>>;

export type SkillAction = keyof typeof HANDLERS;
export const SKILL_ACTIONS = Object.keys(HANDLERS) as SkillAction[];

/**
 * Run one `omp skill` action and return the process exit code. Usage mistakes
 * propagate as {@link CliUsageError}; other failures are printed as
 * `skill <action>: <message>` and yield 1.
 */
export async function runSkillCommand(cmd: SkillCommandArgs): Promise<number> {
	try {
		return await HANDLERS[cmd.action](cmd);
	} catch (error) {
		if (error instanceof CliUsageError) throw error;
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`skill ${cmd.action}: ${message}\n`);
		return 1;
	}
}
