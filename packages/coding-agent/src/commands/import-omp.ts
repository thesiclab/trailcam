import { Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { importOmpHelp } from "../cli/command-help";
import { runImportOmp } from "../trailcam/import-omp";

export default class ImportOmp extends Command {
	static description = importOmpHelp.description;
	static flags = {
		"dry-run": Flags.boolean({ description: "List the import plan without writing files", default: false }),
		link: Flags.boolean({
			description: "Link shared assets (advanced); copy config and credentials",
			default: false,
		}),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(ImportOmp);
		try {
			await runImportOmp({ dryRun: flags["dry-run"], link: flags.link });
		} catch (error) {
			process.stderr.write(`Import failed: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
