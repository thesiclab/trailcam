/** @jsxImportSource @thesiclab/trailcam-tui */
import { beforeAll, describe, expect, it } from "bun:test";
import { createRoot, resolveChildren, signal, type UiNode } from "@thesiclab/trailcam-tui";
import { type Block, paintNode, staticEnvironment } from "@thesiclab/trailcam-tui/term/paint";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "../../src/session/session-listing";
import { fileSource, workingMemory, type WorkingReceipt, type WorkingSource } from "../../src/session/working-memory";
import type { HelperView } from "../../src/ui/dock/work-shelf";
import { ApprovalDialog } from "../../src/ui/overlays/panels/approval-dialog";
import { labTheme } from "../../src/ui/scene/lab";
import { ChangesPage } from "../../src/ui/scene/changes-page";
import { helperFacts, HelpersPage } from "../../src/ui/scene/helpers-page";
import { HomePage, type OpenJob, type OtherWindows } from "../../src/ui/scene/home-page";
import { MemoryPage } from "../../src/ui/scene/memory-page";
import { type Place, Places, type ScenePage } from "../../src/ui/scene/page";
import { savedTrees } from "../../src/ui/scene/steps";
import { initTheme } from "../../src/ui/theme/service";
import { ToolCall } from "../../src/ui/transcript/tool-block";

beforeAll(() => {
	initTheme();
});

