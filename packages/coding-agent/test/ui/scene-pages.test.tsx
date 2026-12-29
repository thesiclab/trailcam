import { beforeAll, describe, expect, it } from "bun:test";
import { signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { SessionInfo } from "../../src/session/session-listing";
import { ChangesPage } from "../../src/ui/scene/changes-page";
import { HomePage, type OpenJob, type OtherWindows } from "../../src/ui/scene/home-page";
import { MemoryPage } from "../../src/ui/scene/memory-page";
import { type Place, Places, type ScenePage } from "../../src/ui/scene/page";
import { initTheme } from "../../src/ui/theme/service";
import { ToolCall } from "../../src/ui/transcript/tool-block";

beforeAll(() => {
	initTheme();
});

const text = (page: ScenePage, width = 100): string =>
	page
		.body({ width, height: 40, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
		.rows.map(row => Bun.stripANSI(row))
		.join("\n");
const press = (id: string) => ({ id, kind: "press" as const, raw: "" });
const session = (id: string, more: Partial<SessionInfo> = {}): SessionInfo => ({
	path: `/sessions/${id}.jsonl`,
	id,
	cwd: "/work/shop",
	title: id,
	created: new Date(),
	modified: new Date(),
	messageCount: 2,
	size: 5000,
	firstMessage: id,
	allMessagesText: "",
	status: "complete",
	...more,
});

describe("home", () => {
	const setup = async (others: OtherWindows, sessions: SessionInfo[]) => {
		const current = signal<OpenJob>({ id: "here", name: "Here", cwd: "/work/shop", state: "resting", said: "Done" });
		const opened: (string | undefined)[] = [];
		const refused: string[] = [];
		const page = new HomePage({
			current,
			version: () => "v6.0.0",
			sessions: async () => sessions,
			others: async () => others,
			open: picked => opened.push(picked?.id),
			refuse: name => refused.push(name),
		});
		const close = page.open();
		await Bun.sleep(5);
		return { page, current, opened, refused, close };
	};

	it("puts what needs the user first and says no more of another window than it shares", async () => {
		const host = { sessionId: "asks", inputRequired: true, busy: true } as OtherWindows["hosts"][number];
		const { page, close } = await setup({ open: new Set(["asks", "silent"]), hosts: [host] }, [
			session("old", { status: "error" }),
			session("silent"),
			session("asks"),
		]);
		const shown = text(page);
		const order = ["Needs you", "asks", "Open in another window", "silent", "Resting", "Here", "old"];
		const at = order.map(word => shown.indexOf(word));
		expect(at).not.toContain(-1);
		expect(at).toEqual(at.toSorted((a, b) => a - b));
		expect(shown).toContain("failed just now");
		close();
	});

	it("says when the other windows are not known", async () => {
		const { page, close } = await setup({ open: undefined, hosts: [] }, [session("old")]);
		expect(text(page)).toContain("not known right now");
		close();
	});

	it("opens the picked job with Enter, and not one that another window has", async () => {
		const { page, opened, refused, close } = await setup({ open: new Set(["away"]), hosts: [] }, [
			session("away"),
			session("old"),
		]);
		expect(page.stand.picked()).toBe(0);
		page.key!(press("enter"));
		expect(refused).toEqual(["away"]);
		page.key!(press("down"));
		page.key!(press("enter"));
		page.key!(press("down"));
		page.key!(press("enter"));
		expect(opened).toEqual([undefined, "old"]);
		close();
	});
});

describe("changes", () => {
	const call = (id: string, name: string, args: object, details: unknown, isError = false) => {
		const tool = new ToolCall({ id, name, args, timestamp: 1000, now: () => 1000 });
		tool.setExecutionStarted(1000);
		tool.updateResult({ content: [], details, isError } as never, false, 2000);
		return tool;
	};

	it("lists each changed file once, and no call that changed nothing", () => {
		const page = new ChangesPage(
			() => [
				call("a", "edit", {}, { path: "/work/a.ts", diff: "-1|old\n+1|new", op: "update" }),
				call("b", "edit", {}, { path: "/work/a.ts", diff: "+2|more", op: "update" }),
				call("c", "write", { path: "b.md", content: "one\ntwo\n" }, { resolvedPath: "/work/b.md" }),
				call("d", "write", { path: "agent://Main", content: "hi" }, { touchesNoFiles: true }),
				call("e", "write", { path: "c.md", content: "no" }, {}, true),
				call("f", "read", { path: "a.ts" }, {}),
			],
			() => "/work",
		);
		expect(page.flag()).toBe("2");
		expect(page.stand.view(0)).toMatchObject({ name: "a.ts", fact: "+2 -1" });
		expect(page.stand.view(1)).toMatchObject({ name: "b.md", fact: "2 lines" });
		expect(text(page)).toContain("more");
	});
});

describe("memory", () => {
	it("forgets what it read when the tab closes", async () => {
		const page = new MemoryPage(() => ({
			list: async () => [{ id: "portrait", kind: "portrait", title: "Portrait" }],
			read: async () => "I'm Mabus.",
		}));
		const close = page.open();
		await Bun.sleep(5);
		expect(text(page)).toContain("I'm Mabus.");
		close();
		expect(text(page)).not.toContain("Mabus");
	});

	it("says that Essence is off, and why it could not be read", async () => {
		const off = new MemoryPage(() => undefined);
		off.open();
		await Bun.sleep(5);
		expect(text(off)).toContain("Essence is off");
		const broken = new MemoryPage(() => {
			throw new Error("unsafe store");
		});
		broken.open();
		await Bun.sleep(5);
		expect(text(broken)).toContain("could not be read: unsafe store");
	});
});

describe("the panel", () => {
	const setup = (rows: number) => {
		const focused = signal(true);
		const closed: Place[] = [];
		const page = (place: Place): ScenePage => ({
			stand: { count: () => 0, picked: () => -1, view: () => null as never, pick: () => {} },
			body: () => ({ rows: Array.from({ length: rows }, (_, i) => `${place} ${i}`) }),
			open: () => () => closed.push(place),
		});
		const places = new Places(
			{
				home: page("home"),
				changes: page("changes"),
				item17: page("item17"),
				memory: page("memory"),
				helpers: page("helpers"),
			},
			focused,
		);
		const screen = () =>
			places
				.pane(80)
				?.rows(80, 11, () => ({ rows: [] }))
				.rows.map(row => Bun.stripANSI(row).trim());
		return { places, focused, closed, screen };
	};

	it("walks the tabs with F2, toggles home with F4 and closes the page it leaves", () => {
		const { places, closed } = setup(1);
		expect(places.pane(80)).toBeUndefined();
		places.navigate(press("f2"));
		expect(places.place()).toBe("changes");
		places.navigate(press("shift+f2"));
		expect(places.place()).toBe("chat");
		places.navigate(press("f4"));
		expect(places.place()).toBe("home");
		places.navigate(press("f4"));
		expect(places.place()).toBe("chat");
		expect(closed).toEqual(["changes", "home"]);
	});

	it("scrolls a long page and says how much is out of view", () => {
		const { places, focused, screen } = setup(30);
		places.go("changes");
		expect(screen()!.at(-1)).toBe("↓ 21 more rows · PgDn");
		places.key(press("pageDown"));
		expect(screen()![1]).toBe("changes 8");
		for (let i = 0; i < 9; i++) places.scroll(8);
		expect(screen()!.at(-1)).toBe("changes 29");
		focused.set(false);
		expect(places.key(press("up"))).toBe(false);
	});
});
