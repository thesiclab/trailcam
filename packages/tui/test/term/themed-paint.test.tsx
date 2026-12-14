/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";

const looks = new WeakMap<Theme, Theme>();
/** Accent green on dark themes, magenta on light ones. */
function look(theme: Theme): Theme {
	let out = looks.get(theme);
	if (!out) {
		out = (theme as ResolvedTheme).withColors({ accent: theme.dark ? "#00ff00" : "#ff00ff" });
		looks.set(theme, out);
	}
	return out;
}

defineRolePainter("col", "test.themed", (node, cx) => cx.themed(look).paint(node.children()[0]!, cx.width));

test("a themed context paints its subtree in the look of the active theme, following theme changes", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const view = (
		<col role="test.themed">
			<text spans={[{ s: "accent", t: "lit" }]} />
		</col>
	) as unknown as UiNode;
	expect(renderBlock(view, 10, { env }).rows[0]).toContain("\x1b[38;2;0;255;0m");
	env.setTheme(loadThemeSync("light"));
	expect(renderBlock(view, 10, { env }).rows[0]).toContain("\x1b[38;2;255;0;255m");
});
