/** @jsxImportSource @thesiclab/trailcam-tui */
import { expect, test } from "bun:test";
import { paintNode, staticEnvironment } from "@thesiclab/trailcam-tui/term/paint";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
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
	expect(prompt({}, 84).text).toEqual([" 09:05  You       Ship it"]);
	expect(prompt({}, 83).text).toEqual([" 09:05  You", " Ship it"]);
});

test("a message the user did not write has its time but not their name", () => {
	expect(prompt({}, 83, true, true).text).toEqual([" 09:05", " Ship it"]);
});

test("the prompt has no fill on the page and keeps its box and fill elsewhere", () => {
	expect(prompt({}, 84).rows.join("")).not.toContain("\x1b[48;");
	const elsewhere = prompt({}, 84, false);
	expect(elsewhere.text[0]).toStartWith("╭ → User ─");
	expect(elsewhere.rows.join("")).toContain("\x1b[48;");
});

test("words after bold, code or a chip stay strong", () => {
	const { rows } = prompt({ richText: ["a **b** `c` ", { type: "image", n: 1 }, " tail"] }, 84);
	const before = rows[0]!.slice(0, rows[0]!.indexOf("tail"));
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
	expect(text).toEqual([" 09:05  You      Reply to: Earlier", "                  Ship it", "                  * 👍"]);
	expect(hits?.find(hit => hit.act === "jump-to-quote")).toMatchObject({ row: 0, col: 17 });
});
