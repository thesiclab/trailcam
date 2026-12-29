/**
 * Fullscreen interactive git TUI: split-pane diff viewer with minimap, file
 * staging sidebar, and generated or manual commit composer.
 */

import { getProjectDir } from "@thesiclab/trailcam-utils";
import { Args, Command, Flags } from "@thesiclab/trailcam-utils/cli";
import { gitHelp as commandHelp } from "../cli/command-help";
import { runGitTui } from "../cli/git-tui";
import { Settings, settings } from "../config/settings";

import { themePreferences } from "../modes/settings";
import { initTheme } from "../ui/theme/service";

export default class Git extends Command {
	static description = commandHelp.description;

	static args = {
		revision: Args.string({
			description: "Pin the view to one commit (any revision, e.g. HEAD~2 or a sha)",
			required: false,
		}),
	};

	static flags = {
		dir: Flags.string({ char: "C", description: "Run in another directory instead of the current one" }),
	};

	static examples = ["trailcam git", "trailcam git HEAD~2", "trailcam git -C ~/projects/app"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Git);
		if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
			console.error("trailcam git is interactive and requires a TTY");
			process.exit(1);
		}
		// Load settings first so the user's configured theme/symbol preset apply
		// exactly like interactive mode (bare initTheme falls back to built-ins).
		await Settings.init({ cwd: getProjectDir() });
		initTheme(themePreferences(settings));
		await runGitTui({ cwd: flags.dir, revision: args.revision });
	}
}
