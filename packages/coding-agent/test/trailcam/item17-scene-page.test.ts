import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { KeyEvent } from "@thesiclab/trailcam-tui";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import { TempDir } from "@thesiclab/trailcam-utils";
import item17 from "../../../../extensions/item17/index";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions/types";
import type { InteractiveModeContext } from "../../src/modes/types";
import { ITEM17_ASK, ITEM17_STATE, type Item17State } from "../../src/trailcam/item17-home";
import * as install from "../../src/trailcam/item17-install";
import { item17ScenePage } from "../../src/trailcam/item17-scene-page";
import { Places } from "../../src/ui/scene/page";
import { EventBus } from "../../src/utils/event-bus";

const doors = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ name: `door-${i}`, service: `Service ${i}`, tiers: ["free"] }));
const request = (n: number) => ({ who: "job:publisher", operation: `POST /items/${n}`, tier: "touch" });

afterEach(() => vi.restoreAllMocks());

/** The page in the panel's own `Places`, with an extension that answers with `state`, or without one. */
function panel(state?: Item17State) {
	const bus = new EventBus();
	const extension = { state };
	if (state) bus.on(ITEM17_ASK, () => bus.emit(ITEM17_STATE, extension.state));
	const disposers: (() => void)[] = [];
	const session = { addDisposer: (dispose: () => void) => disposers.push(dispose) };
	const page = item17ScenePage({ eventBus: bus, session } as unknown as InteractiveModeContext);
	const endSession = () => disposers.splice(0).forEach(dispose => dispose());
	const places = new Places({ home: page, changes: page, item17: page, memory: page, helpers: page }, () => true);
	const text = (columns = 100, rows = 30) =>
		places
			.pane(columns)!
			.rows(columns, rows, () => {
				throw new Error("The page paints no nodes");
			})
			.rows.map(row => stripEscapes(row).trimEnd())
			.join("\n");
	const stand = () =>
		Array.from({ length: page.stand.count() }, (_, i) => {
			const { name, shape, lit, fact } = page.stand.view(i);
			return `${name}: ${shape} ${lit ? "lit" : "dark"} ${fact}`;
		});
	return { bus, extension, page, places, text, stand, endSession };
}

test("the tab says that something waits while another page is open, until the session ends", () => {
	const quiet: Item17State = { approvals: { windowUntil: null, waiting: [] }, sas: { on: false }, doors: doors(3) };
	const { bus, page, places, text, stand, endSession } = panel(quiet);
	const until = Date.now() + 3600_000;
	const busy: Item17State = {
		approvals: { windowUntil: until, waiting: [request(1)] },
		sas: { on: true, until },
		doors: doors(3),
	};
	// Never opened: the chat is on screen.
	expect(page.flag!()).toBe("");
	bus.emit(ITEM17_STATE, busy);
	expect(page.flag!()).toBe("!");
	bus.emit(ITEM17_STATE, quiet);
	expect(page.flag!()).toBe("");

	places.go("item17");
	expect(text()).toMatch(/Item 17 +\S+ running/);
	expect(text()).toMatch(/Window +closed +\/window/);
	expect(text()).not.toContain("closes");
	const gates = ["door-0: gate dark free", "door-1: gate dark free", "door-2: gate dark free"];
	expect(stand()).toEqual(["Window: lantern dark closed", "Sas Mode: tower dark off", ...gates]);
	bus.emit(ITEM17_STATE, busy);
	// The request fits no door or job here, so the window is marked.
	expect(stand()).toEqual([
		"Window: lantern lit needs you",
		expect.stringMatching(/^Sas Mode: tower lit until \d\d:\d\d$/),
		...gates,
	]);
	places.go("chat");
	expect(page.flag!()).toBe("!");

	endSession();
	expect(bus.hasListeners(ITEM17_STATE)).toBe(false);
	expect(page.flag!()).toBe("");
	expect(page.stand.count()).toBe(0);
});

