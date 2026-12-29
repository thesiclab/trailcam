import { Args, Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
import { upgrade2xHelp } from "../cli/command-help";
import { importWhere } from "../trailcam/claude-import/plan";
import { confirmImport } from "../trailcam/import-confirm";
import { runUpgradeCommand } from "../trailcam/upgrade/cli";

export default class Upgrade2x extends Command {
	static description = upgrade2xHelp.description;
	static args = {
		items: Args.string({
			description: "With --dismiss: only these numbers from the list, as in 3,5",
			multiple: true,
		}),
	};
	static flags = {
		undo: Flags.boolean({ description: "Put everything back from the backup, after a y/N" }),
		again: Flags.boolean({ description: "Upgrade again after --undo" }),
		dismiss: Flags.boolean({ description: "Stop listing what did not move" }),
		"move-essence": Flags.boolean({ description: "Move the Essence store out of Claude Code's folder, after a y/N" }),
	};
	static examples = ["trailcam upgrade-2x", "trailcam upgrade-2x --dismiss 3,5", "trailcam upgrade-2x --undo"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Upgrade2x);
		const actions = (["undo", "again", "dismiss", "move-essence"] as const).filter(name => flags[name]);
		if (actions.length > 1) throw new Error("Choose one of --undo, --again, --dismiss and --move-essence.");
		if (args.items && !flags.dismiss) throw new Error("Numbers only go with --dismiss.");
		const terminal = process.stdin.isTTY && process.stdout.isTTY;
		try {
			process.exitCode = await runUpgradeCommand(
				{ ...importWhere(), env: getLaunchShellEnv() ?? {} },
				actions[0] ?? "show",
				{
					confirm: terminal ? question => confirmImport(question, false) : undefined,
					write: text => process.stdout.write(text),
				},
				args.items,
			);
		} catch (error) {
			process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
