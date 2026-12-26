import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { getLaunchShellEnv } from "@oh-my-pi/pi-utils/env";
import { upgrade2xHelp } from "../cli/command-help";
import { importWhere } from "../trailcam/claude-import/plan";
import { confirmImport } from "../trailcam/import-confirm";
import { runUpgradeCommand } from "../trailcam/upgrade/cli";

export default class Upgrade2x extends Command {
	static description = upgrade2xHelp.description;
	static flags = {
		undo: Flags.boolean({ description: "Put everything back from the backup, after a y/N" }),
		again: Flags.boolean({ description: "Upgrade again after --undo" }),
		dismiss: Flags.boolean({ description: "Stop listing what did not move" }),
		"move-essence": Flags.boolean({ description: "Move the Essence store out of Claude Code's folder, after a y/N" }),
	};
	static examples = ["trailcam upgrade-2x", "trailcam upgrade-2x --undo"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Upgrade2x);
		const actions = (["undo", "again", "dismiss", "move-essence"] as const).filter(name => flags[name]);
		if (actions.length > 1) throw new Error("Choose one of --undo, --again, --dismiss and --move-essence.");
		const terminal = process.stdin.isTTY && process.stdout.isTTY;
		try {
			process.exitCode = await runUpgradeCommand(
				{ ...importWhere(), env: getLaunchShellEnv() ?? {} },
				actions[0] ?? "show",
				{
					confirm: terminal ? question => confirmImport(question, false) : undefined,
					write: text => process.stdout.write(text),
				},
			);
		} catch (error) {
			process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
