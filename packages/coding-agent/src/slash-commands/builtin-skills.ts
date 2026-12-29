import { errorMessage, pluralize } from "@thesiclab/trailcam-utils";
import {
	deleteManagedSkill,
	getManagedSkillsDir,
	listManagedSkills,
	type ManagedSkillEntry,
} from "../autolearn/managed-skills";
import { subcommands } from "./helpers/spec-handlers";
import { formatInstalledSkills, listInstalledSkills } from "../skillshare/installed";
import { shortenPath } from "../utils/render-utils";
import { clearSubmittedText } from "./helpers/draft";
import { parseSubcommand } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

const USAGE = [
	"Skill commands:",
	"  /skills installed       List skill packages installed from a registry",
	"",
	"Learned (auto-learn managed) skills:",
	"  /skills learned         Review learned skills and their provenance",
	"  /skills forget <name>   Delete a learned skill",
].join("\n");

/** Render the `/skills learned` review listing: each managed skill with its provenance. */
function formatManagedSkills(entries: readonly ManagedSkillEntry[]): string {
	const root = shortenPath(getManagedSkillsDir());
	if (entries.length === 0) return `No learned skills in ${root}.`;
	const lines = [`Learned skills (${root}):`];
	for (const entry of entries) {
		lines.push(`  ${entry.name} — ${entry.description || "(no description)"}`);
		const provenance = entry.provenance;
		if (!provenance) {
			lines.push("    no provenance recorded");
			continue;
		}
		const details = [`updated ${provenance.updated.slice(0, 10)} via ${provenance.generator}`];
		if (provenance.created) details.push(`created ${provenance.created.slice(0, 10)}`);
		details.push(`${provenance.sessions.length} ${pluralize("session", provenance.sessions.length)}`);
		lines.push(`    ${details.join(" · ")}`);
		if (provenance.projects.length > 0) {
			lines.push(`    projects: ${provenance.projects.map(project => shortenPath(project)).join(", ")}`);
		}
		const latestSession = provenance.sessions.at(-1);
		if (latestSession) lines.push(`    latest session: ${latestSession}`);
	}
	return lines.join("\n");
}

export const BUILTIN_SKILLS_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "skills",
		icon: "skill",
		description: "List installed skill packages; review learned skills",
		subcommands: subcommands({
			installed: "List skill packages installed from a registry",
			learned: "Review learned (auto-learn) skills and their provenance",
			forget: ["Delete a learned skill", "<name>"],
		}),
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			clearSubmittedText(runtime);
			const { verb, rest } = parseSubcommand(command.args);
			try {
				switch (verb) {
					case "installed": {
						ctx.showStatus(formatInstalledSkills(await listInstalledSkills(ctx.sessionManager.getCwd())));
						return;
					}
					case "learned": {
						ctx.showStatus(formatManagedSkills(await listManagedSkills()));
						return;
					}
					case "forget": {
						if (!rest || /\s/.test(rest)) {
							ctx.showError("Usage: /skills forget <name>");
							return;
						}
						await deleteManagedSkill(rest);
						await ctx.refreshSkillState();
						ctx.showStatus(`Forgot learned skill "${rest}".`);
						return;
					}
					case "":
					case "help":
						ctx.showStatus(USAGE);
						return;
					default:
						ctx.showError(`Unknown /skills subcommand: ${verb}\n\n${USAGE}`);
						return;
				}
			} catch (error) {
				ctx.showError(`Skills: ${errorMessage(error)}`);
			}
		},
	},
];
