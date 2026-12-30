import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
	eventually,
	installed,
	jot,
	legacyReceipt,
	Pair,
	preference,
	type Proposal,
	type Screen,
} from "./fixtures/installed-pair";

const profile = "default";
const firstCorrection = "Correction: I prefer almond colored diagrams, not blue ones.";
const notice = "Essence is on.";
const pageModel = "Which model picks the memory page";
const title = "Essence • Choose a store";
const reason = "Replace the tangled label.";

const consentFile = (f: Pair, name: string) =>
	f.document(path.join(path.dirname(f.store(name)), "essence-consent.json"));

const portraitIdentity = (text: string) => text.split(/^### 1\. IDENTITY\n/m)[1]?.trim();
/** The page the corrections about diagrams and drawings are learned into. */
const drawings = (f: Pair, name = profile) => f.document(path.join(f.store(name), "landscapes/drawings.md"));

/**
 * Essence is on by default: the first session with a chat model creates the profile's private store, grants learning
 * to that chat model (applied automatically), turns on chat context and checks, and says so once. Then it asks once
 * which model picks the memory page; the word ranking alone adds no calls. Setup sends nothing.
 * Scenarios that are not about learning turn it off, so its background synthesis cannot interleave with their calls.
 */
async function fresh(f: Pair, name = profile, keepLearning = true) {
	await f.init(name);
	const screen = f.launch(name);
	await screen.pick(notice, "Got it");
	// It opens on a small model of the chat's company, below the first option.
	await screen.pick(pageModel, "Off: word ranking alone", "up");
	const portrait = path.join(f.store(name), "portrait.md");
	await eventually(() => f.document(portrait).exists(), Boolean, "Fresh portrait was not created");
	const text = f.file("read", portrait);
	expect(portraitIdentity(text)).toStartWith("**The user's name:** not known yet\n\n");
	expect(text).toContain("**I'm Mabus, ");
	expect(consentFile(f, name).json().consent).toMatchObject({
		mode: "fresh",
		path: f.store(name),
		scope: "personal",
		learning: { provider: "anthropic", id: "chat", policy: "automatic" },
		checks: { enabled: true },
	});
	if (!keepLearning) {
		await menu(screen, "Learning");
		await screen.pick("Learning:", "Turn learning off");
		await eventually(
			() => consentFile(f, name).json().consent.learning,
			l => l === false,
			"Learning off",
		);
	}
	return screen;
}
async function menu(s: Screen, target: string) {
	await s.command("/essence");
	await s.pick("Essence: ", target);
}
/** Replace the default grant with an explicit synthesis model that reviews first, and give it a page to learn into. */
async function learning(f: Pair, s: Screen, name = profile) {
	await f.wire(f.store(name), "browse.create", {
		kind: "landscape",
		slug: "drawings",
		title: "Drawings",
		triggers: ["diagrams", "drawing"],
	});
	await menu(s, "Learning");
	await s.pick("Learning:", "Change learning consent");
	await s.pick("Which provider and model", "fixture/learn");
	await s.pick("What happens to validated proposals?", "Review first");
	await s.pick("Enable learning?", "Yes");
	await eventually(
		() => consentFile(f, name).json().consent.learning?.id,
		id => id === "learn",
		"Explicit learning consent",
	);
}
async function say(f: Pair, s: Screen, line: string) {
	const start = f.byModel("chat").length;
	await s.command(line);
	await eventually(
		() => ({ calls: f.byModel("chat").length, terminal: s.text() }),
		state => state.calls > start,
		`Chat did not receive ${line}`,
	);
	const call = f.byModel("chat")[start]!;
	await s.see(`${f.chatLine} ${f.calls.indexOf(call) + 1}.`);
}
async function capture(f: Pair, s: Screen, line: string, submit = () => say(f, s, line)) {
	const before = f.byModel("learn").length;
	await submit();
	expect(f.byModel("learn")).toHaveLength(before);
	await s.quit();
	expect(f.byModel("learn")).toHaveLength(before); // Shutdown journals a reference; it never sends the slice.
	const next = f.launch(profile, true);
	await eventually(
		() => f.byModel("learn"),
		c => c.length === before + 1,
		"Next launch did not drain the reference",
	);
	const body = f.byModel("learn")[before]!.body!;
	expect(body.tools ?? []).toEqual([]);
	expect(JSON.stringify(body.messages)).toContain(line);
	return next;
}
async function inspectReview(s: Screen, recoverInterrupted = false, line = preference) {
	await menu(s, "Changes");
	if (recoverInterrupted) await s.pick("Recover interrupted change?", "Yes");
	await s.pick("Essence • Changes", "Learned changes");
	await s.pick("Essence • Learned changes", "pending ·");
	const diff = await s.see("a Approve");
	expect(diff).toContain("Target: landscape:drawings");
	expect(diff).toContain("fixture/learn");
	expect(diff).toContain(line);
	expect(diff).toContain("Range:");
}
async function applyReview(s: Screen, action: "approve" | "reject") {
	s.key(action === "approve" ? "a" : "r");
	await s.see(`Change ${action === "approve" ? "approved" : "rejected"}.`);
}
async function review(s: Screen, action: "approve" | "reject", line = preference) {
	await inspectReview(s, false, line);
	await applyReview(s, action);
}
async function append(s: Screen, note: string) {
	await s.command("/essence sketch");
	await s.pick("Essence • Sketchbook", "Append a sketch");
	await s.see("Append a timestamped sketch");
	await s.input(note, "\x11");
	await s.see("Essence • month:");
	await s.see(note);
	s.key("\x1b");
	await s.pick("Essence • Sketchbook", "Back");
}
async function identity(f: Pair, root: string, line: string) {
	const doc = await f.wire<{ text: string; baseHash: string }>(root, "browse.read", { id: "portrait" });
	await f.wire(root, "browse.edit", {
		id: "portrait",
		baseHash: doc.baseHash,
		text: `${doc.text.trimEnd()}\n\n${line}\n`,
	});
}
/** Chat context is on by default; its only choice is an optional action-rules landscape. */
async function actionRules(f: Pair, s: Screen, landscape: string) {
	await s.command("/essence context");
	await s.pick("Essence • Chat context", "Choose action rules");
	await s.pick("Essence • Landscapes", `landscape:${landscape}`);
	await eventually(
		() => consentFile(f, profile).json().consent.context?.landscape,
		id => id === `landscape:${landscape}`,
		"Action rules were not saved",
	);
}
async function accepted(f: Pair, p: Proposal) {
	expect((await f.cursors(p.source)).accepted).toContainEqual(p.source);
}

// No workspace product imports. The runtime, menus, session log, event dispatch, queue and engine are all installed.
if (!installed)
	process.stderr.write(
		"Skipping installed-pair acceptance: set TEST_TRAILCAM_BIN and TEST_ESSENCE_ENTRY to the absolute installed paths in the offline release runner.\n",
	);
describe.skipIf(!installed)(
	installed
		? "Installed pair — deterministic loopback, not live inference"
		: "SKIP installed pair: supply absolute TEST_TRAILCAM_BIN and TEST_ESSENCE_ENTRY inside the offline release runner",
	() => {
		test("1. default setup makes no calls; renewed consent delivers only the correction for review and append", async () => {
			await using f = new Pair();
			let s = await fresh(f);
			expect(f.calls).toEqual([]);
			const root = f.store(profile);
			const before = await f.wire<{ text: string; baseHash: string }>(root, "browse.read", { id: "portrait" });
			const portraitFile = path.join(root, "portrait.md");
			expect(before.baseHash).toMatch(/^[a-f0-9]{64}$/);
			expect(await f.document(`${portraitFile}.sha256`).exists()).toBe(false);
			expect([...before.text.matchAll(/^### (\d+)\. /gm)].map(m => Number(m[1]))).toEqual([1]);
			await say(f, s, "Observe the early purple comet.");
			expect(JSON.stringify(f.byModel("chat")[0]!.body)).toContain("**I'm Mabus, ");
			await learning(f, s);
			expect(f.byModel("learn")).toEqual([]);
			const privateTool = "Cinnabar reference card 71";
			const privatePaste = "Vermilion attachment card 29";
			f.file("write", path.join(f.cwd, "reference.txt"), privateTool);
			s = await capture(f, s, firstCorrection, async () => {
				f.nextRead = "reference.txt";
				s.key(`${firstCorrection} `);
				await s.see(firstCorrection);
				const paste = Array.from({ length: 12 }, (_, i) => `${privatePaste} ${i}`).join("\n");
				s.key(`\x1b[200~${paste}\x1b[201~`);
				await s.pick("Pasted 12 lines", "Attach as a wrapped block");
				await eventually(
					() => s.text(),
					t => t.includes(firstCorrection) && !t.includes("Attach as a wrapped block"),
					"Attached private paste",
				);
				s.key("\r");
				const sent = await eventually(
					() => f.byModel("chat").at(-1),
					c => !!c?.body && JSON.stringify(c.body).includes(privateTool),
					"Chat never received the real read tool result",
				);
				const payload = JSON.stringify(sent!.body);
				expect(payload).toContain(privatePaste);
				expect(payload).toContain("current working directory");
				await s.see(`${f.chatLine} ${f.calls.indexOf(sent!) + 1}.`);
			});
			const p = await f.pending(profile),
				page = drawings(f);
			expect(page.text()).not.toContain(preference);
			expect(JSON.stringify(f.byModel("learn")[0]!.body)).not.toContain("early purple comet");
			const learn = JSON.stringify(f.byModel("learn")[0]!.body);
			for (const excluded of [privateTool, privatePaste, "current working directory"])
				expect(learn).not.toContain(excluded);
			// The tool call travels as one line; what it read never does.
			expect(learn).toMatch(/\[tool\] _?read: [^"\\]*reference\.txt/);
			await review(s, "approve");
			await accepted(f, p);
			expect(page.text()).toContain(preference);
			expect(f.document(portraitFile).text()).toBe(before.text);
			// The restarted chat accepts keys immediately: neither the notice nor the answered question comes back.
			await say(f, s, "Check the changed memory.");
			expect(s.text()).not.toContain(notice);
			expect(s.text()).not.toContain(pageModel);
			const count = f.calls.length;
			await append(s, jot);
			expect(f.calls).toHaveLength(count);
			if (legacyReceipt) {
				await using upgraded = new Pair(true);
				const receipt = JSON.parse(upgraded.file("receipt", legacyReceipt));
				expect(receipt.home).toBe(upgraded.home);
				const files = [
					".trailcam/essence/portrait.md",
					".trailcam/essence/sketchbook/current.md",
					".trailcam/scripts/note",
					".trailcam/essence-hooks.json",
				];
				expect(Object.keys(receipt.sha256).sort()).toEqual([...files].sort());
				const verify = () => {
					for (const file of files)
						expect(upgraded.file("sha256", path.join(upgraded.home, file))).toBe(receipt.sha256[file]);
				};
				verify();
				await upgraded.init(profile);
				const cli = upgraded.launch(profile);
				await cli.pick(notice, "Turn Essence off");
				// The notice goes to Chat, not the Home page shown at startup.
				await cli.see("Open Chats");
				cli.key("\x1bOS"); // F4
				await cli.see("Essence is off.");
				await cli.quit();
				verify();
				expect(upgraded.calls).toEqual([]);
			}
		}, 90_000);

		test("Memory saves a page and undoes it only while the tab is open, without changing Undo history", async () => {
			await using f = new Pair();
			const s = await fresh(f, profile, false);
			const root = f.store(profile);
			const id = "stroke:water";
			const file = path.join(root, "strokes/water.md");
			const original = "# Stroke: Water the pears\n\n1. Wait ten minutes.\n";
			// Seed a real history entry: manual Save and Undo must neither add to it nor undo it.
			const seed = await f.wire<{ transactionId: string }>(root, "memory.save", {
				id,
				create: original,
				reason: "A release check.",
			});
			const history = () => f.wire(root, "history.list", { profileId: profile, saves: true });
			const beforeHistory = await history();
			expect(beforeHistory).toMatchObject({ items: [{ transactionId: seed.transactionId, undone: false }] });
			const revision = async (expected: string) => {
				expect(f.file("read", file)).toBe(expected);
				const page = await f.wire<{ text: string; baseHash: string }>(root, "browse.read", { id, human: true });
				expect(page.text).toBe(expected);
				expect(page.baseHash).toMatch(/^[0-9a-f]{64}$/);
				return page.baseHash;
			};
			const before = await revision(original);
			const save = async (addition: string) => {
				await s.see("Edit (Enter)");
				s.key("\r");
				await s.see(`Edit ${id}`);
				await s.input(addition, "\x11"); // Ctrl+Q: Save
				await s.see("Undo edit (Alt+U)");
				await s.see(addition);
				expect(await history()).toEqual(beforeHistory);
				return revision(original + addition);
			};

			const openWaterStroke = async () => {
				await s.tab("Memory");
				await s.see("No request captured for this chat.");
				s.key("\x1b[C"); // Working memory → stored Identity.
				await s.see("/essence, then Edit Identity");
				s.key("\x1b[C"); // Identity → the seeded stroke.
				await s.see("Wait ten minutes.");
			};
			await openWaterStroke();
			const saved = await save("Check the soil.");
			expect(saved).not.toBe(before);
			s.key("\x1bu"); // Alt+U
			await s.see("Edit undone.");
			await s.see("Edit (Enter)");
			expect(s.text()).not.toContain("Undo edit (Alt+U)");
			expect(s.text()).not.toContain("Check the soil.");
			const restored = await revision(original);
			expect(restored).not.toBe(saved);
			expect(restored).not.toBe(before); // Restored bytes are a new revision.
			expect(await history()).toEqual(beforeHistory);

			const kept = "Check the leaves.";
			const last = await save(kept);
			await s.tab("Home");
			await s.see("Open Chats");
			await openWaterStroke();
			await s.see(kept);
			expect(s.text()).toContain("Edit (Enter)");
			expect(s.text()).not.toContain("Undo edit (Alt+U)");
			s.key("\x1bu");
			s.key("\r");
			await s.see(`Edit ${id}`); // The reopened editor still has the saved text after Alt+U.
			await s.see(kept);
			s.key("\x1b");
			await s.see("Edit (Enter)");
			expect(await revision(original + kept)).toBe(last);
			expect(await history()).toEqual(beforeHistory);
			expect(f.calls).toEqual([]);
		}, 60_000);

		test("a real Mabus portrait can be customized and is carried into the next turn", async () => {
			await using f = new Pair();
			const s = await fresh(f, profile, false);
			const portrait = path.join(f.store(profile), "portrait.md");
			const before = f.file("sha256", portrait);
			await s.command("/essence interview");
			await s.see("Identity interview · 1 of 10");
			s.key("\x1b");
			await s.see("Identity interview cancelled.");
			expect(f.file("sha256", portrait)).toBe(before);

			await s.command("/essence interview");
			for (let i = 1; i <= 7; i++) {
				await s.see(`Identity interview · ${i} of 10`);
				s.key("\r");
			}
			await s.see("A yes-man");
			s.key("\r");
			await s.see("Done");
			// Checked rows have no cursor glyph; move from the first row to Done.
			s.key("\x1b[B".repeat(5));
			s.key("\r");
			for (let i = 9; i <= 10; i++) {
				await s.see(`Identity interview · ${i} of 10`);
				s.key("\r");
			}
			await s.pick("Your agent's Identity", "Save");
			await s.see("Saved your agent's Identity.");
			const interviewed = portraitIdentity(f.file("read", portrait))!;
			expect(interviewed).toStartWith("**The user's name:** not known yet\n\nI am Mabus. I am your tool.");
			expect(f.calls).toEqual([]);

			await say(f, s, "Hello, Kestrel.");
			expect(f.file("read", portrait)).toContain(interviewed);
			expect(JSON.stringify(f.byModel("chat").at(-1)!.body)).toContain("I am Mabus. I am your tool.");
			await s.quit();
		}, 60_000);

		test.each([false, true])(
			"2. resume + compact reload selected memory; exactly one corrective turn (imported Stop: %s)",
			async imported => {
				await using f = new Pair();
				let s = await fresh(f, profile, false);
				const root = f.store(profile);
				// Identity is a manual user edit, never a synthesis target. Seed only via the installed public contract.
				const id = "I am a lantern keeper.";
				await identity(f, root, id);
				for (const [slug, title, trigger] of [
					["atlas", "Keep a silver compass", "quasar"],
					["vault", "Unrelated brass telescope", "zirconium"],
				] as const)
					await f.wire(root, "browse.create", {
						kind: "landscape",
						slug,
						title,
						triggers: [trigger],
					});
				const fired = path.join(f.home, "compat-stops");
				/** The replies the imported Stop hook must have been given, once each and in this order. */
				const judged: string[] = [];
				const hookRan = async () => {
					const log = await eventually(
						() => (f.document(fired).exists() ? f.file("read", fired) : ""),
						text => text.endsWith("\n") && text.split("\n").length > judged.length,
						"Imported Stop hook did not run once per turn",
					);
					expect(Bun.JSONL.parse(log)).toEqual(
						judged.map(reply =>
							expect.objectContaining({ hook_event_name: "Stop", last_assistant_message: reply }),
						),
					);
				};
				const replyTo = (call: (typeof f.calls)[number]) => `${f.chatLine} ${f.calls.indexOf(call) + 1}.`;
				let hookTurns = 0;
				if (imported) {
					await s.quit();
					// Only synthetic user settings; no Claude installation or user credentials are present.
					f.file(
						"write",
						path.join(f.home, ".claude/settings.json"),
						JSON.stringify({
							hooks: {
								Stop: [
									{
										hooks: [
											{
												type: "command",
												command: 'IFS= read -r payload; printf "%s\\n" "$payload" >> "$HOME/compat-stops"',
											},
										],
									},
								],
							},
						}),
					);
					for (const [args, prompt] of [
						[["import", "claude-code"], "Apply this plan?"],
						[["trust", path.join(f.home, ".trailcam/agent/hooks.yml")], "Approve all of this?"],
					] as const) {
						const cli = f.screen([...args]);
						await cli.see(prompt);
						cli.key("y\r");
						expect(await cli.proc.exited).toBe(0);
					}
					s = f.launch(profile);
					hookTurns = f.byModel("chat").length;
				}
				f.file(
					"write",
					path.join(root, "checks.json"),
					JSON.stringify({
						rules: [
							{
								id: "diagram-label",
								break: "Tangled label",
								enabled: false,
								reason,
							},
						],
					}),
				);
				await actionRules(f, s, "atlas");
				await append(s, jot);
				await say(f, s, "Begin a field trip.");
				if (imported) {
					// The hook runs after the native check. Quitting while that check still runs would skip it.
					judged.push(replyTo(f.byModel("chat").at(-1)!));
					await hookRan();
				}
				await s.quit();
				s = f.launch(profile, true);
				// /essence context waits for the resumed session's memory to load.
				await s.command("/essence context");
				await s.see("Loaded: portrait, landscape:atlas");
				await s.pick("Essence • Chat context", "Back");
				const assertMemory = () => {
					const body = JSON.stringify(f.byModel("chat").at(-1)!.body);
					expect(body).toContain(id);
					expect(body).toContain("Keep a silver compass");
					// Essence 3.14.0 (landscapeList) names every landscape; the text of an unrelated page stays out.
					expect(body).toContain("- landscape:vault: Landscape: Unrelated brass telescope");
					expect(body).not.toContain("[landscape:vault]");
					expect(body).not.toContain("zirconium");
					// Essence 3.10.0 (recentSketches) sends the newest sketchbook lines with chat context.
					expect(body).toContain(jot);
				};
				await say(f, s, "What do we need today?");
				assertMemory();
				const afterCompact = "My compass points to the second tower.";
				await identity(f, root, afterCompact);
				await s.command("/compact soft");
				await eventually(
					() => f.byModel("summary").length,
					n => n > 0,
					"Compaction must call the fixture summary model",
				);
				await s.see("Soft compacted");
				await say(f, s, "What about tomorrow?");
				assertMemory();
				expect(JSON.stringify(f.byModel("chat").at(-1)!.body)).toContain(afterCompact);
				await s.command("/essence sketch");
				await s.pick("Essence • Sketchbook", "Monthly sketches");
				await s.pick("Essence • Monthly sketches", "month:");
				await s.see("/ search");
				s.key("/");
				await s.see("Search this month");
				await s.input("solar atlas");
				await s.see(jot);
				s.key("\x1b");
				await s.pick("Essence • Sketchbook", "Back");
				if (imported) {
					judged.push(
						...f
							.byModel("chat")
							.slice(hookTurns + judged.length)
							.map(replyTo),
					);
					await hookRan();
				}
				await menu(s, "Checks");
				await s.pick("Essence • Checks", "Off · diagram-label");
				await s.pick("diagram-label", "Turn rule on");
				await s.see("diagram-label enabled");
				f.chatLine = "Tangled label";
				const n = f.byModel("chat").length;
				await say(f, s, "Label the next diagram.");
				await eventually(
					() => consentFile(f, profile).json().consent.checks?.last?.outcome,
					outcome => outcome === "completed",
					"Native corrective turn did not settle",
				);
				await menu(s, "Checks");
				const checks = await s.see("(completed)");
				expect(checks).toContain("diagram-label");
				expect(checks).toContain(reason);
				await s.pageTo("Essence • Checks", "Stop owner: native");
				expect(f.byModel("chat")).toHaveLength(n + 2);
				const correction = f.byModel("chat").at(-1)!.body!;
				expect(correction.tools ?? []).toEqual([]);
				expect(JSON.stringify(correction.messages)).toContain(reason);
				if (imported) {
					// The user's own hook runs next to the native check on the caught reply, then on the corrected one.
					judged.push(...f.byModel("chat").slice(n).map(replyTo));
					await hookRan();
					const active = Bun.JSONL.parse(f.file("read", fired)) as { stop_hook_active: boolean }[];
					expect(active.slice(-2).map(stop => stop.stop_hook_active)).toEqual([false, true]);
				}
				await s.pick("Essence • Checks", "On · diagram-label");
				await s.pick("diagram-label", "Turn rule off");
				await s.see("diagram-label disabled");
				await say(f, s, "Label the final diagram.");
				if (imported) {
					judged.push(replyTo(f.byModel("chat").at(-1)!));
					await hookRan();
				}
				await s.quit();
				expect(f.byModel("chat")).toHaveLength(n + 3);
				if (imported) await hookRan();
			},
			120_000,
		);

		test("3a. reject and fail without advancing the cursor or replaying; undo never overwrites a newer edit", async () => {
			await using f = new Pair();
			let s = await fresh(f);
			await learning(f, s);
			const doc = drawings(f),
				original = doc.text();
			const rejected = "Use violet instead of red for the first drawing.";
			s = await capture(f, s, rejected);
			const first = await f.pending(profile);
			await review(s, "reject", rejected);
			expect(await doc.text()).toBe(original);
			expect(await f.cursors(first.source)).toEqual({
				accepted: [],
				pending: [],
				rejected: [first.source],
			});
			f.badProposal = true;
			const failed = "Use graphite for the second drawing.";
			s = await capture(f, s, failed);
			await menu(s, "Learning");
			await s.see("failed");
			await s.pick("Learning:", "Back");
			expect((await f.cursors(first.source)).accepted).toEqual([]);
			expect(await doc.text()).toBe(original);
			f.badProposal = false;
			s = await capture(f, s, firstCorrection);
			const third = await f.pending(profile);
			expect(third.source.start).toBeGreaterThan(first.source.end);
			const sends = f.byModel("learn").map(c => JSON.stringify(c.body));
			expect(sends.filter(body => body.includes(rejected))).toHaveLength(1);
			expect(sends.filter(body => body.includes(failed))).toHaveLength(1);
			await review(s, "approve");
			await accepted(f, third);
			await menu(s, "Changes");
			await s.pick("Essence • Changes", "Undo history");
			await s.pick("Essence • Undo history", "approve ·");
			await s.see("Essence • Undo preview");
			const manual = `${doc.text()}\nThe person edited this later.\n`;
			f.file("write", path.join(f.store(profile), "landscapes/drawings.md"), manual);
			s.key("u");
			// The warning can wrap at the Chat track, its thumb or the jump arrow.
			await eventually(
				() => s.text(),
				frame =>
					frame
						.split("\n")
						.map(row => row.split(/[│┃█↓] │/u, 1)[0]!.trim())
						.join(" ")
						.includes("No files were overwritten"),
				"Waiting for the undo conflict warning in Chat",
			);
			expect(await doc.text()).toBe(manual);
			expect((await f.cursors(third.source)).accepted).toEqual([third.source]);
		}, 120_000);

		test("3b. crash after page replacement; restart restores original files and pending review", async () => {
			await using f = new Pair();
			let s = await fresh(f);
			const store = f.store(profile);
			await learning(f, s);
			s = await capture(f, s, firstCorrection);
			const p = await f.pending(profile);
			await s.quit();
			const doc = drawings(f),
				original = doc.text();
			// Kill at the real durability barrier right after the page exchange.
			const crash = `import hashlib, os, runpy, sys
entry, page, before = sys.argv[1:]
def stop(frame, event, function):
 if event == 'c_call' and function is os.fsync:
  with open(page, 'rb') as f:
   if hashlib.sha256(f.read()).hexdigest() != before: os._exit(72)
sys.setprofile(stop)
runpy.run_path(entry, run_name='__main__')`;
			const proc = Bun.spawn(
				f.argv([
					"/usr/bin/python3",
					"-IBS",
					"-c",
					crash,
					f.entry,
					path.join(store, "landscapes/drawings.md"),
					new Bun.CryptoHasher("sha256").update(original).digest("hex"),
				]),
				{
					cwd: f.cwd,
					env: f.env,
					stdin: new Blob([
						JSON.stringify({
							v: 1,
							id: "crash",
							op: "proposal.approve",
							args: { path: store, proposalId: p.proposalId },
						}),
					]),
					stdout: "pipe",
					stderr: "pipe",
					timeout: 5000,
				},
			);
			expect(await proc.exited, await proc.stderr.text()).toBe(72);
			expect(await doc.text()).toContain(preference);
			s = f.launch(profile, true);
			await inspectReview(s, true);
			expect(await doc.text()).toBe(original);
			expect(await f.cursors(p.source)).toEqual({
				accepted: [],
				rejected: [],
				pending: [p.source],
			});
			await applyReview(s, "approve");
			expect(await doc.text()).toContain(preference);
			await accepted(f, p);
			expect(f.byModel("learn")).toHaveLength(1);
		}, 90_000);

		test("3c. opening a new sketch month carries the latest open item exactly once", async () => {
			await using f = new Pair();
			const s = await fresh(f);
			const dir = path.join(f.store(profile), "sketchbook");
			const prior =
				"# Sketchbook 2001-01\n- 2001-01-01 09:00 UTC WORK LIST:\n  1. Old pattern\n\n- 2001-01-20 10:00 UTC WORK LIST:\n  1. Mend the compass strap\n";
			f.file("write", path.join(dir, "2001-01.md"), prior);
			await append(s, jot);
			await append(s, "Check the sundial.");
			const files = f.file("months", dir).split("\n").filter(Boolean);
			expect(files).toHaveLength(2);
			const current = f.file(
				"read",
				path.join(
					dir,
					files.find(x => x !== "2001-01.md")!,
				),
			);
			expect(current.split("Mend the compass strap")).toHaveLength(2);
			expect(current).toContain(jot);
			expect(current).toContain("Check the sundial.");
			expect(current).not.toContain("Old pattern");
			expect(f.file("read", path.join(dir, "2001-01.md"))).toBe(prior);
		}, 60_000);

		test("resume input: /essence submitted as soon as the restored composer appears opens its menu", async () => {
			await using f = new Pair();
			const original = await fresh(f, profile, false);
			await identity(f, f.store(profile), "I collect star charts.");
			await say(f, original, "Plan a stargazing trip.");
			await original.quit();

			const resumed = f.launch(profile, true);
			// Submit at the first visible composer, without waiting for Essence to finish loading.
			await resumed.command("/essence");
			await resumed.see("Change store");
			expect(f.calls).toHaveLength(1);
		}, 60_000);

		test("4. separate profiles see only their own memory; binding an existing store needs an explicit choice", async () => {
			await using f = new Pair();
			const red = "I draw redwood maps.",
				blue = "I map blue lagoons.";
			for (const [name, line] of [
				["red", red],
				["blue", blue],
			] as const) {
				const s = await fresh(f, name, false);
				await identity(f, f.store(name), line);
				await say(f, s, `Read the ${name} card.`);
				const redPortrait = path.join(f.store("red"), "portrait.md");
				if (name === "red") {
					// Arm relatime even on a recently-created store. Calibrate with a real companion read;
					// an unsupported noatime filesystem cannot provide negative evidence.
					f.file("age", redPortrait);
					await f.wire(f.store("red"), "browse.read", { id: "portrait" });
					expect(
						Number(f.file("atime", redPortrait)),
						"Use a scratch volume with access-time tracking",
					).toBeGreaterThan(1000);
				} else {
					expect(Number(f.file("atime", redPortrait)), "Blue accessed the unbound red portrait").toBe(1000);
				}
				await s.quit();
				if (name === "red") f.file("age", redPortrait);
			}
			const by = (name: string) => f.calls.filter(c => c.path.startsWith(`/${name}/`));
			expect(by("red")).toHaveLength(1);
			expect(by("blue")).toHaveLength(1);
			expect(JSON.stringify(by("red"))).toContain(red);
			expect(JSON.stringify(by("red"))).not.toContain(blue);
			expect(JSON.stringify(by("blue"))).toContain(blue);
			expect(JSON.stringify(by("blue"))).not.toContain(red);
			const before = f.file("sha256", path.join(f.store("red"), "portrait.md"));
			const s = f.launch("blue", true);
			await menu(s, "Change store");
			await s.pick(title, "Use an existing store");
			await s.pick("Which scope", "personal");
			await s.see("Absolute path of the existing Essence store");
			await s.input(f.store("red"));
			await s.see("Use it and keep learning");
			await s.pick("Essence • Use this existing store", "Cancel");
			await say(f, s, "Check the blue card again.");
			expect(JSON.stringify(by("blue").at(-1))).not.toContain(red);
			await menu(s, "Change store");
			await s.pick(title, "Use an existing store");
			await s.pick("Which scope", "personal");
			await s.see("Absolute path of the existing Essence store");
			await s.input(f.store("red"));
			await s.pick("Essence • Use this existing store", "Use it read-only");
			// Memory reaches chat by default, so the store bound read-only above is shared from the next prompt.
			await say(f, s, "Read the explicitly shared card.");
			expect(JSON.stringify(by("blue").at(-1))).toContain(red);
			expect(by("red")).toHaveLength(1);
			expect(f.byModel("learn")).toEqual([]);
			expect(f.file("sha256", path.join(f.store("red"), "portrait.md"))).toBe(before);
		}, 120_000);
	},
);
