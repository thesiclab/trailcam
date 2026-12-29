/** @jsxImportSource @thesiclab/trailcam-tui */
import { afterEach, describe, expect, it } from "bun:test";
import { createTestTerminal, type TestTerminal } from "../../src/testing/terminal";

const lines = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name} ${i}`);

describe("a fullscreen session with a head, a foot and a side pane", () => {
	let term: TestTerminal;
	const heights: number[] = [];
	const scrolled: number[] = [];
	const build = (columns: number, rows: number) => {
		heights.length = scrolled.length = 0;
		term = createTestTerminal(
			() => ({
				head: <rows lines={["HEAD"]} />,
				main: <rows lines={lines("chat", 60)} />,
				dock: <rows lines={["dock"]} />,
				foot: <rows lines={["FOOT"]} />,
			}),
			{
				columns,
				rows,
				screen: () => "fullscreen",
				wheelLines: () => 1,
				sidePane: width => ({
					width: width < 60 ? width : 20,
					scroll: by => scrolled.push(by),
					rows: (_, height) => {
						heights.push(height);
						return { rows: Array.from({ length: height }, (_, i) => `|pane ${i}`) };
					},
				}),
			},
		);
	};
	afterEach(() => term.dispose());

	it("runs the pane beside the chat and the dock, with the head and foot across", () => {
		build(80, 12);
		const screen = term.screen();
		expect(screen[0]).toBe("HEAD");
		expect(screen.at(-1)).toBe("FOOT");
		expect(screen.at(-2)).toMatch(/^dock {56}\|pane 9$/);
		expect(heights.at(-1)).toBe(10);
	});

	it("scrolls the side under the pointer, counted from under the head", () => {
		build(80, 12);
		term.mouse({ row: 10, col: 70, button: "wheel-up", action: "press", mods: [] });
		expect(scrolled).toEqual([-1]);
		expect(term.screen()[1]).toContain("chat 51");
		term.mouse({ row: 1, col: 3, button: "wheel-up", action: "press", mods: [] });
		expect(term.screen()[1]).toContain("chat 50");
		expect(scrolled).toEqual([-1]);
	});

	it("keeps the dock under a pane that covers the chat", () => {
		build(50, 12);
		expect(term.screen().at(-2)).toBe("dock");
		expect(term.screen()[1]).toBe("|pane 0");
	});
});
