/** @jsxImportSource @thesiclab/trailcam-tui */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import type { UiNode } from "@thesiclab/trailcam-tui";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { parseHtmlForm } from "../src/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel } from "../src/ui/forms/html-form";
import { initTheme } from "../src/ui/theme/service";
import { SpeakerFrame } from "../src/ui/transcript/messages/speaker-frame";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { ToolDetails } from "../src/ui/transcript/tool-details";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const ERASE_SCROLLBACK = "\x1b[3J";

for (const appearance of ["dark", "light"] as const) {
	it(`uses the ${appearance} terminal's default background around the woods and chat`, async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const previous = currentTheme();
		const term = createModeTerminal({ columns: 160, rows: 40 });
		try {
			// Until the terminal answers, use the selected theme; its appearance intentionally disagrees.
			setCurrentTheme(loadThemeSync(appearance === "dark" ? "light" : "dark"));
			term.frame.screen.set("fullscreen");
			term.frame.splitDetails.set(true);
			term.frame.shell.transcript.append(() => (
				<SpeakerFrame speaker="user" at={() => undefined}>
					<text>Sample prompt</text>
				</SpeakerFrame>
			));
			term.frame.shell.transcript.append(() => <text>Sample response</text>);
			const { transcript, sidePane } = term.frame.shell;
			const details = new ToolDetails(transcript.nodes);
			sidePane.set(columns => details.pane(columns));
			const call = new ToolCall({ id: "sample", name: "read", args: { path: "sample.txt" } });
			call.updateResult({ content: [{ type: "text", text: "Sample contents" }], isError: false }, false);
			transcript.append(() =>
				details.row(
					call,
					() => call.id,
					(<ToolBlock call={call} />) as UiNode,
					() => true,
				),
			);
			await term.start();
			await term.waitFor(rows => rows.some(row => row.includes("Sample contents")));
			await term.frame.shell.nextFrame();

			// Inspect the cells produced by the actual driver bytes: null is default, not black or white.
			const cell = (word: string) => {
				const rows = term.screen();
				const y = rows.findIndex(row => row.includes(word));
				expect(y).toBeGreaterThanOrEqual(0);
				return term.engine.cell(rows[y]!.indexOf(word), y)!;
			};
			expect(cell("Sample response").fg).toEqual({ rgb: appearance === "dark" ? 0x131416 : 0xecebe6 });
			const photo = term.engine.cell(0, 1)!.bg;
			const selected = cell("Chat").bg;
			expect(photo).not.toBeNull();
			expect(selected).not.toBeNull();
			term.feed(appearance === "dark" ? "\x1b]11;rgb:0000/0000/0000\x07" : "\x1b[?997;2n");
			await term.frame.shell.nextFrame();
			expect(cell("Home")).toMatchObject({ bg: null, fg: { rgb: appearance === "dark" ? 0xf4f0d9 : 0x202e2b } });
			expect(cell("Chat").bg).toEqual(selected);
			expect(cell("TRAILCAM").bg).toBeNull();
			expect(cell("Each open chat")).toMatchObject({
				bg: null,
				fg: { rgb: appearance === "dark" ? 0xb6c8be : 0x435956 },
			});
			expect(term.engine.cell(0, 1)!.bg).toEqual(photo);
			expect(cell("ALL QUIET").bg).not.toBeNull();
			expect(cell("Sample prompt").bg).toEqual({ rgb: appearance === "dark" ? 0x303237 : 0xd6d6d1 });
			expect(cell("Sample response")).toMatchObject({
				bg: null,
				fg: { rgb: appearance === "dark" ? 0xecebe6 : 0x131416 },
			});
			expect(cell("next tab").bg).toBeNull();
			expect(cell("Tool calls, live")).toMatchObject({
				bg: null,
				fg: { rgb: appearance === "dark" ? 0xa4a6ab : 0x55585e },
			});
			const rows = term.screen();
			const y = rows.findIndex(row => row.includes("Sample contents"));
			const x = rows[y]!.indexOf("Sample contents");
			expect(x).toBeGreaterThan(80);
			expect(term.engine.cell(x, y)).toMatchObject({
				bg: null,
				fg: { rgb: appearance === "dark" ? 0xecebe6 : 0x131416 },
			});
			expect(term.engine.cell(x + "Sample contents".length + 1, y)!.bg).toBeNull();
			expect(term.engine.cell(159, y)!.bg).toBeNull();
		} finally {
			await term.frame.shell.stop();
			term.dispose();
			resetSettingsForTest();
			setCurrentTheme(previous);
		}
	});
}

