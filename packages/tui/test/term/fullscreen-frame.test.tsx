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

	it("puts the text between margins, with a thumb but no track, and copies from its columns", () => {
		const copied: string[] = [];
		term = createTestTerminal(
			() => ({
				head: <rows lines={["HEAD"]} />,
				main: <rows lines={lines("chat", 60)} />,
				dock: <rows lines={["dock"]} />,
				foot: <rows lines={["FOOT"]} />,
			}),
			{
				columns: 80,
				rows: 20,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
				page: () => ({ bg: "", fg: "", text: () => ({ left: 10, width: 60, chat: 60 }) }),
			},
		);
		const screen = term.screen();
		expect(screen[0]).toBe("HEAD");
		expect(screen[1]).toBe("");
		expect(screen.at(-1)).toBe(`${" ".repeat(10)}FOOT`);
		expect(screen.at(-2)).toBe(`${" ".repeat(10)}dock`);
		expect(screen.join("\n")).not.toContain("│");
		const row = screen.findIndex(line => line.includes("┃"));
		expect(screen[row]!.indexOf("┃")).toBe(70);
		const at = screen.findIndex(line => line.includes("chat 50"));
		term.mouse({ row: at, col: 10, button: "left", action: "press", mods: [] });
		term.mouse({ row: at, col: 16, button: "left", action: "drag", mods: [] });
		term.mouse({ row: at, col: 16, button: "left", action: "release", mods: [] });
		expect(copied).toEqual(["chat 50"]);
	});
});
