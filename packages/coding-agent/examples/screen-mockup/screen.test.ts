import { afterEach, expect, test } from "bun:test";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { mockupSurface, screenWheel } from "./app";
import { Screen } from "./screen";

let term: TestTerminal | undefined;
afterEach(() => term?.dispose());

function open(columns: number, rows: number) {
	const screen = new Screen(() => Date.UTC(2026, 11, 28, 20));
	const terminal = createTestTerminal(() => ({}), {
		surface: mockupSurface(screen),
		columns,
		rows,
		theme: loadThemeSync("longstep-night"),
		screen: () => "fullscreen",
		intercept: event => screenWheel(screen, event),
	});
	term = terminal;
	const run = (seconds: number) => {
		for (let i = 0; i < seconds * 10; i++) screen.story.tick(100);
		terminal.render();
	};
	const click = (words: string) => {
		const row = terminal.screen().findIndex(line => line.includes(words));
		expect(row).toBeGreaterThanOrEqual(0);
		const at = { row, col: terminal.screen()[row]!.indexOf(words), button: "left", mods: [] } as const;
		terminal.mouse({ ...at, action: "press" });
		terminal.mouse({ ...at, action: "release" });
	};
	/** Everything on screen as one run of words, however it wraps. */
	const text = () => terminal.screen().join(" ").replace(/\s+/g, " ");
	return { terminal, screen, run, click, text };
}

for (const [columns, rows] of [
	[160, 45],
	[110, 34],
	[70, 28],
	[60, 20],
] as const)
	test(`${columns} columns: the job stops for a question and an approval, and each answer moves it on`, () => {
		const { terminal, run, click, text } = open(columns, rows);
		terminal.press("enter");
		run(60);
		for (const words of ["NEEDS YOU", "Keep them signed in", "Sign everyone out once", "quit"])
			expect(text()).toContain(words);
		terminal.press("2");
		run(60);
		for (const words of ["git push -u origin", "Allow this push", "Don't push"]) expect(text()).toContain(words);
		click("Allow this push");
		expect(text()).not.toContain("NEEDS YOU");
		run(60);
		expect(text()).toContain("All quiet");
		expect(text()).toContain("Everyone signs in once more");
	});

test("a page and the approval share the screen, and closing the page puts the chat back", () => {
	const { terminal, run, text } = open(70, 28);
	terminal.press("enter");
	run(60);
	terminal.press("1");
	run(60);
	terminal.press("pageUp");
	const before = terminal.screen();
	terminal.press("tab");
	expect(text()).toContain("[Changes 3]");
	expect(text()).toContain("git push -u origin");
	terminal.press("escape");
	expect(terminal.screen()).toEqual(before);
});

test("a line opened while the job runs stays where it is", () => {
	const { terminal, run, click } = open(110, 34);
	terminal.press("enter");
	run(10);
	click("Reproduced the loop");
	const at = terminal.screen().findIndex(line => line.includes("bun test test/login.test.ts"));
	expect(at).toBeGreaterThan(0);
	run(60);
	expect(terminal.screen()[at]).toContain("bun test test/login.test.ts");
});

test("refusing the push stops the job, and a number inside a message is text, not an answer", () => {
	const { terminal, run, text } = open(110, 34);
	terminal.press("enter");
	run(60);
	terminal.press("1");
	run(60);
	terminal.type("push 1 file");
	expect(text()).toContain("push 1 file");
	expect(text()).toContain("NEEDS YOU");
	terminal.press("ctrl+u");
	terminal.press("3");
	run(60);
	expect(text()).toContain("Stopped by you");
	expect(text()).not.toContain("#212");
});
