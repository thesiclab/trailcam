import type * as SqliteLocks from "@oh-my-pi/pi-natives/sqlite-locks";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { $which } from "@oh-my-pi/pi-utils/which";
import { updateHelp as commandHelp } from "../cli/command-help";
import type * as PluginCli from "../cli/plugin-cli";
import { hasAgentProgram, updateAgentProgram } from "../trailcam/agent-launcher";
import { fetchTrailcamVersion, trailcamInstallArgs, trailcamUpdateMessage } from "../trailcam/update-notice";
import type * as ThemeService from "../ui/theme/service";

export default class Update extends Command {
	static description = commandHelp.description;
	static flags = {
		force: Flags.boolean({ char: "f", description: "Force update", default: false }),
		check: Flags.boolean({ char: "c", description: "Check for updates without installing", default: false }),
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
	};

	static examples = ["trailcam update", "trailcam update --check", "trailcam update --plugins --check"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Update);
		if (flags.plugins) {
			const { installSqliteLockShim }: typeof SqliteLocks = require("@oh-my-pi/pi-natives/sqlite-locks");
			installSqliteLockShim();
			// The package exports utils/* for import only; require() cannot resolve it (Trailcam #23 follow-up).
			const { installGlobalProxyFetch } = await import("@oh-my-pi/pi-ai/utils/proxy");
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

			// Select one exact release before changing either copy; the latest tag can move between installs.
			const version = (await hasAgentProgram()) ? await fetchTrailcamVersion() : undefined;
			const args = trailcamInstallArgs({
				entry: Bun.main,
				bun: process.execPath,
				npm: $which("npm") ?? undefined,
				force: flags.force,
				version,
			});
			const child = Bun.spawn(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
			process.exitCode = await child.exited;
			if (process.exitCode === 0 && version !== undefined) await updateAgentProgram(version);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
