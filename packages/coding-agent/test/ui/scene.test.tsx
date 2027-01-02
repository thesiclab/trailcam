/** @jsxImportSource @thesiclab/trailcam-tui */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { signal, type UiNode } from "@thesiclab/trailcam-tui";
import { createTestTerminal, type TestTerminal } from "@thesiclab/trailcam-tui/testing/terminal";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { bgSgr, fgSgr } from "@thesiclab/trailcam-tui/theme/color";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { paintHorizon, paletteOf, type View } from "../../src/ui/scene/horizon";
import { labTheme } from "../../src/ui/scene/lab";
import { Places, type Stand } from "../../src/ui/scene/page";
import { type Step, stepTitle, viewStep } from "../../src/ui/scene/steps";
import { initTheme } from "../../src/ui/theme/service";
import { Transcript } from "../../src/ui/shell/transcript";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { KeyRows, type KeysModel, Scene, type SceneModel } from "../../src/ui/scene/scene";
import type { Item17State } from "../../src/trailcam/item17-home";
import { ToolDetails } from "../../src/ui/transcript/tool-details";

beforeAll(() => {
	initTheme();
});

const call = (id: string, name: string, at: number, intent = id) =>
	new ToolCall({ id, name, args: { path: `${id}.txt`, i: intent }, timestamp: at, now: () => at });
const settle = (tool: ToolCall, at: number, isError = false) => {
	tool.setExecutionStarted(at);
	tool.updateResult({ content: [{ type: "text", text: `${tool.id} body` }], isError }, false, at + 1500);
};
const step = (...calls: ToolCall[]): Step => ({ at: calls[0]!.calledAt, calls });

for (const name of ["dark", "light"]) {
	it(`keeps ${name} lab contrast when tools and status use the terminal's background`, () => {
		const base = loadThemeSync(name);
		const theme = labTheme(base);
		expect(theme.dark).toBe(base.dark);
		for (const token of ["toolPendingBg", "toolSuccessBg", "toolErrorBg", "statusLineBg"])
			expect(theme.bg(token, "x")).toBe("\x1b[49mx\x1b[49m");
	});

	it(`keeps ${name} syntax colors in code blocks even with plain prose`, () => {
		const base = loadThemeSync(name);
		const theme = labTheme(base);
		const { rows } = renderMarkdownFrame('```ts\nconst label = "ready";\n```', 80, { theme, colorful: false });
		const code = rows.find(row => Bun.stripANSI(row).includes("const label"))!;
		expect(code).toContain(base.fg("syntaxKeyword", "const"));
		expect(code).toContain(base.fg("syntaxString", "ready"));
	});
}

describe("a step", () => {
	it("says how its calls stand and nothing it does not know", () => {
		const read = call("a", "read", 1000);
		const edit = call("b", "edit", 1000);
		settle(read, 1000);
		edit.setExecutionStarted(1000);
		expect(viewStep(step(read, edit), undefined, () => 5200)).toMatchObject({
			name: "Edit",
			status: "running",
			fact: "4.0s",
			ms: undefined,
		});
		settle(edit, 1000, true);
		expect(viewStep(step(read, edit), undefined, () => 9000)).toMatchObject({
			status: "failed",
			fact: "1 of 2 failed",
		});
		expect(viewStep(step(read), undefined, () => 9000)).toMatchObject({ name: "Read", status: "done", fact: "1.5s" });
	});

	it("waits for the user only while what is on screen holds up one of its calls", () => {
		const question = { state: "blocked", kind: "question" } as const;
		const approval = (...callIds: string[]) => ({ state: "blocked", kind: "permission", callIds }) as const;
		const ask = call("q", "ask", 1000);
		const run = call("r", "bash", 1000);
		const status = (tool: ToolCall, waiting?: Parameters<typeof viewStep>[1]) =>
			viewStep(step(tool), waiting, () => 2000);
		ask.setExecutionStarted(1000);
		expect(status(ask, question)).toMatchObject({ status: "waiting", fact: "needs you" });
		expect(status(ask).status).toBe("running");
		expect(status(run, question).status).toBe("running");
		expect(status(run, approval("r"))).toMatchObject({ status: "waiting", fact: "needs you" });
		// The call an eval made is not on the trail; the eval is.
		expect(status(run, approval("inner", "r")).status).toBe("waiting");
		expect(status(run, approval("other")).status).toBe("running");
		expect(status(run, { state: "blocked", kind: "permission" }).status).toBe("waiting");
		run.setExecutionStarted(1000);
		expect(status(run).status).toBe("running");
		settle(run, 1000, true);
		expect(status(run, approval("r")).status).toBe("failed");
	});

	it("takes its saved summary as title, else what its first call is for", () => {
		const read = call("a", "read", 1000, "Read the greeting");
		expect(stepTitle(step(read), undefined)).toBe("Read the greeting");
		expect(stepTitle(step(read), "Found the typo")).toBe("Found the typo");
	});
});

