import { Args, Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { importHelp } from "../cli/command-help";
import { runClaudeImport } from "../trailcam/claude-import/cli";

export default class Import extends Command {
	static description = importHelp.description;
	static args = {
		source: Args.string({
			required: true,
			options: ["claude-code"],
			description: "Source setup",
		}),
	};
	static flags = {
		"dry-run": Flags.boolean({
			description: "Show the complete plan without writing",
		}),
		undo: Flags.boolean({
			description: "Remove what the import copied, after a preview",
		}),
		"re-sync": Flags.boolean({
			description: "Copy what changed since the last import (same as importing again)",
		}),
	};
	async run(): Promise<void> {
		const { flags } = await this.parse(Import);
		if (flags.undo && flags["re-sync"]) throw new Error("Choose either --undo or --re-sync.");
		await runClaudeImport(flags["dry-run"], flags.undo);
	}
}
