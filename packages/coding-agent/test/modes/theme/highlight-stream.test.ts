import { afterAll, expect, it } from "bun:test";
import { plainRows } from "@thesiclab/trailcam-tui/testing/cells";
import { renderMarkdown } from "@thesiclab/trailcam-tui/text/markdown/index";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@thesiclab/trailcam-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

it("renders a streaming lua fence without aborting", () => {
	const rows = renderMarkdown("```lua\nlocal x = 1\nmore", 80, { theme: loadThemeSync("dark"), stream: true });
	expect(plainRows(rows).join("\n")).toContain("local x = 1");
});