describe("the tool pane's steps", () => {
	const transcript = new Transcript();
	let details: ToolDetails;
	let term: TestTerminal;
	const captions = signal<ReadonlyMap<number, string>>(new Map());
	const add = (id: string, name: string, at: number, isStep = true) => {
		const tool = call(id, name, at);
		settle(tool, at);
		transcript.append(() =>
			details.row(
				tool,
				() => tool.id,
				(<ToolBlock call={tool} />) as UiNode,
				() => true,
				undefined,
				isStep,
			),
		);
	};
	const key = (id: string) => {
		const used = details.key({ id, kind: "press", raw: "" }, 160);
		term.render();
		return used;
	};
	const screen = () => term.screen().join("\n");

	beforeEach(() => {
		transcript.clear();
		captions.set(new Map());
		details = new ToolDetails(transcript.nodes, at => captions().get(at));
		add("one", "read", 1000);
		add("two", "grep", 1000);
		add("caught:1500", "caught answer", 1500, false);
		add("three", "bash", 2000);
		add("three:change:0", "edit", 2900);
		term = createTestTerminal(() => ({ main: () => transcript.nodes() }), {
			columns: 160,
			rows: 60,
			screen: () => "fullscreen",
			sidePane: columns => details.pane(columns),
		});
	});
	afterEach(() => term.dispose());

	it("groups calls by reply, a changed file with the call that changed it, and leaves a caught answer out", () => {
		expect(details.trail.steps().map(({ calls }) => calls.map(({ id }) => id))).toEqual([
			["one", "two"],
			["three", "three:change:0"],
		]);
		expect(screen()).toContain("caught:1500 body");
	});

	it("pins a whole step with Shift+F7/F8, a single call with F7/F8, and goes live with F9", () => {
		expect(key("shift+f7")).toBe(true);
		expect(details.trail.picked()).toBe(1);
		key("shift+f7");
		expect(details.trail.picked()).toBe(0);
		expect(screen()).toContain("Step 1 of 2");
		expect(screen()).toContain("two body");
		expect(screen()).not.toContain("three body");
		key("f7");
		expect(screen()).toContain("Pinned: read");
		expect(screen()).not.toContain("two body");
		key("f8");
		expect(screen()).toContain("Pinned: grep");
		key("f9");
		expect(details.trail.picked()).toBe(-1);
		expect(screen()).toContain("Tool calls, live");
	});

	it("heads each step with its summary once that arrives", () => {
		expect(screen()).toMatch(/│ {2}one$/m);
		captions.set(new Map([[1000, "Found the typo"]]));
		term.render();
		expect(screen()).toMatch(/│ {2}Found the typo$/m);
	});
});

