/** @jsxImportSource @thesiclab/trailcam-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, type JSXNode, resolveChildren } from "@thesiclab/trailcam-tui";
import { paintNode, releasePaintCache, staticEnvironment } from "@thesiclab/trailcam-tui/term/paint";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import "../../../src/ui/styles/welcome";
import { EVIDENCE_INTRO_MS, SCENE_ROWS } from "../../../src/ui/welcome/evidence";
import { sightingAt } from "../../../src/ui/welcome/stamp";
import type { WelcomeLook } from "../../../src/ui/welcome/welcome";

const env = staticEnvironment(loadThemeSync("dark"));
/** A local wall-clock launch, 03:14 avoided so the photo is not the sharp 3 AM egg unless asked. */
const sighting = sightingAt(new Date(2026, 11, 10, 22, 14, 7), 0);
const SHORT_TIP = "Press ctrl+r to search your prompt history";
const LONG_TIP =
	"Run `trailcam auth-broker serve` once and every machine pulls live tokens over the wire; refresh keys never leave the host, and the gateway fronts it as a drop-in proxy any OpenAI-compatible client can hit";

function look(overrides: Partial<WelcomeLook> = {}): WelcomeLook {
	return { version: "19.4.11", update: null, introStart: null, sighting, tip: SHORT_TIP, ...overrides };
}

function paint(tree: JSXNode, width: number): readonly string[] {
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(tree)();
			if (!node) throw new Error("welcome card did not render a node");
			try {
				return paintNode(env, node, width).rows;
			} finally {
				releasePaintCache(node);
			}
		} finally {
			dispose();
		}
	});
}

const card = (term: WelcomeLook, width: number) => paint(<card role="omp.welcome" term={term} />, width);
const plain = (rows: readonly string[]) => rows.map(row => Bun.stripANSI(row).trimEnd());

describe("EVIDENCE welcome card", () => {
	test("never paints past the terminal's last column, at any width", () => {
		for (const width of [10, 30, 41, 44, 50, 59, 60, 79, 80, 120, 133, 160, 240]) {
			for (const row of card(look({ tip: LONG_TIP, isNew: true }), width)) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(width - 1);
			}
		}
	});

	test("fits the photo and the stamp in eleven rows at 80 columns, the short tip inside the photo", () => {
		const rows = plain(card(look(), 80));
		expect(rows).toHaveLength(SCENE_ROWS + 1);
		expect(rows.findIndex(row => row.includes("Tip: Press ctrl+r"))).toBeGreaterThan(0);
		expect(rows[SCENE_ROWS]).toContain("TRAILCAM v19.4.11");
		expect(rows[SCENE_ROWS]).toContain("2026-12-10 22:14:07");
	});

	test("keeps the wordmark in an 80-column fullscreen, one column short for the scrollbar", () => {
		const rows = plain(card(look(), 79));
		expect(rows[2]).toContain("▀▀█▀▀ █▀▀▀▄");
	});

	test("moves a tip that would crowd the photo under the stamp, hanging under its first word", () => {
		const rows = plain(card(look({ tip: LONG_TIP }), 80));
		expect(rows[SCENE_ROWS]).toContain("TRAILCAM");
		expect(rows[SCENE_ROWS + 1]).toBe("");
		const tip = rows.slice(SCENE_ROWS + 2);
		expect(tip.length).toBeGreaterThan(1);
		expect(tip[0]).toMatch(/^ {3}Tip: Run/);
		const bodyColumn = tip[0]!.indexOf("Run");
		for (const line of tip.slice(1)) expect(line.search(/\S/)).toBe(bodyColumn);
	});

	test("the intro changes colours only: every row keeps its width and the text stays put", () => {
		const start = 1_000;
		env.setNow(start);
		try {
			for (const width of [44, 80, 160]) {
				const rest = card(look(), width);
				const firing = card(look({ introStart: start - EVIDENCE_INTRO_MS / 4 }), width);
				const dark = card(look({ introStart: start }), width);
				for (const frame of [firing, dark]) {
					expect(frame.map(visibleWidth)).toEqual(rest.map(visibleWidth));
					expect(plain(frame).at(-1)).toBe(plain(rest).at(-1));
				}
			}
		} finally {
			env.setNow(0);
		}
	});

	test("narrow terminals get the stamp alone", () => {
		const rows = plain(card(look(), 30));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("TRAILCAM");
	});
});

describe("one-line header", () => {
	test("is the stamp row alone, with the version and the launch time", () => {
		const rows = plain(paint(<card role="omp.welcome.stamp" term={look()} />, 80));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatch(/^ {2}TRAILCAM v19\.4\.11 .*2026-12-10 22:14:07$/);
	});
});
