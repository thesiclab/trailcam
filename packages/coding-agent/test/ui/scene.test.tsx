/** @jsxImportSource @thesiclab/trailcam-tui */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { signal, type UiNode } from "@thesiclab/trailcam-tui";
import { createTestTerminal, type TestTerminal } from "@thesiclab/trailcam-tui/testing/terminal";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { labTheme } from "../../src/ui/scene/lab";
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
		const typing = signal<ReturnType<KeysModel["typing"]>>("empty");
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
		typing.set("draft");
		term.render();
		expect(text()).toContain("Enter start this job");
		const height = term.screen().findIndex(row => row.startsWith("─"));
		place.set("helpers");
		typing.set("empty");
		term.render();
		expect(text()).toContain("F7/F8 previous or next");
		expect(text()).toContain("Enter show its chat");
		expect(height).toBeGreaterThan(0);
		const row = term.screen().findIndex(line => line.includes("F2 next tab"));
		term.mouse({ row, col: term.screen()[row]!.indexOf("F2"), button: "left", action: "press", mods: [] });
		expect(pressed).toEqual(["f2"]);
	});
});