describe("fullscreen screen mode", () => {
	let term: ModeTerminal;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		term = createModeTerminal({ columns: 60, rows: 16 });
		term.frame.screen.set("fullscreen");
		await term.start();
		for (let i = 0; i < 40; i++) term.frame.shell.transcript.append(() => <rows lines={[`line ${i}`]} />);
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
	});

	afterEach(async () => {
		await term.frame.shell.stop();
		term.dispose();
		resetSettingsForTest();
	});

	it("scrolls the transcript above a pinned, editable composer, stays there on Enter and follows again on Ctrl+End", async () => {
		expect(term.engine.isMainScreen).toBe(false);
		const bottom = term.screen().at(-1);
		term.press("pageup");
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		expect(term.screen().at(-1)).toBe(bottom);
		term.type("draft");
		await term.waitFor(() => term.frame.composer.text() === "draft");
		expect(!term.screen().some(row => row.includes("line 39"))).toBe(true);
		const top = term.screen()[0];
		term.press("enter");
		await term.waitFor(() => term.frame.composer.text() === "");
		await term.settle();
		expect(term.screen()[0]).toBe(top);
		term.press("ctrl+end");
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
		expect(term.screen().some(row => row.includes("lines below"))).toBe(false);
	});

	it("finds older transcript text without editing or submitting the draft", async () => {
		term.type("unsent");
		term.feed("\x1b/");
		term.type("line 12");
		await term.waitFor(rows => rows.some(row => row.includes("line 12")) && rows.some(row => row.includes("1/1")));
		expect(term.frame.composer.text()).toBe("unsent");
		term.press("escape");
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
		term.type("!");
		expect(term.frame.composer.text()).toBe("unsent!");
	});

	it("jumps between user prompts, skipping intervening output", async () => {
		for (let i = 0; i < 3; i++) {
			term.frame.shell.transcript.append(() => <text>{`prompt ${i}`}</text>, { prompt: true });
			term.frame.shell.transcript.append(() => (
				<rows lines={Array.from({ length: 20 }, (_, j) => `reply ${i}:${j}`)} />
			));
		}
		await term.waitFor(rows => rows.some(row => row.includes("reply 2:19")));
		for (const [key, prompt] of [
			["alt+pageup", "prompt 2"],
			["alt+pageup", "prompt 1"],
			["alt+pagedown", "prompt 2"],
		]) {
			term.press(key);
			await term.waitFor(rows => rows.slice(0, 2).some(row => row.includes(prompt)));
		}
	});

	it("reports the wheel and scrolls with it", async () => {
		term.mouse({ x: 2, y: 2, button: "wheel-up" });
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		term.mouse({ x: 2, y: 2, button: "wheel-down" });
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
	});

	it("scrolls a tall ask card with the wheel and hands the wheel to the transcript at the card's edge", async () => {
		const items = Array.from({ length: 20 }, (_, i) => `<li>R${i + 1}</li>`).join("");
		const model = new HtmlFormModel(
			parseHtmlForm(
				`<form><fieldset><legend>Pick</legend><ul>${items}</ul><label><input type="radio" name="a" value="x" checked> Alpha</label><label><input type="radio" name="a" value="y"> Beta</label></fieldset></form>`,
			),
			{ onSubmit: () => {}, onCancel: () => {} },
		);
		term.frame.shell.dock.slot("ask").set(() => <HtmlFormDialog model={model} terminalRows={() => 12} />);
		await term.waitFor(rows => rows.some(row => row.includes("Alpha")));
		const marks = () =>
			term.screen().flatMap(row => {
				const mark = /\bR(\d+)\b/.exec(row);
				return mark ? [Number(mark[1])] : [];
			});
		const card = () => {
			const rows = term.screen();
			return rows.slice(
				rows.findIndex(row => row.startsWith("╭")),
				rows.findIndex(row => row.startsWith("╰")) + 1,
			);
		};
		const wheelUp = () =>
			term.mouse({ x: 4, y: term.screen().findIndex(row => row.startsWith("╭")) + 2, button: "wheel-up" });
		wheelUp();
		await term.waitFor(() => marks().length > 0);
		const top = marks()[0]!;
		wheelUp();
		await term.waitFor(() => marks()[0] === top - 3);
		for (let tick = 0; tick < 10 && marks()[0] !== 1; tick++) {
			const was = marks()[0];
			wheelUp();
			await term.waitFor(() => marks()[0] !== was);
		}
		expect(marks()[0]).toBe(1);
		expect(term.screen().some(row => row.includes("line 39"))).toBe(true);
		const edge = card();
		wheelUp();
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		expect(card()).toEqual(edge);
	});

	it("leaves the whole transcript on the normal screen at exit without erasing scrollback", async () => {
		await term.frame.shell.stop();
		expect(term.engine.isMainScreen).toBe(true);
		const text = term.text();
		expect(text).toContain("line 0");
		expect(text).toContain("line 39");
		expect(term.memory.output.join("")).not.toContain(ERASE_SCROLLBACK);
	});
});
