import { beforeAll, expect, it } from "bun:test";
import { chmod, mkdir, symlink } from "node:fs/promises";
import { TempDir } from "@thesiclab/trailcam-utils";
import { signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { initTheme } from "../../src/ui/theme/service";
import { type SessionEntry } from "../../src/session/session-entries";
import { defaultFormData, type FormAnswer, formAnswers } from "../../src/tools/html-form/data";
import { parseHtmlForm } from "../../src/tools/html-form/parse";
import {
	savedKioskChat,
	pendingQuestions,
	localWork,
	KioskHistory,
	type KioskChat,
} from "../../src/trailcam/work-kiosk";
import { readBoard } from "../../src/trailcam/work-kiosk-board";
import { KioskPage } from "../../src/ui/scene/kiosk-page";
import { Places } from "../../src/ui/scene/page";
import { ChangesPage } from "../../src/ui/scene/changes-page";
import { KioskFeed, kioskPublishers, readKioskActivity, saveKioskConfig } from "../../src/trailcam/kiosk";

beforeAll(() => initTheme());
const date = new Date().toISOString();
const assistant = (id: string, parentId: string | null, text: string): SessionEntry =>
	({
		type: "message",
		id,
		parentId,
		timestamp: date,
		message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 },
	}) as SessionEntry;