test("a session switch in the real extension clears what the last session read", async () => {
	using temp = TempDir.createSync("item17-scene-");
	const siteFile = path.join(temp.path(), "site.json");
	// Nothing listens on this port, so the extension reads no state of its own.
	await Bun.write(siteFile, JSON.stringify({ approvalOrigin: "https://127.0.0.1:1", guard: ["/bin/true"] }));
	const { bus, page, stand, endSession } = panel();
	const listeners = new Map<string, (event: object, ctx: ExtensionContext) => unknown>();
	const pi = {
		events: bus,
		on: (name: string, handler: (event: object, ctx: ExtensionContext) => unknown) => listeners.set(name, handler),
		registerCommand() {},
		registerShortcut() {},
		getShortcutConflict() {},
	} as unknown as ExtensionAPI;
	const ui = { notify() {}, setStatus() {}, setCornerCards() {} };
	const ctx = { agent: { kind: "main" }, mode: "tui", hasUI: true, ui } as unknown as ExtensionContext;
	await item17(pi, { siteFile });
	try {
		listeners.get("session_start")!({}, ctx);
		bus.emit(ITEM17_STATE, { approvals: { windowUntil: null, waiting: [request(1)] } });
		expect(page.flag!()).toBe("!");
		listeners.get("session_switch")!({}, ctx);
		expect(page.flag!()).toBe("");
		expect(stand()).toEqual(["Window: lantern dark unknown", "Sas Mode: tower dark unknown"]);
	} finally {
		listeners.get("session_shutdown")!({}, ctx);
		endSession();
	}
	expect(bus.hasListeners(ITEM17_ASK)).toBe(false);
	expect(bus.hasListeners(ITEM17_STATE)).toBe(false);
});

test("without the extension the page checks in the background and drops an answer that comes after it closed", async () => {
	const checks: PromiseWithResolvers<"installed" | "absent" | "unknown">[] = [];
	vi.spyOn(install, "checkItem17Host").mockImplementation(() => {
		const check = Promise.withResolvers<"installed" | "absent" | "unknown">();
		checks.push(check);
		return check.promise;
	});
	const { bus, places, text, endSession } = panel();
	places.go("item17");
	expect(text()).toMatch(/Item 17 +\S+ checking/);
	places.go("chat");
	places.go("item17");
	checks[0]!.resolve("installed");
	await checks[0]!.promise;
	await Promise.resolve();
	expect(text()).toMatch(/Item 17 +\S+ checking/);
	checks[1]!.resolve("unknown");
	await checks[1]!.promise;
	await Promise.resolve();
	expect(text()).toMatch(/Item 17 +\S+ unknown/);
	expect(text()).not.toMatch(/not installed|not found/);

	// An extension that starts during the check is not replaced by the check's answer.
	places.go("chat");
	places.go("item17");
	bus.emit(ITEM17_STATE, { approvals: { windowUntil: null, waiting: [] } });
	checks[2]!.resolve("absent");
	await checks[2]!.promise;
	await Promise.resolve();
	expect(text()).toMatch(/Item 17 +\S+ running/);
	places.dispose();
	endSession();
});

const f8 = { id: "f8", kind: "press" } as KeyEvent;
const until = Date.now() + 3600_000;
const site: Item17State = {
	approvals: {
		windowUntil: until,
		waiting: [
			{ who: "spiffe://example/job/reports", operation: "tracker-close", tier: "touch" },
			{ who: "operator", operation: "wiki.edit_page", tier: "touch" },
		],
	},
	decided: [
		{ at: until, operation: "tracker-comment", word: "approved" },
		{ at: until, operation: "wiki.drop_page", word: "refused" },
	],
	sas: { on: false },
	doors: [
		{
			name: "tracker",
			service: "Example tracker",
			account: "example-bot",
			tiers: ["free", "touch"],
			test: "ok",
			testedAt: new Date(2026, 11, 12, 12).getTime(),
			actions: [
				{ id: "tracker-read", what: "Read issues", tier: "free" },
				{ id: "tracker-close", what: "Close an issue", tier: "touch" },
			],
		},
		{ name: "unread" },
		{ name: "wiki", service: "Example wiki", actions: [{ id: "wiki-odd", what: "Edit a page" }] },
	],
	jobs: [
		{ name: "cleanup", what: "Removes old drafts", runs: [], off: true, doors: [] },
		{
			name: "reports",
			what: "Writes the daily report",
			runs: [{ kind: "calendar", at: "*:0/15" }],
			doors: ["tracker"],
		},
	],
};

