import { expect, test } from "bun:test";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { APPROVE_ARM_MS } from "../../src/modes/view-model/overlays/approval-dialog";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const fixture = join(import.meta.dir, "../fixtures/split-footer-session.ts");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform !== "linux")(
	"the split work shelf yields rows to both panes without moving the composer on a real PTY",
	async () => {
		using tmp = TempDir.createSync("split-footer-pty-");
		let state = { mode: "locked" } as { mode: string; seconds_left?: number };
		const socket = createServer(client => client.end(JSON.stringify({ ...state, valid_for_ms: 3000 })));
		const listening = once(socket, "listening");
		socket.listen(tmp.join("badge.sock"));
		await listening;
		await chmod(tmp.join("badge.sock"), 0o660);
		const vt = KittyTerminal.createSync({ columns: 160, rows: 40, wasm, onEvent: () => {} });
		let changed = Promise.withResolvers<void>();
		const notify = () => {
			changed.resolve();
			changed = Promise.withResolvers<void>();
		};
		await using terminal = new Bun.Terminal({
			cols: 160,
			rows: 40,
			data: (_pty, data) => {
				vt.write(data);
				notify();
			},
		});
		const answers: unknown[] = [];
		const proc = Bun.spawn([process.execPath, "--no-env-file", fixture], {
			terminal,
			cwd: tmp.path(),
			ipc: answer => {
				answers.push(answer);
				notify();
			},
			env: {
				HOME: tmp.path(),
				PATH: Bun.env.PATH,
				TERM: "xterm-256color",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
		const rowOf = (s: string) => screen().findIndex(line => line.includes(s));
		const capture = (stage: string) => {
			if (process.env.TRAILCAM_SHELF_PREVIEW)
				console.log(`\n${stage} (${vt.columns}×${vt.rows})\n${screen().join("\n")}`);
		};
		async function until(ok: () => boolean) {
			const timeout = Promise.withResolvers<void>();
			const timer = setTimeout(timeout.resolve, 6000);
			const until = Date.now() + 6000;
			try {
				while (!ok()) {
					if (proc.exitCode !== null || Date.now() >= until)
						throw new Error(`PTY state not reached (exit ${proc.exitCode}):\n${screen().join("\n")}`);
					await Promise.race([changed.promise, proc.exited, timeout.promise]);
				}
			} finally {
				clearTimeout(timer);
			}
		}
		try {
			await until(() => answers.includes("ready") && rowOf("Credentials locked") >= 0);
			expect(rowOf(" review")).toBe(-1);
			terminal.write("\x1bOQ"); // F2: from Home to Chat.
			await until(() => rowOf("Tool calls, live") >= 0);
			proc.send("roster");
			await until(() => rowOf("Agent · Pine") >= 0);
			expect(rowOf("to see 1 running agent")).toBe(-1); // Empty composer, not masked by a draft.
			proc.send("roster-done");
			await until(() => rowOf("1 completed") >= 0 && rowOf("Agent · Pine") < 0);
			proc.send("forget");
			proc.send("calls");
			await until(() => rowOf("Result 34") >= 0 && rowOf("1 completed") < 0);
			terminal.write("saved draft");
			await until(() => rowOf("saved draft") >= 0);
			const chatArrow = () => screen().findIndex(line => line.includes("[Reference]↓"));
			const paneTop = () => rowOf("Tool calls, ");
			const detailArrow = () => rowOf("Tool calls, scrolled up") >= 0;
			const click = (col: number, row: number) =>
				terminal.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);
			const scrollChatUp = () => terminal.write("\x1b[<64;10;20M".repeat(40));
			const scrollDetailsUp = () => terminal.write("\x1b[<64;120;20M".repeat(500));
			expect(chatArrow()).toBe(-1);
			expect(screen().some(line => line.includes("[Reference]│"))).toBe(true);
			expect(detailArrow()).toBe(false);
			scrollChatUp();
			await until(() => rowOf("Chat 0") >= 0 && chatArrow() >= 0);
			expect(detailArrow()).toBe(false);
			scrollDetailsUp();
			await until(() => rowOf("Result 0") >= 0 && detailArrow());
			click(screen()[chatArrow()]!.indexOf("↓"), chatArrow());
			await until(() => rowOf("Chat 34") >= 0 && chatArrow() === -1);
			expect(detailArrow()).toBe(true);
			expect(rowOf("Result 0")).toBeGreaterThanOrEqual(0);
			scrollChatUp();
			await until(() => rowOf("Chat 0") >= 0 && chatArrow() >= 0);
			click(screen()[paneTop()]!.indexOf("F9 live"), paneTop());
			await until(() => rowOf("Result 34") >= 0 && !detailArrow());
			expect(chatArrow()).toBeGreaterThanOrEqual(0);
			expect(rowOf("Chat 0")).toBeGreaterThanOrEqual(0);
			terminal.write("\x1b[1;5F"); // Ctrl+End jumps chat to the latest row.
			await until(() => rowOf("Chat 34") >= 0 && chatArrow() === -1);
			scrollDetailsUp();
			await until(() => rowOf("Result 0") >= 0 && detailArrow());
			terminal.write("\x1b[20~"); // F9 resumes live tool details.
			await until(() => rowOf("Result 34") >= 0 && !detailArrow());
			scrollChatUp();
			await until(() => rowOf("Chat 0") >= 0);
			// Exclude the scrollbar thumb: recording a failed reply changes the document's length.
			/** The first dock row: the shelf's, else the composer's. */
			const dockTop = () => {
				const shelf = screen().findIndex(line => /^\s+Work ·/.test(line));
				return shelf < 0 ? rowOf("saved draft") - 1 : shelf;
			};
			const left = () =>
				screen()
					.slice(paneTop(), dockTop()) // Under the scene, whose stamp says what runs.
					.map(line => line.slice(0, 70));
			const anchored = left();
			scrollDetailsUp();
			await until(() => rowOf("Result 0") >= 0);
			expect(left()).toEqual(anchored);
			const layout = () => [dockTop(), rowOf("saved draft"), rowOf("Result 0"), rowOf("F6 tool calls")];
			const before = layout();
			const footer = rowOf("Credentials locked");
			expect(footer).toBe(vt.rows - 2); // Under the line and the two rows of keys.
			expect(Bun.stringWidth(vt.line(footer).trimEnd())).toBe(158);
			expect(rowOf("Hook status")).toBe(footer + 1);
			expect(rowOf(" review")).toBe(-1); // No shelf or summary on a fresh session.
			capture("Idle");
			proc.send("busy");
			proc.send("tasks");
			await until(() => rowOf("Working") === footer && rowOf("Todo · Checklist entry 0") >= 0);
			const open = layout();
			expect(open[0]).toBeLessThan(before[0]!);
			expect(open.slice(1)).toEqual(before.slice(1));
			expect(left()).toEqual(anchored.slice(0, left().length));
			expect(vt.line(footer)).not.toContain("TODO");
			terminal.write("\x1bOS");
			await until(() => rowOf("Open Chats") >= 0 || rowOf("Nothing needs you.") >= 0);
			expect(rowOf("Work ·")).toBe(-1);
			expect(rowOf("Todo · Checklist entry 0")).toBe(-1);
			expect(rowOf("saved draft")).toBe(-1);
			capture("Home with work in Chat");
			terminal.write("\x1bOS");
			await until(() => rowOf("Todo · Checklist entry 0") >= 0 && rowOf("saved draft") >= 0);
			expect(vt.line(rowOf("Todo · Checklist entry 0"))).toContain("…  │"); // The shelf stands under the chat.
			capture("Tasks");
			terminal.write("\x1b[1;5F"); // Start at the tail, then read a few rows above it.
			await until(() => rowOf("Chat 34") >= 0 && chatArrow() === -1);
			terminal.write("\x1b[<64;10;20M".repeat(5));
			await until(() => chatArrow() >= 0 && rowOf("Chat 34") < 0);
			const reading = left();
			const expectTabOnlyFooter = () => {
				expect(screen().at(-1)?.trim()).toBe("Ctrl+←/→ switch tabs");
				expect(rowOf("Work ·")).toBe(-1);
				expect(rowOf("Credentials locked")).toBe(-1);
				expect(rowOf("Hook status")).toBe(-1);
			};
			terminal.write("\x1bOQ"); // Chat → Kiosk, with work still active.
			await until(() => rowOf("Waiting on you") >= 0);
			expectTabOnlyFooter();
			click(screen().at(-1)!.indexOf("Ctrl+←/→"), vt.rows - 1);
			await until(() => rowOf("/window") >= 0); // The approval window still belongs in the Item 17 page body.
			expectTabOnlyFooter();
			terminal.write("\x1b[1;2Q"); // The unadvertised Shift+F2 still takes the previous tab.
			await until(() => rowOf("Waiting on you") >= 0);
			terminal.write("\x1b[1;2Q");
			await until(() => paneTop() >= 0 && rowOf("Todo · Checklist entry 0") >= 0 && rowOf("saved draft") >= 0);
			expect(left()).toEqual(reading);
			scrollChatUp();
			await until(() => rowOf("Chat 0") >= 0);
			expect(layout()).toEqual(open);
			expect(rowOf("Credentials locked")).toBe(footer);
			state = { mode: "active", seconds_left: 65 };
			await until(() => rowOf("Sas Mode") === footer);
			expect(vt.line(footer).trimEnd()).toMatch(/Sas Mode .* left$/);
			expect(Bun.stringWidth(vt.line(footer).trimEnd())).toBe(158);
			expect(layout()).toEqual(open);
			proc.send("error");
			await until(() => rowOf("Error: Sample provider unavailable") === footer);
			expect(layout()).toEqual(open);
			proc.send("busy");
			await until(() => rowOf("Working") === footer);
			proc.send("cancel");
			proc.send("clear");
			await until(() => answers.includes("cancel") && rowOf("Working") === -1 && rowOf("Checklist entry") === -1);
			expect(layout()).toEqual(before);
			expect(left()).toEqual(anchored);
			// Approval may take its own space. While it owns the keys, changing activity must not move it.
			proc.send("ask");
			await until(() => rowOf("Review fixture action") >= 0 && rowOf("Deny") >= 0);
			expect(rowOf("Approve")).toBeGreaterThan(-1);
			expect(rowOf("queued fixture steer")).toBeGreaterThan(-1);
			const dialog = [rowOf("Review fixture action"), rowOf("Deny"), rowOf("saved draft")];
			proc.send("tasks");
			proc.send("busy");
			await until(() => rowOf("Todo · Checklist entry 0") >= 0 && rowOf("Working") >= 0);
			expect([rowOf("Review fixture action"), rowOf("Deny"), rowOf("saved draft")]).toEqual(dialog);
			await Bun.sleep(APPROVE_ARM_MS + 100); // Over a draft, a prompt takes no key until the user has paused.
			terminal.write("\x1b");
			await until(() => answers.includes("deny") && rowOf("Review fixture action") === -1);
			expect(layout().slice(0, 2)).toEqual(open.slice(0, 2));
			proc.send("pair");
			await until(() => rowOf("Doing · First item") >= 0 && rowOf("Todo · Last item") >= 0);
			proc.send("partial");
			await until(() => rowOf("Doing · Last item") >= 0);
			expect(rowOf("1 completed")).toBe(-1);
			proc.send("finished");
			await until(() => rowOf("1 completed · 1 cancelled") >= 0);
			capture("Task outcomes");
			expect(rowOf("F6 tool calls")).toBe(before[3]!);
			expect(rowOf("saved draft")).toBe(before[1]!);
			terminal.write("\x1ba"); // Alt+A, on the actual composer binding.
			await until(() => rowOf("Work review") >= 0 && rowOf("cancelled · Tasks: Last item") >= 0);
			terminal.write("\x1ba"); // Same binding returns to the draft; Esc works as well.
			await until(() => rowOf("Work review") === -1 && rowOf("saved draft") === before[1]);
			proc.send("clear");
			proc.send("agents");
			await until(() => rowOf("Agent · Birch") >= 0 && rowOf("Agent · Cedar") >= 0);
			capture("Running agents");
			expect(rowOf("completed")).toBe(-1);
			proc.send("failed");
			await until(() => rowOf("Agent · Birch") < 0 && rowOf("Agent · Cedar") >= 0);
			expect(rowOf("1 failed")).toBe(-1);
			proc.send("aborted");
			await until(() => rowOf("1 failed · 1 cancelled") >= 0);
			expect(rowOf("F6 tool calls")).toBe(before[3]!);
			expect(rowOf("saved draft")).toBe(before[1]!);
			proc.send("tasks");
			proc.send("agents");
			await until(() => rowOf("Todo · Checklist entry 0") >= 0 && rowOf("Agent · Cedar") >= 0);
			capture("Tasks and agents");
			// A resize changes the geometry once; subsequent transitions must not change it again.
			vt.resize(52, 18);
			terminal.resize(52, 18);
			process.kill(proc.pid, "SIGWINCH"); // A Bun PTY child need not own the foreground process group.
			await until(() => rowOf("saved draft") >= 0 && rowOf("Sas Mode") === 16);
			const narrowDraft = rowOf("saved draft");
			expect(rowOf("Working")).toBe(16);
			state = { mode: "locked" };
			proc.send("idle");
			await until(() => rowOf("Working") < 0 && rowOf("Credentials locked") === 16);
			expect(rowOf("saved draft")).toBe(narrowDraft);
			expect(Bun.stringWidth(vt.line(16).trimEnd())).toBe(50);
			state = { mode: "unverified" };
			await until(() => rowOf("Status unavailable") === 16);
			expect(rowOf("Credentials locked")).toBe(-1);
			expect(rowOf("Sas Mode")).toBe(-1);
			expect(rowOf("saved draft")).toBe(narrowDraft);
			// F9 opened the narrow details view. F6 swaps the top view without moving the shelf.
			expect(detailArrow()).toBe(true);
			click(screen()[paneTop()]!.indexOf("F9 live"), paneTop());
			await until(() => rowOf("Result 34") >= 0 && rowOf("Tool calls, live") >= 0);
			expect(rowOf("Agent · Cedar")).toBeGreaterThanOrEqual(0);
			expect(rowOf("saved draft")).toBe(narrowDraft);
			terminal.write("\x1b[17~");
			await until(() => rowOf("Tool calls, ") < 0 && rowOf("Chat 0") >= 0);
			proc.send("failed");
			proc.send("aborted");
			await until(() => rowOf("Agent · Cedar") < 0 && rowOf("Todo · Checklist entry 0") >= 0);
			expect(rowOf("1 failed")).toBe(-1); // Tasks alone keep the shelf open.
			proc.send("agents");
			proc.send("finished");
			await until(() => rowOf("Agent · Cedar") >= 0 && rowOf("Todo ·") < 0);
			expect(rowOf("1 completed")).toBe(-1); // Agents alone keep it open too.
			proc.send("failed");
			proc.send("aborted");
			await until(() => rowOf("1 completed · 1 failed · 2 cancelled") >= 0);
			capture("Mixed outcomes after resize");
			expect(rowOf("saved draft")).toBe(narrowDraft);
			terminal.write("\x1ba");
			await until(
				() => rowOf("Work review") >= 0 && rowOf("failed · Birch") >= 0 && rowOf("cancelled · Cedar") >= 0,
			);
			capture("Work review");
			terminal.write("\x1b");
			await until(() => rowOf("Work review") < 0 && rowOf("saved draft") === narrowDraft);
			proc.send("tasks");
			await until(() => rowOf("Checklist entry 0") >= 0 && rowOf("1 completed") < 0);
			proc.send("expand");
			terminal.write("\x1b[1;5F"); // Ctrl+End returns the chat reader to live output.
			await until(() => screen().some(line => line.includes("Checklist entry 11")));
			proc.send("stop");
			expect(await proc.exited).toBe(0);
		} finally {
			proc.kill();
			await proc.exited;
			socket.close();
			vt.dispose();
		}
	},
	30_000,
);
