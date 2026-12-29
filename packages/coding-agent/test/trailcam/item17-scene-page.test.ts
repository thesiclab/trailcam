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
			const { shape, lit, fact } = page.stand.view(i);
			return `${shape} ${lit ? "lit" : "dark"} ${fact}`;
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
	expect(stand()).toEqual(["lantern dark closed", "tower dark off", "gate lit 3"]);
	bus.emit(ITEM17_STATE, busy);
	expect(stand().slice(0, 2)).toEqual([
		expect.stringMatching(/^lantern lit until \d\d:\d\d$/),
		expect.stringMatching(/^tower lit until \d\d:\d\d$/),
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
	const { bus, page, endSession } = panel();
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
		expect(page.stand.count()).toBe(0);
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

test("the gate opens Doors with the panel's own F8 or a click, and the same way leads back", () => {
	const { places, text } = panel({
		approvals: { windowUntil: null, waiting: [] },
		sas: { on: false },
		doors: doors(12),
	});
	const f8 = () => places.key({ id: "f8", kind: "press" } as KeyEvent);
	places.go("item17");
	expect(text()).toMatch(/Doors +12 +F8 to the gate/);
	for (let press = 0; press < 3; press++) {
		expect(text()).not.toContain("Item 17 · Doors");
		f8();
	}
	expect(text()).toMatch(/Item 17 · Doors +\S+ running +F8 Home/);
	expect(text()).toMatch(/door-0 +Service 0 +free +unknown/);
	expect(text()).not.toContain("/item17");
	expect(text(60, 14)).toContain("more rows");
	places.scroll(100);
	expect(text(60, 14)).toMatch(/door-11 +Service 11.*\n.*\/doors\n.*\/approvals tiers/);
	f8();
	expect(text()).toMatch(/Window +closed/);
	places.pick(2);
	expect(text()).toContain("Item 17 · Doors");
	places.pick(2);
	expect(text()).toMatch(/Window +closed/);
	places.dispose();
});

test("an unknown value stands nowhere on the photo, and losing the others does not open Doors", () => {
	const { bus, page, places, text, stand } = panel({
		approvals: { windowUntil: null, waiting: [] },
		sas: { on: false },
		doors: doors(2),
	});
	places.go("item17");
	places.pick(0);
	expect(page.stand.picked()).toBe(0);
	bus.emit(ITEM17_STATE, { doors: doors(2) });
	expect(stand()).toEqual(["gate lit 2"]);
	expect(page.stand.picked()).toBe(-1);
	expect(text()).toMatch(/Window +unknown/);
	// Doors is the only thing left: it opens, and Home can still be reached.
	places.pick(0);
	expect(text()).toContain("Item 17 · Doors");
	places.pick(0);
	expect(text()).toMatch(/Window +unknown/);
	// A lease past its end says nothing about now.
	bus.emit(ITEM17_STATE, { sas: { on: true, until: Date.now() - 1 } });
	expect(stand()).toEqual([]);
	expect(page.stand.picked()).toBe(-1);
	places.dispose();
});

test("Home points at the gate only while the gate stands on the photo", () => {
	const { bus, places, text, stand } = panel({ sas: { on: false }, doors: doors(2) });
	places.go("item17");
	expect(text()).toMatch(/Doors +2 +F8 to the gate/);
	bus.emit(ITEM17_STATE, { sas: { on: false } });
	expect(stand()).toEqual(["tower dark off"]);
	expect(text()).toMatch(/Doors +unknown$/m);
	expect(text()).not.toContain("F8");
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
