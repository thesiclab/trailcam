/**
 * List and manage local skills.
 */
import { Args, Command, Flags, formatCliText } from "@thesiclab/trailcam-utils/cli";
import { skillHelp as commandHelp } from "../cli/command-help";
import { runSkillCommand, SKILL_ACTIONS, SKILL_USAGE, type SkillAction } from "../cli/skill-cli";

export default class Skill extends Command {
	static description = commandHelp.description;
	static aliases = ["skills"];

	static args = {
		action: Args.string({ description: "Skill action", required: false, options: SKILL_ACTIONS }),
		targets: Args.string({
			description: "Names, directories, or action arguments",
			required: false,
			multiple: true,
		}),
	};

	static flags = {
		global: Flags.boolean({ char: "g", description: "Use the user-global skills.json (uninstall)" }),
		json: Flags.boolean({ description: "Output JSON (list)" }),
	};

	static examples = [
		"trailcam skill list",
		"trailcam skill version minor ./skills/pdf-tools",
		"trailcam skill uninstall @alice/pdf-tools",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Skill);
		if (!args.action) {
			process.stdout.write(formatCliText(SKILL_USAGE));
			return;
		}
		const exitCode = await runSkillCommand({
			action: args.action as SkillAction,
			args: args.targets ?? [],
			cwd: process.cwd(),
			flags: { global: flags.global, json: flags.json },
		});
		if (exitCode !== 0) process.exitCode = exitCode;
	}
}