test("the window, Sas Mode, every door and every job stand there, and what a request is for is marked", () => {
	const { page, places, stand } = panel(site);
	places.go("item17");
	expect(stand()).toEqual([
		expect.stringMatching(/^Window: lantern lit until /),
		"Sas Mode: tower dark off",
		"tracker: gate lit needs you",
		"unread: gate dark unknown",
		"wiki: gate lit needs you",
		"cleanup: tent dark off",
		"reports: tent lit needs you",
	]);
	expect(page.stand.view(2).status).toBe("waiting");
	places.dispose();
});

test("picking a thing opens its page; F8 past the last one leads back to the overview", () => {
	const { places, text } = panel(site);
	places.go("item17");
	expect(text()).toMatch(/Doors +3, 1 cannot be read/);
	const pages = [
		[
			/^ +Approval window\n +Open until \d\d:\d\d/m,
			/spiffe:\/\/example\/job\/reports +tracker-close · touch/,
			/✗ refused +wiki\.drop_page/,
		],
		[/Off: every action goes through its door/, /Turn on +\/sas on 30m/],
		[
			/As example-bot\. Test at install on 2026-12-12: works/,
			/Read issues +free/,
			/Close an issue +touch, every time/,
		],
		[/Reaches +unknown/, /Unknown: its door file cannot be read/],
		[/operator +wiki\.edit_page/, /Edit a page +unknown/],
		[/schedule off/, /Does +Removes old drafts/, /Doors +none/],
		[/Does +Writes the daily report/, /Runs +every 15 min/, /Doors +tracker/],
	];
	for (const wanted of pages) {
		places.key(f8);
		for (const part of wanted) expect(text(100, 40)).toMatch(part);
	}
	places.key(f8);
	expect(text()).toMatch(/Item 17 +\S+ running/);
	places.pick(2);
	expect(text()).toContain("tracker door");
	places.pick(2);
	expect(text()).toMatch(/Item 17 +\S+ running/);
	places.dispose();
});

test("an unknown value says so, and a door that goes away opens no other page", () => {
	const { bus, page, places, text, stand } = panel(site);
	places.go("item17");
	places.pick(2);
	// A lease past its end says nothing about now.
	bus.emit(ITEM17_STATE, { sas: { on: true, until: Date.now() - 1 } });
	expect(page.stand.picked()).toBe(-1);
	expect(stand()).toEqual(["Window: lantern dark unknown", "Sas Mode: tower dark unknown"]);
	expect(text()).toMatch(/Doors +unknown/);
	expect(text()).toMatch(/Jobs +unknown/);
	places.pick(0);
	expect(text()).toContain("Unknown: no answer from the approval service");
	expect(text()).not.toMatch(/Closed|Nothing/);
	places.pick(1);
	expect(text()).toContain("Unknown: its status cannot be read");
	places.dispose();
});

test("every waiting request can be reached by scrolling a narrow, low panel", () => {
	const waiting = Array.from({ length: 12 }, (_, i) => request(i));
	const { places, text } = panel({ approvals: { windowUntil: null, waiting }, sas: { on: false }, doors: doors(1) });
	places.go("item17");
	expect(text(60, 12)).toContain("more rows");
	places.scroll(100);
	expect(text(60, 12)).toMatch(/POST \/items\/11 +job:publisher · touch/);
	places.dispose();
});
