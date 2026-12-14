import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { getCustomThemesDir } from "@oh-my-pi/pi-utils/dirs";
import { isEexist } from "@oh-my-pi/pi-utils/fs-error";
import { guards } from "./guards";
import { trailcamThemes } from "./themes";

export default async function trailcam(pi: ExtensionAPI): Promise<void> {
	guards(pi);
	const directory = getCustomThemesDir();
	await fs.mkdir(directory, { recursive: true });
	await Promise.all(
		Object.values(trailcamThemes).map(async theme => {
			try {
				await fs.writeFile(path.join(directory, `${theme.name}.json`), JSON.stringify(theme, null, "\t") + "\n", {
					flag: "wx",
				});
			} catch (error) {
				if (!isEexist(error)) throw error;
			}
		}),
	);

	const settings = pi.pi.settings;
	for (const [id, value] of [
		["theme.dark", trailcamThemes.dark.name],
		["theme.light", trailcamThemes.light.name],
		["tui.colorfulMarkdown", false],
	] as const) {
		const setting = lookup(id);
		if (setting && !setting.isConfigured(settings)) setting.override(settings, value);
	}
}