const user = (
	parentId: string,
	replyTo?: { id: string; excerpt: string; at: number; decisionId?: string },
): SessionEntry => ({
	type: "message",
	id: "answer",
	parentId,
	timestamp: date,
	message: { role: "user", content: "Green", timestamp: 2, replyTo },
});
it("resumes only unanswered decisions on the active branch, and answers just the quoted decision", async () => {
	using tmp = TempDir.createSync("kiosk-archive-");
	const file = tmp.join("saved.jsonl");
	const first = assistant("one", null, "Example:\n```\nStill waiting on you\nShould not appear\n```");
	const asks = assistant("two", "one", "Plan ready.\n\nStill waiting on you\n- Choose a color.\n- Choose a size.");
	const fork = assistant("fork", "two", "Still waiting on you\nThis branch was left behind.");
	const reply = user("two", { id: "two", excerpt: "Choose a color.", at: 1 });
	await Bun.write(
		file,
		[{ type: "session", version: 3, id: "saved", cwd: tmp.path(), timestamp: date }, first, asks, fork, reply]
			.map(e => JSON.stringify(e))
			.join("\n") + "\n",
	);
	expect((await savedKioskChat(file))?.questions).toEqual([{ id: "two:1", entry: "two", text: "Choose a size." }]);
	expect(
		pendingQuestions(
			[
				first,
				assistant("no", "one", "Still waiting on you\nNothing."),
				assistant("ci", "no", "Still waiting on you\nWaiting for CI to finish."),
			],
			true,
		),
	).toEqual([]);
});
it("keeps the saved chat's latest committed plan and actual helper outcome, not an abandoned plan branch", async () => {
	using tmp = TempDir.createSync("kiosk-plan-");
	const file = tmp.join("plan.jsonl");
	const plan = (id: string, parentId: string | null, title: string) => ({
		type: "custom",
		id,
		parentId,
		timestamp: date,
		customType: "user_todo_edit",
		data: { phases: [{ name: "Phase", tasks: [{ content: title, status: "in_progress" }] }] },
	});
	const result = {
		type: "message",
		id: "end",
		parentId: "keep",
		timestamp: date,
		message: {
			role: "toolResult",
			toolName: "task",
			toolCallId: "worker",
			content: [],
			details: { results: [{ id: "Scout", description: "Check the path", exitCode: 3 }] },
		},
	};
	await Bun.write(
		file,
		[
			{ type: "session", version: 3, id: "plan", cwd: tmp.path(), timestamp: date },
			plan("keep", null, "Check DEMO-3"),
			plan("drop", "keep", "Leave this behind"),
			result,
		]
			.map(e => JSON.stringify(e))
			.join("\n") + "\n",
	);
	expect((await savedKioskChat(file))?.work?.map(w => [w.title, w.state, w.finished])).toEqual([
		["Check DEMO-3", "in progress", false],
		["Check the path", "failed · exit 3", true],
	]);
});
it("does not publish or contact a board by default, and reads only the named board paths after opt-in", async () => {
	using tmp = TempDir.createSync("kiosk-board-");
	const signal = new AbortController().signal;
	expect((await readBoard(tmp.path(), signal)).facts).toEqual([]);
	const requests: string[] = [];
	using board = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			requests.push(req.method + " " + path);
			return Response.json(
				path === "/api/tasks"
					? {
							show: true,
							items: [
								{
									n: 1,
									ids: "DEMO-24",
									title: "Paint the sign",
									state: "In Review · demo#7",
									group: { tickets: [{ id: "DEMO-24", state: "In Review" }] },
								},
							],
						}
					: {
							show: true,
							waiting: [{ text: "Await CI" }],
							running: [],
							finished: [{ text: "Paint sample accepted" }],
							prs: [{ repo: "demo", number: 7, title: "Align the caption", ci: "pending", review: "" }],
						},
			);
		},
	});
	await Bun.write(
		tmp.join("work-kiosk.json"),
		JSON.stringify({ origin: board.url.origin, repositories: { demo: "example/demo" }, linear: { DEMO: "example" } }),
	);
	await chmod(tmp.join("work-kiosk.json"), 0o600);
	const snapshot = await readBoard(tmp.path(), signal);
	expect(requests.sort()).toEqual(["GET /api/inflight", "GET /api/tasks"]);
	const opened: string[] = [],
		work = localWork(
			[{ name: "Build", tasks: [{ content: "Check DEMO-24", status: "in_progress" }] }],
			[
				{ id: "Scout", description: "Inspect DEMO-24", status: "running" },
				{ id: "Painter", description: "Paint DEMO-24", status: "running" },
			],
		);
	const page = new KioskPage(
		{
			current: () => "chat",
			changesOwner: () => "chat",
			live: () => [
				{ id: "chat", name: "Palette", state: "resting", work },
				{
					id: "mix",
					name: "Mix colors",
					state: "running",
					questions: [{ id: "mix-q", text: "Which shade?" }],
					work: localWork([{ name: "Mix", tasks: [{ content: "Mix DEMO-24", status: "pending" }] }], []),
				},
			],
			saved: async () => [],
			board: async () => snapshot,
			chat: (_, _q, helper) => opened.push(helper || "chat"),
			link: url => opened.push(url),
		},
		new ChangesPage(
			() => [],
			() => "/fixture",
		),
	);
	const close = page.open();
	try {
		await Bun.sleep(0);
		for (const width of [36, 80, 110]) {
			const body = page.body({
				width,
				height: 30,
				focused: true,
				theme: currentTheme(),
				paint: () => ({ rows: [] }),
			});
			expect(body.rows.every(r => visibleWidth(r) <= width)).toBe(true);
			const rows = body.rows.map(r => Bun.stripANSI(r));
			const shown = rows.join("\n");
			expect(shown).toContain("No unanswered questions.");
			expect(shown).toMatch(/In flight\s+1/);
			expect(shown).toMatch(/What’s running\s+2/);
			expect(shown).toContain("Inspect DEMO-24");
			expect(shown).toContain("Paint DEMO-24");
			for (const foreign of ["Await CI", "Paint sample accepted", "Which shade?", "Mix DEMO-24"])
				expect(shown).not.toContain(foreign);
			if (width >= 56) {
				expect(rows.find(r => r.includes("In flight"))).toContain("Waiting on you");
				expect(rows.find(r => r.includes("What’s running"))).toContain("Finished");
			} else expect(rows.find(r => r.includes("In flight"))).not.toContain("Waiting on you");
			for (const label of ["DEMO-24", "demo#7"]) {
				const i = rows.findIndex(r => r.includes(`· ${label}`) && r.trimStart().startsWith(`· ${label}`));
				body.actions?.find(a => a.row === i && a.col === 0)?.run();
			}
		}
		page.key?.({ kind: "press", id: "down", raw: "" });
		page.key?.({ kind: "press", id: "enter", raw: "" });
		expect(page.stand.count()).toBe(2);
		page.stand.pick(1);
		const other = page
			.body({ width: 80, height: 20, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
			.rows.map(r => Bun.stripANSI(r))
			.join("\n");
		expect(other).toContain("Which shade?");
		expect(other).toContain("Mix DEMO-24");
		expect(other).not.toContain("Check DEMO-24");
		expect(other).not.toContain("Inspect DEMO-24");
		expect(opened).toContain("Scout");
		expect(opened).toContain("https://linear.app/example/issue/DEMO-24");
		expect(opened).toContain("https://github.com/example/demo/pull/7");
	} finally {
		close();
	}
});
it("ignores hidden board payloads even if they contain data", async () => {
	const { boardFacts } = await import("../../src/trailcam/work-kiosk-board");
	expect(
		boardFacts(
			{ show: false, running: [{ text: "Not on display" }] },
			{ show: false, items: [{ title: "Not on display" }] },
			{},
		),
	).toEqual([]);
});
it.skipIf(process.platform === "win32")(
	"honors current ticket scope, freshness, and feed version when reading activity",
	async () => {
		using tmp = TempDir.createSync("kiosk-activity-");
		const id = "a".repeat(32);
		const now = Math.floor(Date.now() / 1000);
		const file = tmp.join(`trailcam-kiosk-${id}.json`);
		const cfg = tmp.join("kiosk.json");
		await saveKioskConfig({ enabled: true, directory: tmp.path(), tickets: ["DEMO"] }, cfg);
		const doc = {
			v: 2,
			session: id,
			updated: now,
			rows: [
				{ key: "a", kind: "worker", ids: ["DEMO-24"], state: "completed", seen: now },
				{ key: "b", kind: "worker", ids: [], state: "running", seen: now },
				{ key: "c", kind: "bash", ids: ["DEMO-24"], state: "running", seen: now },
			],
			jobs: [{ id: "c", label: "Check sign" }],
			agents: [
				{ id: "a", label: "Build sign" },
				{ id: "b", label: "Not in scope" },
			],
		};
		for (const [v, updated, count] of [
			[2, now, 2],
			[1, now, 0],
			[2, now - 90000, 0],
		]) {
			await Bun.write(file, JSON.stringify({ ...doc, v, updated }));
			await chmod(file, 0o640);
			const activity = await readKioskActivity(tmp.path(), new AbortController().signal);
			expect(activity.length).toBe(count!);
			if (count) {
				expect(activity[0]).toMatchObject({ title: "Build sign", finished: true, executing: false });
				expect(activity[1]).toMatchObject({ title: "Check sign", finished: false, executing: true });
				await Bun.write(tmp.join("work-kiosk.json"), "{invalid");
				await chmod(tmp.join("work-kiosk.json"), 0o600);
				const board = await readBoard(tmp.path(), new AbortController().signal);
				expect(board.facts).toEqual(activity);
				expect(board.warning).toContain("configuration");
			}
		}
	},
);