describe("the chat forest", () => {
	const photo = (
		shape: "cabin" | "tower" | "pines" | "birch",
		status: "done" | "waiting" | "failed",
		steps: boolean[],
		home = true,
	) => {
		const trees = steps.map(failed => ({ grown: 1, size: 0.2, failed }));
		const view: View = {
			home,
			width: 12,
			rows: 6,
			camera: 192,
			at: [6],
			things: [{ shape, status, lit: status === "waiting", grown: 1, size: 1, ...(trees.length && { trees }) }],
			selected: 0,
			walker: undefined,
			slot: 12,
			moon: 1,
			flame: 0,
		};
		return paintHorizon(view, paletteOf(currentTheme())).join("\n");
	};

	// Half-block pixels use foreground on even lines and background on odd lines.
	function hasPixel(scene: string, color: string): boolean {
		const { depth } = currentTheme();
		return scene.includes(fgSgr(color, depth)) || scene.includes(bgSgr(color, depth));
	}

	it("keeps Home landmarks visible when step trees load beyond the first screen", () => {
		const palette = paletteOf(currentTheme());
		const shapes = ["pines", "birch", "cabin", "tower"] as const;
		const scenes = shapes.map(shape => photo(shape, "done", [false]));
		expect(new Set(scenes).size).toBe(4);
		for (const scene of scenes) expect(hasPixel(scene, palette.bright)).toBe(true);
		expect(hasPixel(photo("cabin", "done", [true]), palette.dead)).toBe(true);
	});

	it("keeps the failure visible under a waiting lantern in the smallest slot", () => {
		const palette = paletteOf(currentTheme());
		const waiting = photo("cabin", "waiting", [true]);
		expect(hasPixel(waiting, palette.dead)).toBe(true);
		// Above the cabin roof, only the lantern can supply this light.
		expect(hasPixel(waiting.split("\n")[1]!, palette.light)).toBe(true);
	});

	it("keeps a failed step visible when the following sapling shares its column", () => {
		const scene = photo("cabin", "done", [false, true, false]);
		expect(hasPixel(scene, paletteOf(currentTheme()).dead)).toBe(true);
	});

	it("keeps the History landmark before and after loading steps without changing other tabs", () => {
		for (const shape of ["birch", "cabin", "tower"] as const) {
			for (const steps of [[], [true]]) expect(photo(shape, "failed", steps)).toBe(photo(shape, "done", steps));
		}
		expect(hasPixel(photo("birch", "failed", [], false), paletteOf(currentTheme()).dead)).toBe(true);
	});

	it("switches among ten live chats by clicking and by key, including chats beyond the edge", () => {
		const picked = signal(0);
		const stand: Stand = {
			count: () => 10,
			picked,
			current: picked,
			pick: index => picked.set(index),
			view: i => ({
				name: `Chat ${i + 1}`,
				status: i === 1 ? "waiting" : i === 2 ? "running" : "done",
				fact: i === 1 ? "needs you" : i === 2 ? "running" : "open",
				shape: "pine",
				size: 1,
				grown: 1,
				lit: i === 1,
			}),
		};
		const page = { stand, body: () => ({ rows: [] }) };
		const places = new Places(
			{ home: page, kiosk: page, memory: page, helpers: page, item17: page },
			() => true,
			"chat",
			stand,
		);
		const model: SceneModel = {
			places: () => places,
			place: places.place,
			trail: () => undefined,
			item17: () => undefined,
			facts: () => undefined,
			waiting: () => undefined,
			working: () => false,
			helpers: () => 0,
			screenRows: () => 30,
			folded: () => false,
		};
		const term = createTestTerminal(() => ({ head: <Scene model={model} />, main: [] }), {
			columns: 76,
			rows: 30,
			screen: () => "fullscreen",
			onKey: key => places.navigate(key),
			reduceMotion: () => true,
		});
		try {
			const words = () => term.screen().join("\n");
			expect(words()).toContain("! needs you");
			expect(words()).toContain("▸ running");
			expect(words()).toContain("1 chat waiting in the forest");
			expect(words()).not.toContain("Chat 10");
			const row = term.screen().findIndex(line => line.includes("Chat 3"));
			term.mouse({ row, col: term.screen()[row]!.indexOf("Chat 3"), button: "left", action: "press", mods: [] });
			expect(picked()).toBe(2);
			for (let i = 3; i < 10; i++) {
				term.press("shift+f8");
				expect(picked()).toBe(i);
				expect(words()).toContain(`Chat ${i + 1}`);
			}
			// Names alone still render if the camera offset is subtracted twice.
			const palette = paletteOf(currentTheme());
			const photo = term.rows().slice(1, row).join("");
			expect(photo).toContain(fgSgr(palette.bright, palette.depth));
			expect(photo).toContain(fgSgr(palette.fur, palette.depth));
			term.press("shift+f7");
			expect(picked()).toBe(8);
			term.press("f7");
			expect(picked()).toBe(8);
		} finally {
			term.dispose();
			places.dispose();
		}
	});
});

