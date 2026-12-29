import type * as SqliteLocks from "@thesiclab/trailcam-natives/sqlite-locks";
import { Args, Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { $which } from "@thesiclab/trailcam-utils/which";
import { updateHelp as commandHelp } from "../cli/command-help";
import type * as PluginCli from "../cli/plugin-cli";
import { runTrailcamUpdate } from "../trailcam/update";
import { fetchTrailcamVersion, trailcamUpdateMessage } from "../trailcam/update-notice";
import type * as ThemeService from "../ui/theme/service";

export default class Update extends Command {
	static description = commandHelp.description;
	static flags = {
		force: Flags.boolean({ char: "f", description: "Force update", default: false }),
		check: Flags.boolean({ char: "c", description: "Check for updates without installing", default: false }),
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
		rc: Flags.boolean({
			description: "Install the newest release candidate, or the one named after it",
			default: false,
		}),
		nightly: Flags.boolean({ description: "Install the nightly build", default: false }),
		version: Flags.string({ description: "Install this Trailcam version" }),
	};
	static args = {
		release: Args.string({ description: "With --rc: the release candidate, for example 1.3.5-rc.1" }),
	};

	static examples = [
		"trailcam update",
		"trailcam update --rc",
		"trailcam update --rc 1.3.5-rc.1",
		"trailcam update --nightly",
		"trailcam update --version 1.3.4",
		"trailcam update --check",
		"trailcam update --plugins --check",
	];

	async run(): Promise<void> {
		const { flags, args } = await this.parse(Update);
		if (flags.plugins) {
			const { installSqliteLockShim }: typeof SqliteLocks = require("@thesiclab/trailcam-natives/sqlite-locks");
			installSqliteLockShim();
			// The package exports utils/* for import only; require() cannot resolve it (Trailcam #23 follow-up).
			const { installGlobalProxyFetch } = await import("@thesiclab/trailcam-ai/utils/proxy");
			installGlobalProxyFetch();
			const { initTheme }: typeof ThemeService = require("../ui/theme/service");
			initTheme();
			const { runPluginCommand }: typeof PluginCli = require("../cli/plugin-cli");
			await runPluginCommand({ action: "upgrade", args: [], flags: flags.check ? { dryRun: true } : {} });
			return;
		}

		try {
			if (flags.check) {
				const latest = await fetchTrailcamVersion();
				process.stdout.write(`${trailcamUpdateMessage(latest) ?? "No newer Trailcam release."}\n`);
				return;
			}
			process.exitCode = await runTrailcamUpdate({
				force: flags.force,
				rc: flags.rc,
				rcVersion: args.release,
				nightly: flags.nightly,
				version: flags.version,
				entry: Bun.main,
				bun: process.execPath,
				npm: $which("npm") ?? undefined,
			});
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