it("deduplicates only the published run of a workspace helper and keeps its local action", async () => {
	using tmp = TempDir.createSync("kiosk-run-id-");
	await saveKioskConfig({ enabled: true, directory: tmp.path(), tickets: [] }, tmp.join("kiosk.json"));
	const ours = new KioskFeed(tmp.path(), [], undefined, undefined, "chat");
	const theirs = new KioskFeed(tmp.path(), [], undefined, undefined, "other");
	const start = { id: "Scout", status: "started", description: "Inspect DEMO-24" };
	let opened: string | undefined;
	try {
		ours.event(start, false);
		theirs.event(start, false);
		const job = {
			id: "build",
			generation: 1,
			type: "bash" as const,
			status: "running" as const,
			label: "shell",
			startTime: Date.now(),
		};
		ours.job({ ...job, intent: "Build samples" });
		theirs.job({ ...job, intent: "Other build" });
		const board = await readBoard(tmp.path(), new AbortController().signal);
		const page = new KioskPage(
			{
				current: () => "chat",
				changesOwner: () => "chat",
				live: () => [
					{
						id: "chat",
						name: "Samples",
						publishers: kioskPublishers("chat"),
						work: localWork([], [{ ...start, status: "running" }], "chat"),
					},
				],
				board: async () => board,
				saved: async () => [],
				chat: (_, __, helper) => {
					opened = helper;
				},
				link() {},
			},
			new ChangesPage(
				() => [],
				() => "/fixture",
			),
		);
		const close = page.open();
		try {
			await Bun.sleep(0);
			expect(page.stand.count()).toBe(1);
			const shown = page
				.body({ width: 80, height: 15, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
				.rows.map(r => Bun.stripANSI(r))
				.join("\n");
			expect(shown).toMatch(/What’s running\s+2/);
			expect(shown).toContain("Build samples");
			expect(shown).not.toContain("Other build");
			page.key?.({ kind: "press", id: "enter", raw: "" });
			expect(opened).toBe("Scout");
		} finally {
			close();
		}
	} finally {
		ours.close();
		theirs.close();
	}
});

it("keeps eligible finished jobs on their own chat after a feed restart", async () => {
	using tmp = TempDir.createSync("kiosk-restart-");
	const config = { enabled: true, directory: tmp.path(), tickets: ["DEMO", "OLD"] };
	const previous = new KioskFeed(tmp.path(), config.tickets, undefined, undefined, "samples");
	const other = new KioskFeed(tmp.path(), config.tickets, undefined, undefined, "other");
	const finish = (feed: KioskFeed, intent: string) => {
		const now = Date.now();
		feed.job({
			id: intent,
			generation: 1,
			type: "bash",
			status: "completed",
			label: "shell",
			intent,
			startTime: now,
			endTime: now,
		});
	};
	try {
		finish(previous, "DEMO-1 Paint samples");
		finish(previous, "OLD-2 Print labels");
		finish(other, "DEMO-3 Other job");
	} finally {
		previous.close();
		other.close();
	}
	await saveKioskConfig({ ...config, tickets: ["DEMO"] }, tmp.join("kiosk.json"));
	const restarted = new KioskFeed(tmp.path(), ["DEMO"], undefined, undefined, "samples", previous);
	const board = await readBoard(tmp.path(), new AbortController().signal);
	const page = new KioskPage(
		{
			current: () => "samples",
			changesOwner: () => "samples",
			live: () => [{ id: "samples", name: "Samples", publishers: kioskPublishers("samples") }],
			board: async () => board,
			saved: async () => [],
			chat() {},
			link() {},
		},
		new ChangesPage(
			() => [],
			() => "/fixture",
		),
	);
	const close = page.open();
	try {
		await Promise.resolve();
		const text = page
			.body({ width: 48, height: 18, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
			.rows.join("\n");
		expect(board.facts.map(f => f.title).sort()).toEqual(["DEMO-1 Paint samples", "DEMO-3 Other job"]);
		expect(text).toContain("Paint samples");
		expect(text).not.toContain("Other job");
		expect(text).not.toContain("Print labels");
	} finally {
		close();
		restarted.close();
	}
});

it("can page and wheel to the bottom sections in a short narrow pane", () => {
	const changes = new ChangesPage(
		() => [],
		() => "/fixture",
	);
	const page = new KioskPage(
		{
			current: () => "chat",
			changesOwner: () => "chat",
			live: () => [{ id: "chat", name: "Sample", questions: [{ id: "q", text: "Which sample?" }] }],
			board: async () => ({ facts: [], config: {} }),
			saved: async () => [],
			chat() {},
			link() {},
		},
		changes,
	);
	const places = new Places(
		{ kiosk: page, item17: changes, helpers: changes, memory: changes, home: changes },
		() => true,
		"kiosk",
	);
	const pane = places.pane(32)!;
	const screen = () => pane.rows(32, 3, () => ({ rows: [] })).rows.join("\n");
	expect(screen()).toContain("In flight");
	places.key({ kind: "press", id: "pageDown", raw: "" });
	expect(screen()).toContain("Finished");
	pane.scroll?.(-8);
	expect(screen()).toContain("In flight");
	pane.scroll?.(8);
	expect(screen()).toContain("What’s running");
});

it("keeps the picked chat through a rename and reorder, and falls back to the local chat after close", () => {
	const chats = signal([
		{ id: "a", name: "Workshop", questions: [{ id: "q", text: "Choose a frame?" }] },
		{ id: "b", name: "Workshop", questions: [{ id: "q", text: "Choose a lens?" }] },
	]);
	let opened = "";
	const page = new KioskPage(
		{
			live: chats,
			current: () => "b",
			changesOwner: () => "b",
			board: async () => ({ config: {}, facts: [] }),
			saved: async () => [],
			chat: c => {
				opened = c.id;
			},
			link() {},
		},
		new ChangesPage(
			() => [],
			() => "/fixture",
		),
	);
	expect(page.stand.picked()).toBe(1);
	page.stand.pick(0);
	const landmark = page.stand.view(0).shape;
	const [a, b] = chats();
	chats.set([b!, { ...a!, name: "Camera" }]);
	expect(page.stand.view(page.stand.picked())).toMatchObject({ name: "Camera", shape: landmark });
	page.key?.({ kind: "press", id: "enter", raw: "" });
	expect(opened).toBe("a");
	chats.set([b!]);
	page.key?.({ kind: "press", id: "enter", raw: "" });
	expect(opened).toBe("b");
});

it("keeps the selected saved question actionable until a complete refresh confirms its chat is gone", async () => {
	const live = { id: "live", name: "Live", questions: [{ id: "q", text: "Live question?" }] };
	const saved = {
		id: "saved",
		name: "Saved",
		questions: [
			{ id: "skip", text: "First?" },
			{ id: "q", text: "Second?" },
		],
	};
	const other = { id: "other", name: "Other" };
	const final = Promise.withResolvers<readonly KioskChat[]>();
	let refreshing = false;
	let prefix!: (chats: readonly KioskChat[]) => void;
	const opened: string[] = [];
	const page = new KioskPage(
		{
			live: () => [live],
			current: () => live.id,
			changesOwner: () => live.id,
			board: async () => ({ config: {}, facts: [] }),
			saved: (_, publish) => {
				prefix = publish;
				return refreshing ? final.promise : Promise.resolve([other, saved]);
			},
			chat: (chat, q) => opened.push(`${chat.id}:${q?.id}`),
			link() {},
		},
		new ChangesPage(
			() => [],
			() => "/fixture",
		),
	);
	const press = (id: string) => page.key?.({ id, kind: "press", raw: "" });
	let close = page.open();
	try {
		await Promise.resolve();
		press("s");
		page.stand.pick(1);
		press("down");
		close();
		refreshing = true;
		close = page.open();
		press("enter");
		prefix([other]);
		expect(page.stand.view(page.stand.picked()).name).toBe("Saved");
		press("enter");
		final.resolve([other]);
		await Promise.resolve();
		expect(page.stand.view(page.stand.picked()).name).toBe("Live");
		press("enter");
		expect(opened).toEqual(["saved:q", "saved:q", "live:q"]);
	} finally {
		close();
	}
});

it("shows the chosen action and pages to the end of a wrapped question without losing the headings", () => {
	const q = { id: "q", text: "Which " + "very long sample label ".repeat(15) + "should be kept?" };
	let opened = "";
	const page = new KioskPage(
		{
			current: () => "chat",
			changesOwner: () => "chat",
			live: () => [
				{
					id: "chat",
					name: "Samples",
					questions: [q],
					work: localWork([{ name: "Test", tasks: [{ content: "Check example/demo#7", status: "pending" }] }], []),
				},
			],
			board: async () => ({ config: {}, facts: [] }),
			saved: async () => [],
			chat: (_, question) => {
				opened = question?.id || "chat";
			},
			link: url => {
				opened = url;
			},
		},
		new ChangesPage(
			() => [],
			() => "/fixture",
		),
	);
	const press = (id: string) => page.key?.({ kind: "press", raw: "", id });
	const screen = () =>
		page
			.body({ width: 34, height: 7, focused: true, theme: currentTheme(), paint: () => ({ rows: [] }) })
			.rows.map(r => Bun.stripANSI(r))
			.join("\n");
	press("right");
	expect(screen()).toMatch(/In flight[\s\S]*→ example\/demo#7[\s\S]*Waiting on you[\s\S]*What’s running/);
	press("enter");
	expect(opened).toBe("https://github.com/example/demo/issues/7");
	press("down");
	let text = screen();
	for (let i = 0; i < 30 && !text.includes("should be kept?"); i++) {
		expect(text).toMatch(/In flight[\s\S]*Waiting on you[\s\S]*What’s running/);
		press("pageDown");
		text = screen();
	}
	expect(text).toContain("should be kept?");
	press("enter");
	expect(opened).toBe("q");
});

it("keeps the selected question and scroll when returning, and opens the original file details from Finished", async () => {
	const questions = Array.from({ length: 39 }, (_, i) => ({ id: `q${i}`, text: `Choose label ${i}.` }));
	const changes = {
		stand: {
			count: () => 1,
			picked: () => 0,
			pick: () => {},
			view: () => ({
				name: "sign.txt",
				fact: "changed",
				shape: "pine" as const,
				status: "done" as const,
				grown: 1,
				lit: false,
				size: 1,
			}),
		},
		body: () => ({ rows: ["sign.txt", "+1| Green"] }),
	};
	let chosen = "";
	const page = new KioskPage(
		{
			current: () => "labels",
			changesOwner: () => "labels",
			live: () => [
				{ id: "labels", name: "Labels", questions },
				{ id: "other", name: "Other" },
			],
			saved: async () => [],
			board: async () => ({ facts: [], config: {} }),
			chat: (_, q) => {
				chosen = q!.id;
				places.go("chat");
			},
			link() {},
		},
		changes,
	);
	const places = new Places(
		{ kiosk: page, item17: changes, helpers: changes, memory: changes, home: changes },
		() => true,
	);
	const press = (id: string) => places.key({ id, kind: "press", raw: "" });
	const screen = () =>
		places
			.pane(80)!
			.rows(80, 9, () => ({ rows: [] }))
			.rows.map(r => Bun.stripANSI(r));
	try {
		places.go("kiosk");
		await Bun.sleep(0);
		for (let n = 0; n < 4; n++) press("pageDown");
		press("down");
		screen();
		await Promise.resolve();
		const before = screen();
		expect(before.join("\n")).toMatch(/In flight[\s\S]*Waiting on you[\s\S]*Choose label 33\.[\s\S]*What’s running/);
		press("enter");
		expect(chosen).toBe("q33");
		places.go("kiosk");
		await Bun.sleep(0);
		expect(screen()).toEqual(before);
		page.stand.pick(1);
		expect(screen().join("\n")).not.toContain("Changed files");
		page.stand.pick(0);
		for (let n = 0; n < 5; n++) press("pageDown");
		press("enter");
		expect(screen().join("\n")).toContain("+1| Green");
		press("escape");
		expect(page.stand.view(page.stand.picked()).name).toBe("Labels");
		expect(screen().join("\n")).toContain("Changed files");
	} finally {
		places.dispose();
	}
});

it("keeps questions on unrelated follow-ups and repeated answers, even when only one sibling is left", () => {
	const question = assistant("two", null, "Which branch should I use?\n\nWould you prefer a narrow or wide border?");
	const pending = pendingQuestions([question], true);
	expect(pending.map(q => q.text)).toEqual([
		"Which branch should I use?",
		"Would you prefer a narrow or wide border?",
	]);
	const unrelated = user("two");
	const first = user("two", { id: "two", at: 1, excerpt: "Which branch should I use?", decisionId: "two:0" });
	const repeat = user("two", { id: "two", at: 1, excerpt: "Which branch should I use?" });
	expect(
		pendingQuestions(
			[assistant("choice", null, "Blue or green?\nPlease choose a frame.\nIs CI still running?")],
			true,
		).map(q => q.text),
	).toEqual(["Blue or green?", "Please choose a frame."]);
	expect(pendingQuestions([question, unrelated], true)).toEqual(pending);
	expect(pendingQuestions([question, first, repeat], true)).toEqual([pending[1]!]);
	const other = user("two", { id: "two", at: 1, excerpt: "different preview", decisionId: "two:1" });
	expect(pendingQuestions([question, first, repeat, other], true)).toEqual([]);
	expect(
		pendingQuestions(
			[
				assistant(
					"q",
					null,
					"Still waiting on you\nCI is still running.\nTests are pending.\nWaiting on the build to finish.",
				),
				assistant("quoted", "q", "> Which branch should I use?\n\n```\nWould you proceed?\n```"),
			],
			true,
		),
	).toEqual([]);
});
it("keeps real requests, not a self-answered question or a sample question", () => {
	const message = assistant(
		"asks",
		null,
		[
			"Which branch did I use? I used main.",
			"Example:\n\n- Which branch should I use?\n- Is red or blue better?",
			"Build complete. Which branch should I deploy? Both passed staging.",
			"Please let me know: staging or production?",
			"**Still waiting on you:**\n- Send me the release date.",
		].join("\n\n"),
	);
	expect(pendingQuestions([message], true).map(q => q.text)).toEqual([
		"Which branch should I deploy?",
		"Please let me know: staging or production?",
		"Send me the release date.",
	]);
});
it("drops a question answered in the next paragraph, not the next request", () => {
	const m = assistant("asks", null, "Which branch did I use?\n\nI used main. Which branch should I deploy?");
	expect(pendingQuestions([m], true).map(q => q.text)).toEqual(["Which branch should I deploy?"]);
});

it("keeps a permission question when the next paragraph provides background", () => {
	const m = assistant("asks", null, "May I delete the backup?\n\nI used read-only access for the inspection.");
	expect(pendingQuestions([m], true).map(q => q.text)).toEqual(["May I delete the backup?"]);
});

it("uses the unique quotation when an old prose reply index now points at a sibling", () => {
	const first = "Which branch should I deploy?";
	const second = "Which tag should I use?";
	const m = assistant("asks", null, `Which branch did I use?\n\nI used main.\n\n${first}\n\n${second}`);
	const reply = user("asks", { id: "asks", at: 1, excerpt: first, decisionId: "asks:1" });
	expect(pendingQuestions([m, reply, reply], true).map(q => q.text)).toEqual([second]);
	const last = user("asks", { id: "asks", at: 1, excerpt: second, decisionId: "asks:2" });
	expect(pendingQuestions([m, reply, last], true)).toEqual([]);
	if (m.type !== "message") throw Error("fixture");
	// Stored indexes, unlike reparsed ones, still win over a mismatched preview.
	expect(pendingQuestions([{ ...m, kioskDecisions: [first, second] }, reply], true).map(q => q.text)).toEqual([first]);
});

it("skips nested example headings until a peer heading starts real requests", () => {
	const m = assistant(
		"asks",
		null,
		[
			"## Examples",
			"### Questions for you",
			"Which sample should I pick?",
			"#### More",
			"Choose a second sample.",
			"## Still waiting on you",
			"Send me the release date.",
		].join("\n\n"),
	);
	expect(pendingQuestions([m], true).map(q => q.text)).toEqual(["Send me the release date."]);
});

it("keeps a real question on the same line after an example", () => {
	const m = assistant(
		"asks",
		null,
		[
			"For example, staging is available. Which environment should I deploy to?",
			"For example: “Which branch? Should I merge? Can I ship?” Which tag should I use?",
			"E.g. should I ask for a sample? Would you like to see the release notes?",
		].join("\n\n"),
	);
	expect(pendingQuestions([m], true).map(q => q.text)).toEqual([
		"Which environment should I deploy to?",
		"Which tag should I use?",
		"Would you like to see the release notes?",
	]);
});

it.skipIf(process.platform === "win32")(
	"reads only the selected custom bucket, and only hides a parent whose latest turn the copy contains",
	async () => {
		using tmp = TempDir.createSync("kiosk-buckets-");
		const dir = tmp.join("custom"),
			other = tmp.join("outside");
		await Promise.all([mkdir(dir), mkdir(other)]);
		const seed = async (file: string, id: string, entries: SessionEntry[], parent?: string) =>
			Bun.write(
				file,
				[{ type: "session", version: 3, id, cwd: dir, timestamp: date, continuationOf: parent }, ...entries]
					.map(e => JSON.stringify(e))
					.join("\n") + "\n",
			);
		const first = assistant("start", null, "Which label should I use?");
		const parent = dir + "/parent.jsonl",
			copy = dir + "/copy.jsonl";
		await seed(other + "/outside.jsonl", "outside", [assistant("alone", null, "Which painting should I hang?")]);
		await symlink(other + "/outside.jsonl", dir + "/outside-link.jsonl");
		await seed(parent, "parent", [first]);
		await seed(copy, "copy", [first, assistant("child", "start", "Which frame should I use?")], "parent");
		const history = new KioskHistory();
		const read = () => history.read(dir, undefined, new AbortController().signal, () => {});
		expect((await read()).map(c => c.id)).toEqual(["copy"]);
		const reset: SessionEntry = { type: "reset_boundary", id: "clear", parentId: "start", timestamp: date };
		await seed(copy, "copy", [first, reset], "parent");
		expect(await read()).toEqual([]);
		await seed(copy, "copy", [first, reset, assistant("after", "clear", "Which frame should I use?")], "parent");
		expect((await read()).flatMap(c => c.questions?.map(q => q.text))).toEqual(["Which frame should I use?"]);
		await seed(parent, "parent", [first, assistant("own", "start", "Which map should I use?")]);
		const divergent = await read();
		expect(divergent.map(c => c.id).sort()).toEqual(["copy", "parent"]);
		expect(divergent.find(c => c.id === "parent")?.questions?.at(-1)?.text).toBe("Which map should I use?");
	},
);
function askForm(html: string): SessionEntry {
	const m = assistant("asked", null, "");
	if (m.type !== "message" || m.message.role !== "assistant") throw Error("fixture");
	m.message.stopReason = "toolUse";
	m.message.content = [{ type: "toolCall", name: "ask", id: "form", arguments: { html } }];
	return m;
}

function askResult(answers: FormAnswer[], timedOut: boolean): SessionEntry {
	return {
		type: "message",
		id: "result",
		parentId: "asked",
		timestamp: date,
		message: {
			role: "toolResult",
			toolName: "ask",
			toolCallId: "form",
			content: [],
			isError: false,
			details: { answers, ...(timedOut ? { timedOut } : {}) },
			timestamp: 2,
		},
	};
}

it("does not offer any field from a saved unsupported Ask", () => {
	const ask = askForm('<form><input name="first"><booldeck><card name="second">Keep?</card></booldeck></form>');
	expect(pendingQuestions([ask], true)).toEqual([]);
});

it("omits unreachable selects without shifting later field targets or saved reply IDs", () => {
	const html = `<form><input><input name="first" value="Default">
		<select name="blocked"><option disabled>Stage</option><option disabled>Production</option></select>
		<select name="target"><option disabled>Local</option><option>Remote</option></select></form>`;
	const ask = askForm(html);
	const ids = (entries: SessionEntry[]) => pendingQuestions(entries, true).map(q => [q.control, q.id]);
	expect(ids([ask])).toEqual([
		[1, "asked:ask:form:0"],
		[3, "asked:ask:form:2"],
	]);
	expect(ids([ask, user("asked", { id: "asked", at: 1, excerpt: "target", decisionId: "asked:ask:form:2" })])).toEqual(
		[[1, "asked:ask:form:0"]],
	);
	const form = parseHtmlForm(html);
	expect(ids([ask, askResult(formAnswers(form, defaultFormData(form)), true)])).toEqual([]);
});

it("does not treat an unreachable duplicate label as a unique legacy quotation", () => {
	const ask =
		askForm(`<form><label>Which target?<select name="blocked"><option disabled>Local</option></select></label>
		<label>Which target?<input name="reachable"></label></form>`);
	const reply = user("asked", { id: "asked", at: 1, excerpt: "Which target?" });
	expect(pendingQuestions([ask, reply], true).map(q => [q.text, q.control])).toEqual([["Which target?", 1]]);
});

it("recovers only a genuine unanswered ask call, keeps its source and never recreates an approval", async () => {
	using tmp = TempDir.createSync("kiosk-ask-");
	const file = tmp.join("ask.jsonl");
	const m = assistant("asked", null, "");
	if (m.type !== "message" || m.message.role !== "assistant") throw Error("fixture");
	m.message.stopReason = "toolUse";
	m.message.content = [
		{
			type: "toolCall",
			name: "ask",
			id: "form",
			arguments: { html: "<form><label>Which palette?<input name='palette' required></label></form>" },
		},
		{ type: "toolCall", name: "bash", id: "grant", arguments: { command: "not executed" } },
	];
	const result = (name: string, call: string, text: string, error: boolean, details?: unknown) => ({
		type: "message",
		id: "result-" + call,
		parentId: call === "form" ? "result-grant" : "asked",
		timestamp: date,
		message: {
			role: "toolResult",
			toolName: name,
			toolCallId: call,
			content: [{ type: "text", text }],
			isError: error,
			details,
			timestamp: 2,
		},
	});
	const seed = async (...tail: unknown[]) =>
		Bun.write(
			file,
			[
				{ type: "session", version: 3, id: "form-chat", cwd: tmp.path(), timestamp: date },
				m,
				result("bash", "grant", "Approval expired", true),
				...tail,
			]
				.map(e => JSON.stringify(e))
				.join("\n") + "\n",
		);
	await seed();
	const expected = [{ id: "asked:ask:form:0", entry: "asked", callId: "form", control: 0, text: "Which palette?" }];
	expect((await savedKioskChat(file))?.questions).toEqual(expected);
	await seed(
		result(
			"ask",
			"form",
			"Previous Trailcam process exited before this tool returned; its outcome is unknown.",
			true,
		),
	);
	expect((await savedKioskChat(file))?.questions).toEqual(expected);
	await seed(result("ask", "form", "No answer was given.", false, { timedOut: true, answers: [] }));
	expect((await savedKioskChat(file))?.questions).toEqual(expected);
	await seed(
		result("ask", "form", "Default accepted.", false, {
			timedOut: true,
			answers: [{ name: "palette", question: "Which palette?", answer: "Blue" }],
		}),
	);
	expect((await savedKioskChat(file))?.questions).toEqual([]);
	await seed(result("ask", "form", "Palette: Blue", false));
	expect((await savedKioskChat(file))?.questions).toEqual([]);
});
