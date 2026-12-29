import { expect, test } from "bun:test";
import { stripEscapes } from "@thesiclab/trailcam-tui/text/ansi";
import type { InteractiveModeContext } from "../../src/modes/types";
import { ITEM17_ASK, ITEM17_STATE, type Item17State } from "../../src/trailcam/item17-home";
import { item17ScenePage } from "../../src/trailcam/item17-scene-page";
import { Places } from "../../src/ui/scene/page";
import { EventBus } from "../../src/utils/event-bus";

const request = (n: number) => ({ who: "job:publisher", operation: `POST /items/${n}`, tier: "touch" });

/** The page in the panel's own `Places`, with an extension that answers with `state`. */
function panel(state: Item17State) {
	const bus = new EventBus();
	const extension = { state };
	bus.on(ITEM17_ASK, () => bus.emit(ITEM17_STATE, extension.state));
	const page = item17ScenePage({ eventBus: bus } as unknown as InteractiveModeContext);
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
	return { bus, extension, page, places, text, stand };
}

test("the panel page follows the extension while it is open and knows nothing after it leaves", () => {
	const { bus, extension, page, places, text, stand } = panel({
		approvals: { windowUntil: null, waiting: [] },
		sas: { on: false },
		doors: 3,
	});
	expect(page.flag!()).toBe("");
	places.go("item17");
	expect(text()).toMatch(/Item 17 +\S+ running/);
	expect(text()).toMatch(/Window +closed +\/window/);
	expect(text()).not.toContain("closes");
	expect(stand()).toEqual(["lantern dark closed", "tower dark off", "gate lit 3"]);
	expect(page.flag!()).toBe("");

	const until = Date.now() + 3600_000;
	extension.state = { approvals: { windowUntil: until, waiting: [request(1)] }, sas: { on: true, until }, doors: 3 };
	bus.emit(ITEM17_STATE, extension.state);
	expect(page.flag!()).toBe("!");
	expect(stand().slice(0, 2)).toEqual([
		expect.stringMatching(/^lantern lit until \d\d:\d\d$/),
		expect.stringMatching(/^tower lit until \d\d:\d\d$/),
	]);

	places.go("chat");
	expect(bus.hasListeners(ITEM17_STATE)).toBe(false);
	expect(page.flag!()).toBe("");
	expect(page.stand.count()).toBe(0);
	places.go("item17");
	expect(page.flag!()).toBe("!");
	places.dispose();
	expect(bus.hasListeners(ITEM17_STATE)).toBe(false);
});

test("an unknown value stands nowhere on the photo, and the picked thing stays inside what is left", () => {
	const { bus, page, places, text, stand } = panel({
		approvals: { windowUntil: null, waiting: [] },
		sas: { on: false },
		doors: 2,
	});
	places.go("item17");
	places.pick(2);
	expect(page.stand.picked()).toBe(2);
	bus.emit(ITEM17_STATE, { doors: 2 });
	expect(stand()).toEqual(["gate lit 2"]);
	expect(page.stand.picked()).toBe(0);
	expect(text()).toMatch(/Window +unknown/);
	// A lease past its end says nothing about now.
	bus.emit(ITEM17_STATE, { sas: { on: true, until: Date.now() - 1 } });
	expect(stand()).toEqual([]);
	expect(page.stand.picked()).toBe(-1);
	places.dispose();
});

test("every waiting request can be reached by scrolling a narrow, low panel", () => {
	const waiting = Array.from({ length: 12 }, (_, i) => request(i));
	const { places, text } = panel({ approvals: { windowUntil: null, waiting }, sas: { on: false }, doors: 1 });
	places.go("item17");
	expect(text(60, 12)).toContain("more rows");
	places.scroll(100);
	expect(text(60, 12)).toMatch(/POST \/items\/11 +job:publisher · touch/);
	places.dispose();
});