describe("the bar under the photo", () => {
	const bar = (item17: Item17State | undefined, columns = 160): string => {
		const model: SceneModel = {
			trail: () => undefined,
			places: () => undefined,
			place: () => "chat",
			item17: () => item17,
			facts: () => undefined,
			waiting: () => undefined,
			working: () => false,
			helpers: () => 2,
			screenRows: () => 46,
			folded: () => true,
		};
		const term = createTestTerminal(() => ({ head: <Scene model={model} />, main: [] }), {
			columns,
			rows: 20,
			screen: () => "fullscreen",
		});
		const row = term.screen()[3]!;
		term.dispose();
		return row;
	};

	it("says that an Item 17 request needs the user", () => {
		const until = Date.now() + 3600_000;
		const waiting = [{ who: "job", operation: "Publish", tier: "touch" }];
		const row = bar({ approvals: { windowUntil: until, waiting }, sas: { on: false } });
		expect(row).toContain("! NEEDS YOU  1 Item 17 request waiting for you");
		expect(row).toMatch(/2 helpers {3}Window open until \d\d:\d\d {3}Sas Mode off/);
	});

	it("leaves out what Item 17 did not say", () => {
		expect(bar(undefined)).toContain("ALL QUIET");
		expect(bar(undefined)).not.toMatch(/Window|Sas/);
		expect(bar({ sas: { on: true, until: Date.now() - 1 } })).not.toMatch(/Window|Sas/);
	});
});

describe("the keys at the bottom", () => {
	let term: TestTerminal;
	afterEach(() => term.dispose());
	it("names the keys that work now and presses the one clicked", () => {
		const place = signal<ReturnType<KeysModel["place"]>>("home");
		const typing = signal<ReturnType<KeysModel["typing"]>>("page");
		const pressed: string[] = [];
		const model: KeysModel = {
			place,
			trail: () => undefined,
			typing,
			working: () => false,
			pane: () => undefined,
			screen: () => ({ columns: 160, rows: 40 }),
			interrupt: () => "escape",
			clear: () => "ctrl+c",
			press: key => pressed.push(key),
		};
		term = createTestTerminal(() => ({ main: [], foot: <KeyRows model={model} /> }), {
			columns: 160,
			rows: 40,
			screen: () => "fullscreen",
		});
		const text = () => term.screen().join("\n");
		expect(text()).toContain("Enter open");
		const newChat = term.screen().findIndex(line => line.includes("Shift+F5 new chat"));
		term.mouse({
			row: newChat,
			col: term.screen()[newChat]!.indexOf("Shift+F5"),
			button: "left",
			action: "press",
			mods: [],
		});
		expect(text()).not.toContain("start a job");
		expect(text()).not.toContain("Enter send");
		const height = term.screen().findIndex(row => row.startsWith("─"));
		place.set("chat");
		typing.set("draft");
		term.render();
		expect(text()).toContain("Enter send");
		expect(text()).toContain("Alt+←/→ switch chats");
		expect(text()).toContain("Shift+F5 new chat");
		place.set("helpers");
		typing.set("page");
		term.render();
		expect(text()).toContain("F7/F8 previous or next");
		expect(text()).toContain("Enter show its chat");
		expect(height).toBeGreaterThan(0);
		const row = term.screen().findIndex(line => line.includes("Ctrl+←/→ switch tabs"));
		term.mouse({ row, col: term.screen()[row]!.indexOf("Ctrl+←/→"), button: "left", action: "press", mods: [] });
		expect(pressed).toEqual(["shift+f5", "ctrl+right"]);
	});
});
