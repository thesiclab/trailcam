/** @jsxImportSource @thesiclab/trailcam-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@thesiclab/trailcam-tui/testing/terminal";
import { withImageGutter } from "@thesiclab/trailcam-tui/driver/images/viewport";
import { paintNode, staticEnvironment } from "@thesiclab/trailcam-tui/term/paint";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { bgOpen } from "../../../../src/ui/styles/messages/fill";
import { labTheme } from "../../../../src/ui/scene/lab";
import { SpeakerFrame } from "../../../../src/ui/transcript/messages/speaker-frame";
import { UserMessage, type UserMessageModel } from "../../../../src/ui/transcript/messages/user-message";
import { single } from "./harness";

const theme = loadThemeSync("dark");
const AT = new Date(2026, 0, 2, 9, 5).getTime();

function prompt(model: Partial<UserMessageModel>, width: number, onPage = true, unnamed = false) {
	const node = single(
		<SpeakerFrame speaker="user" at={() => AT} unnamed={unnamed}>
			<UserMessage model={{ richText: ["Ship it"], ...model }} />
		</SpeakerFrame>,
	);
	const block = paintNode(staticEnvironment(onPage ? labTheme(theme) : theme), node, width);
	return { ...block, text: block.rows.map(row => stripEscapes(row).trimEnd()) };
}

test("the time and name stand beside the text from 84 columns and above it below that", () => {
	expect(prompt({}, 84).text[1]).toStartWith(" 09:05  You      │ Ship it");
	expect(prompt({}, 83).text[0]).toStartWith("╭ 09:05  You ─");
	expect(prompt({}, 83).text[1]).toStartWith("│ Ship it");
});

test("a message the user did not write has its time but not their name", () => {
	expect(prompt({}, 83, true, true).text[0]).toStartWith("╭ 09:05 ─");
});

test("the prompt gets the lab fill inside its frame and keeps its original look elsewhere", () => {
	const framed = prompt({}, 84);
	expect(framed.rows[1]).toContain(bgOpen(labTheme(theme), "userMessageBg"));
	expect(framed.copyRows?.[1]?.text.trim()).toBe("Ship it");
	expect(framed.copyFrames).toEqual([{ top: 0, height: 3, inset: 1 }]);
	const elsewhere = prompt({}, 84, false);
	expect(elsewhere.text[0]).toStartWith("╭ → User ─");
	expect(elsewhere.rows.join("")).toContain("\x1b[48;");
});

test("words after bold, code or a chip stay strong", () => {
	const { rows } = prompt({ richText: ["a **b** `c` ", { type: "image", n: 1 }, " tail"] }, 84);
	const before = rows[1]!.slice(0, rows[1]!.indexOf("tail"));
	expect(before.lastIndexOf("\x1b[1m")).toBeGreaterThan(before.lastIndexOf("\x1b[22m"));
});

test("a quote, the steered mark and the reaction stay, and the quote's click moves with the gutter", () => {
	const { text, hits } = prompt(
		{
			replyTo: { id: "m1", excerpt: "Earlier", at: AT },
			onJumpToReply: () => {},
			liveSteered: true,
			reaction: "👍",
		},
		84,
	);
	expect(text[1]).toStartWith(" 09:05  You      │Reply to: Earlier");
	expect(text[2]).toContain("│ Ship it");
	expect(text[3]).toContain("│ * 👍");
	expect(hits?.find(hit => hit.act === "jump-to-quote")).toMatchObject({ row: 1, col: 18 });
});

test("the frame leaves a scaled heading's second row empty and respects image offsets", () => {
	const image = "\x1b]1337;File=inline=1:QQ==\x07";
	const node = single(
		<SpeakerFrame speaker="assistant" at={() => AT}>
			<rows lines={["\x1b]66;s=2;Title\x1b\\", "", image]} />
		</SpeakerFrame>,
	);
	const { rows } = paintNode(staticEnvironment(labTheme(theme)), node, 84);
	expect(rows[2]).toBe("");
	expect(withImageGutter(rows[3]!, 84, "│", 3)).toEndWith(`\x1b[22G${image}`);
});

test("keeps the same passage on screen when a framed reply rewraps", () => {
	const body = Array.from({ length: 80 }, (_, i) => `${i}`.padStart(5, "0")).join("");
	const term = createTestTerminal(
		() => ({
			main: (
				<SpeakerFrame speaker="assistant" at={() => AT}>
					<text text={body} />
				</SpeakerFrame>
			),
		}),
		{ theme: labTheme(theme), screen: () => "fullscreen", columns: 22, rows: 6, scrollbar: () => false },
	);
	try {
		term.backend.scroll("start");
		term.backend.scroll(5);
		term.render();
		expect(term.screen()[0]).toContain(body.slice(80, 100));
		term.resize(42, 6);
		expect(term.screen()[0]).toContain(body.slice(80, 120));
	} finally {
		term.dispose();
	}
});

for (const name of ["dark", "light"]) {
	test(`assistant box uses the ${name} lab border without a prompt fill`, () => {
		const page = labTheme(loadThemeSync(name));
		const node = single(
			<SpeakerFrame speaker="assistant" at={() => AT}>
				<rows lines={["Ready"]} />
			</SpeakerFrame>,
		);
		const { rows } = paintNode(staticEnvironment(page), node, 48);
		expect(rows[0]).toContain(page.fg("border", "╭"));
		expect(stripEscapes(rows[0]!)).toStartWith("╭ 09:05  Trailcam ");
		expect(stripEscapes(rows[2]!)).toEndWith("╯");
		expect(rows.join("")).not.toContain("\x1b[48;");
		expect(rows.map(row => Bun.stringWidth(stripEscapes(row)))).toEqual([48, 48, 48]);
	});
}
