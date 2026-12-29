import { Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { $which } from "@thesiclab/trailcam-utils/which";
import { uninstallHelp } from "../cli/command-help";
import { confirmImport } from "../trailcam/import-confirm";
import { runUninstall } from "../trailcam/uninstall";

export default class Uninstall extends Command {
	static description = uninstallHelp.description;
	static flags = {
		yes: Flags.boolean({ description: "Do not ask; uninstall straight away (for scripts)", default: false }),
	};

	static examples = ["trailcam uninstall", "trailcam uninstall --yes"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Uninstall);
		try {
			process.exitCode = await runUninstall({
				yes: flags.yes,
				confirm: question => confirmImport(question, false),
				npm: $which("npm") ?? undefined,
			});
		} catch (error) {
			process.stderr.write(`Uninstall failed: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