const text = (page: ScenePage, width = 100, height = 40, card: Block = { rows: [] }): string =>
	page
		.body({ width, height, focused: true, theme: currentTheme(), paint: () => card })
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
	const setup = async (others: OtherWindows, sessions: SessionInfo[], chats: OpenJob[] = []) => {
		const current = signal<OpenJob>({ id: "here", name: "Here", cwd: "/work/shop", state: "resting", said: "Done" });
		const opened: (string | undefined)[] = [];
		const refused: string[] = [];
		const selected: string[] = [];
		const page = new HomePage({
			current,
			chats: () => [...chats, current()],
			select: id => selected.push(id),
			version: () => "v6.0.0",
			sessions: async () => sessions,
			others: async () => others,
			open: picked => opened.push(picked?.id),
			refuse: name => refused.push(name),
		});
		const close = page.open();
		await Bun.sleep(5);
		return { page, current, opened, refused, selected, close };
	};

	it("puts what needs the user first and says no more of another window than it shares", async () => {
		const host = { sessionId: "asks", inputRequired: true, busy: true } as OtherWindows["hosts"][number];
		const { page, close } = await setup({ open: new Set(["asks", "silent"]), hosts: [host] }, [
			session("old", { status: "error" }),
			session("silent"),
			session("asks"),
		]);
		const shown = text(page);
		const order = ["Needs You", "asks", "Open Chats", "Here", "silent", "History", "old"];
		const at = order.map(word => shown.indexOf(word));
		expect(at).not.toContain(-1);
		expect(at).toEqual(at.toSorted((a, b) => a - b));
		expect(shown).toMatch(/failed \d\d:\d\d/);
		expect(shown).toContain("It cannot be answered from here: go to its window.");
		close();
	});

	it("mixes trees, cabins and towers and keeps a session's landmark when reopened and renamed", async () => {
		const saved = Array.from({ length: 40 }, (_, i) => session(`history-${i}`));
		const { page, current, close } = await setup({ open: new Set(), hosts: [] }, saved);
		try {
			const history = saved.map((_, i) => page.stand.view(i + 1));
			const shapes = history.map(view => view.shape);
			expect(shapes).toContain("cabin");
			expect(shapes).toContain("tower");
			expect(shapes.some(shape => ["pine", "pines", "birch"].includes(shape))).toBe(true);
			for (const [i, entry] of saved.entries()) {
				current.set({ ...current(), id: entry.id, name: "Renamed", state: "running" });
				expect(page.stand.view(0).shape).toBe(shapes[i]!);
			}
		} finally {
			close();
		}
	});

	it("says when the other windows are not known", async () => {
		const { page, close } = await setup({ open: undefined, hosts: [] }, [session("old")]);
		expect(text(page)).toContain("not known right now");
		close();
	});

	it("draws the open request in its job's row, and leaves it to the dock without room for all of it", async () => {
		const { page, current, close } = await setup({ open: new Set(), hosts: [] }, [session("old")]);
		const request = {} as UiNode;
		current.set({
			...current(),
			state: "waiting",
			said: "Waits for your approval",
			waitingSince: Date.now(),
			request,
		});
		const card = { rows: ["Allow tool: bash", "Approve", "Deny"] };
		const shown = text(page, 100, 40, card);
		const at = ["Needs You", "waiting 0s", "Allow tool: bash", "Deny", "History"].map(word => shown.indexOf(word));
		expect(at).not.toContain(-1);
		expect(at).toEqual(at.toSorted((a, b) => a - b));
		expect(page.holds()).toBe(request);
		expect(text(page, 100, 4, card)).not.toContain("Approve");
		await Bun.sleep(1);
		expect(page.holds()).toBeUndefined();
		close();
	});

	it("groups live chats once, shows only the current request, and selects an open chat without resuming it", async () => {
		const chat = (id: string, state: OpenJob["state"]): OpenJob => ({
			id,
			name: id,
			state,
			cwd: "/work/shop",
			said: "",
		});
		const background = { ...chat("Background", "waiting"), request: {} as UiNode };
		const here = {} as UiNode;
		const { page, current, selected, opened, close } = await setup(
			{ open: new Set(), hosts: [] },
			[session("Builder"), session("Background"), session("here"), session("Saved")],
			[background, chat("Builder", "running"), chat("Notebook", "resting")],
		);
		try {
			current.set({ ...current(), state: "waiting", request: here });
			const body = page.body({
				width: 90,
				height: 30,
				focused: true,
				theme: currentTheme(),
				paint: node => ({ rows: [node === here ? "Current approval" : "Background approval"] }),
			});
			const rows = body.rows.map(row => Bun.stripANSI(row));
			const words = rows.join("\n");
			expect(words).toMatch(
				/Needs You[\s\S]*Background[\s\S]*Here[\s\S]*Current approval[\s\S]*Running[\s\S]*Builder[\s\S]*Open Chats[\s\S]*Notebook[\s\S]*History[\s\S]*Saved/,
			);
			expect(words.match(/Current approval/g)).toHaveLength(1);
			expect(words).not.toContain("Background approval");
			expect(page.stand.count()).toBe(5);
			expect(page.stand.view(page.stand.current()).name).toBe("Here");
			const row = rows.findIndex(line => line.includes("Background"));
			body.actions?.find(hit => hit.row === row)?.run();
			expect(selected).toEqual(["Background"]);
			expect(opened).toEqual([]);
		} finally {
			close();
		}
	});

	it("passes a click on an answer to the request itself, and answers nothing beside it or too early", async () => {
		const { page, current, opened, close } = await setup({ open: new Set(), hosts: [] }, [session("old")]);
		let now = 1000;
		const answers: string[] = [];
		await createRoot(async dispose => {
			const request = resolveChildren(() => (
				<ApprovalDialog
					prompt={"Allow tool: bash\nCommand: ls"}
					options={{ shellCommand: "ls", now: () => now }}
					onApprove={choice => void answers.push(choice.kind)}
					onDeny={() => void answers.push("deny")}
				/>
			))()[0]!;
			current.set({ ...current(), state: "waiting", said: "Waits", waitingSince: Date.now(), request });
			const env = staticEnvironment(labTheme(currentTheme()), { focus: request });
			const click = (words: string): void => {
				const body = page.body({
					width: 100,
					height: 40,
					focused: false,
					theme: currentTheme(),
					paint: (node, width) => paintNode(env, node, width),
				});
				const row = body.rows.findIndex(line => Bun.stripANSI(line).includes(words));
				expect(row).toBeGreaterThanOrEqual(0);
				const col = Bun.stripANSI(body.rows[row]!).indexOf(words);
				body.actions?.find(hit => hit.row === row && col >= hit.col && col < hit.col + hit.width)?.run();
			};
			click("Approve");
			now += 1000;
			click("Allow tool");
			click("$ ls");
			expect(answers).toEqual([]);
			await Bun.sleep(1);
			expect(page.holds()).toBe(request);
			click("Approve");
			click("Deny");
			expect(answers).toEqual(["once", "deny"]);
			expect(opened).toEqual([]);
			dispose();
		});
		close();
	});

	it("grows a tree for each step on the active branch of a saved job", async () => {
		const dir = fs.mkdtempSync(join(tmpdir(), "trailcam-grove-"));
		try {
			const entry = (id: string, parentId: string | null, message: object) => ({
				type: "message",
				id,
				parentId,
				timestamp: "2026-01-01T00:00:00.000Z",
				message,
			});
			const calls = (...ids: string[]) => ({
				role: "assistant",
				content: ids.map(id => ({ type: "toolCall", id, name: "read", arguments: {} })),
			});
			const file = join(dir, "job.jsonl");
			const rows = [
				{ type: "session", version: 3, id: "job", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" },
				entry("a", null, calls("1", "2")),
				entry("b", "a", { role: "toolResult", toolCallId: "2", toolName: "read", content: [], isError: true }),
				entry("left", "b", calls("3")),
				entry("c", "b", calls("4")),
			];
			fs.writeFileSync(file, rows.map(row => `${JSON.stringify(row)}\n`).join(""));
			expect(await savedTrees(file)).toEqual([
				{ grown: 1, size: 0.4, failed: true },
				{ grown: 1, size: 0.2, failed: false },
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("opens the picked job with Enter, and not one that another window has", async () => {
		const { page, opened, refused, selected, close } = await setup({ open: new Set(["away"]), hosts: [] }, [
			session("away"),
			session("old"),
		]);
		expect(page.stand.picked()).toBe(0);
		page.key!(press("enter"));
		expect(selected).toEqual(["here"]);
		page.key!(press("down"));
		page.key!(press("enter"));
		expect(refused).toEqual(["away"]);
		page.key!(press("down"));
		page.key!(press("enter"));
		expect(opened).toEqual(["old"]);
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
		expect(text(page)).toContain("2 added, 1 removed.");
		expect(text(page)).toContain("more");
		page.stand.pick(1);
		expect(text(page)).toContain("Written whole, 2 lines.");
		expect(text(page)).toContain("two");
	});

	it("keeps unchanged code muted in Changes", () => {
		const diff = " 1|const context = 1;\n-2|old\n+2|new";
		const page = new ChangesPage(
			() => [call("a", "edit", {}, { path: "/work/a.ts", diff, op: "update" })],
			() => "/work",
		);
		const theme = labTheme(currentTheme());
		const { rows } = page.body({ width: 80, height: 20, focused: true, theme, paint: () => ({ rows: [] }) });
		expect(rows.join("\n")).toContain("const context = 1;");
	});

	it("says what will stand here while nothing changed", () => {
		const page = new ChangesPage(
			() => [],
			() => "/work",
		);
		expect(text(page)).toBe(
			"No files changed yet. Each changed file will stand here as a tree: more lines, taller tree.",
		);
	});
});

describe("helpers", () => {
	it("shows the picked helper's task, log and result, with a fire only while it works", () => {
		const list: HelperView[] = [
			{ id: "Tests", status: "running", doing: "bash: Run the tests" },
			{ id: "Callers", status: "completed" },
		];
		const progress = {
			recentTools: [
				{ tool: "grep", args: "greet", isError: true, endMs: 2 },
				{ tool: "read", args: "greet.ts", intent: "Read the greeting", endMs: 1 },
			],
			toolCount: 5,
			recentOutput: ["last line", "first line"],
			assignment: "Find who calls greet()",
			durationMs: 9400,
		};
		const facts = helperFacts({ id: "Callers", progress } as never);
		const page = new HelpersPage(
			() => list,
			() => {},
			() => facts,
		);
		expect(page.stand.view(0).lit).toBe(true);
		expect(page.stand.view(1)).toMatchObject({ lit: false, fact: "done" });
		expect(text(page)).toContain("▸ bash: Run the tests");
		expect(text(page)).not.toContain("Result:");
		page.stand.pick(1);
		const shown = text(page);
		for (const words of [
			"Callers: Find who calls greet()",
			"Done after 9.4s",
			"3 earlier calls",
			"✓ read Read the greeting",
			"✗ grep greet",
			"Result: first line",
		])
			expect(shown).toContain(words);
	});

	it("says what will stand here while there are none", () => {
		const page = new HelpersPage(
			() => [],
			() => {},
		);
		expect(text(page)).toBe("No helpers yet. Each one will pitch a tent here, with a fire while it works.");
	});
});

describe("memory", () => {
	const stand = {
		count: () => 1,
		picked: () => 0,
		view: () =>
			({ name: "Cedar", fact: "idle", shape: "cabin", status: "done", size: 1, grown: 1, lit: false }) as const,
		pick: () => {},
	};
	it.each([36, 156])(
		"inspects the supplied excerpt and summary by key or click at %i columns, without retaining stale previews",
		width => {
			const doc: WorkingSource = {
				id: fileSource("trailcam://theme-notes.md").id,
				label: "Theme notes",
				group: "Manual",
				form: "excerpt",
				closable: true,
				publicExcerpt: "  *literal*\nsecond line",
			};
			const another: WorkingSource = {
				...doc,
				group: "Conversation",
				form: "summary",
				publicExcerpt: "Completed: 3",
			};
			const privateSource: WorkingSource = {
				...doc,
				id: "private",
				form: "protected",
				publicExcerpt: "never display",
			};
			const unsafe = { ...doc, id: "unsafe", publicExcerpt: "never display\x1b[2J" };
			let last: WorkingReceipt = { sources: [doc, another, privateSource, unsafe], partial: false };
			const page = new MemoryPage(stand, () => ({
				last,
				closed: new Map(),
				change() {
					throw Error("Inspection changed a source");
				},
			}));
			const close = page.open();
			const body = page.body({
				width,
				height: 22,
				focused: true,
				theme: currentTheme(),
				paint: () => ({ rows: [] }),
			});
			const buttons = body.actions?.filter(action => Bun.stripANSI(body.rows[action.row]!) === "Theme notes");
			expect(buttons?.length).toBe(2);
			const list = text(page, width);
			expect(list).not.toMatch(/literal|never display|Completed: 3|Inspect Theme notes/);
			expect(list).toContain("Conversation\nTheme notes");
			expect(list.match(/Close for future requests/g)).toHaveLength(2);
			buttons![1]!.run();
			expect(text(page, width)).toContain("Completed: 3");
			expect(page.key!(press("b"))).toBe(true);
			expect(text(page, width)).toBe(list);
			expect(page.key!(press("v"))).toBe(true);
			expect(text(page, width)).toContain("  *literal*\nsecond line");
			expect(page.key!(press("v"))).toBe(true);
			expect(text(page, width)).toContain("Completed: 3");
			last = { sources: [privateSource], partial: false };
			buttons![0]!.run(); // A pointer event from the old frame.
			expect(text(page)).not.toMatch(/literal|never display|Back to list|Inspect Theme/);
			expect(page.key!(press("v"))).toBe(false);
			close();
		},
	);

	it("closes owner-only details and invalidates old source clicks as soon as sharing begins", () => {
		const owner = signal(true);
		const source: WorkingSource = {
			id: "doc",
			label: "Memory document",
			group: "Manual",
			form: "excerpt",
			closable: true,
		};
		const state = workingMemory({ getSessionId: () => "cedar" });
		const receipt = { partial: false, sources: [source] };
		const detail = { name: "landscape:orchard", text: "Supplied text" };
		state.publish(receipt, new Map([[source, detail]]), owner);
		const page = new MemoryPage(stand, () =>
			owner()
				? {
						last: state.last(),
						closed: new Map(),
						change: () => {
							throw Error("Stale control");
						},
					}
				: undefined,
		);
		const close = page.open();
		const list = page.body({
			width: 80,
			height: 40,
			focused: true,
			theme: currentTheme(),
			paint: () => ({ rows: [] }),
		});
		const name = list.actions!.find(a => Bun.stripANSI(list.rows[a.row]!) === detail.name)!;
		name.run();
		expect(text(page)).toContain("Supplied text");
		owner.set(false);
		name.run();
		expect(text(page)).not.toMatch(/landscape:orchard|Supplied text|Close for future requests/);
		expect(page.key!(press("v"))).toBe(false);
		owner.set(true);
		name.run();
		expect(text(page)).toContain(detail.name);
		expect(text(page)).not.toContain("Supplied text");
		close();
	});

	it("opens at the start of a long detail even when its name was below the fold", () => {
		const last = {
			partial: false,
			sources: [
				{
					id: "guide",
					label: "Guide",
					group: "Manual",
					form: "excerpt",
					closable: false,
					publicExcerpt: Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join("\n"),
				} satisfies WorkingSource,
			],
		};
		const page = new MemoryPage(stand, () => ({
			last,
			closed: new Map(),
			change: () => {
				throw Error("Read only");
			},
		}));
		const places = new Places({ home: page, kiosk: page, helpers: page, item17: page, memory: page }, () => true);
		places.go("memory");
		const frame = () => places.pane(80)!.rows(80, 8, () => ({ rows: [] }));
		frame();
		places.scroll(12);
		const list = frame();
		const name = list.actions?.find(a => Bun.stripANSI(list.rows[a.row]!).trim() === "Guide");
		expect(name).toBeDefined();
		name!.run();
		const opened = frame().rows.map(row => Bun.stripANSI(row).trim());
		expect(opened).toContain("Back to list (B)");
		expect(opened).toContain("Line 1");
		places.dispose();
	});

	it("keeps the sent request separate from controls for the next one, without reading stored pages", () => {
		const excerpt: WorkingSource = {
			id: "orchard",
			label: "Orchard",
			group: "Automatic",
			form: "excerpt",
			reason: "Prompt match",
			bytes: 31,
			closable: true,
		};
		const last = {
			partial: true,
			sources: [
				excerpt,
				{ id: "field", label: "Field", group: "Manual", form: "full", reason: "Tool read", closable: false },
				{ id: "summary", label: "Earlier turns", group: "Conversation", form: "summary", closable: false },
				{
					id: "private-id-do-not-display",
					label: "Protected input",
					group: "Fixed",
					form: "protected",
					reason: "hidden reason",
					closable: false,
				},
			] satisfies WorkingSource[],
		};
		const closed = new Map<string, { source: WorkingSource; actor: "user" | "agent" }>();
		const changes: string[] = [];
		const page = new MemoryPage(stand, () => ({
			last,
			closed,
			change(id, action) {
				changes.push(`${action}:${id}`);
				if (action === "close") closed.set(id, { source: excerpt, actor: "user" });
				else closed.delete(id);
				return { ok: true, message: action === "close" ? "Closed." : "Reopened." };
			},
		}));
		const close = page.open();
		const shown = text(page);
		const sent = shown.slice(shown.indexOf("Last sent"));
		expect(sent).toContain("Automatic\nOrchard");
		expect(sent).toContain("Manual\nField");
		expect(sent).toContain("Conversation\nEarlier turns");
		expect(sent).toContain("Protected input · Protected");
		expect(sent).toContain("Partial record");
		expect(shown).not.toMatch(/private-id-do-not-display|hidden reason|Private fixture portrait/);
		expect(page.key!(press("enter"))).toBe(false);
		page.key!(press("n"));
		page.key!(press("enter"));
		expect(text(page)).toContain("Orchard · closed by you");
		expect(text(page)).toContain("Automatic\nOrchard");
		page.key!(press("p"));
		page.key!(press("enter"));
		expect(changes).toEqual(["close:orchard", "open:orchard"]);
		expect(text(page)).toContain("No sources closed.");
		expect(changes).toHaveLength(2);
		close();
	});

	it("can reopen an earlier closure without pretending the resumed chat has a captured request", () => {
		const source: WorkingSource = {
			id: "earlier-file",
			label: "Earlier file",
			group: "Manual",
			form: "file",
			closable: true,
		};
		const closed = new Map([[source.id, { source, actor: "agent" as const }]]);
		const page = new MemoryPage(stand, () => ({
			closed,
			change(id, action) {
				expect([id, action]).toEqual([source.id, "open"]);
				closed.delete(id);
				return { ok: true, message: "Reopened." };
			},
		}));
		const body = page.body({
			width: 28,
			height: 25,
			focused: true,
			theme: currentTheme(),
			paint: () => ({ rows: [] }),
		});
		expect(text(page)).toContain("Earlier file · closed by the agent");
		expect(text(page)).toContain("No request captured for this chat.");
		const row = body.rows.findIndex(line => Bun.stripANSI(line).includes("Reopen"));
		const button = body.actions?.find(action => action.row === row);
		expect(button).toBeDefined();
		button!.run();
		expect(text(page)).toContain("No sources closed.");
		expect(text(page)).toContain("No request captured for this chat.");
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
				kiosk: page("kiosk"),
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
		expect(places.place()).toBe("kiosk");
		places.navigate(press("shift+f2"));
		expect(places.place()).toBe("chat");
		places.navigate(press("f4"));
		expect(places.place()).toBe("home");
		places.navigate(press("f4"));
		expect(places.place()).toBe("chat");
		expect(closed).toEqual(["kiosk", "home"]);
	});

	it("walks the tabs with Ctrl+Left/Right and wraps at both ends", () => {
		const { places } = setup(1);
		places.navigate(press("ctrl+right"));
		expect(places.place()).toBe("kiosk");
		places.navigate(press("ctrl+left"));
		places.navigate(press("ctrl+left"));
		expect(places.place()).toBe("home");
		places.navigate(press("ctrl+left"));
		expect(places.place()).toBe("helpers");
		places.navigate(press("ctrl+right"));
		expect(places.place()).toBe("home");
	});

	it("scrolls a long page and says how much is out of view", () => {
		const { places, focused, screen } = setup(30);
		places.go("kiosk");
		expect(screen()!.at(-1)).toBe("↓ 21 more rows · PgDn");
		places.key(press("pageDown"));
		expect(screen()![1]).toBe("kiosk 8");
		for (let i = 0; i < 9; i++) places.scroll(8);
		expect(screen()!.at(-1)).toBe("kiosk 29");
		focused.set(false);
		expect(places.key(press("up"))).toBe(false);
	});
});
