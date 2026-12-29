/** The Morgan line draws in its right-edge popup, not the chat, and the model reads the same messages. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { currentTheme, setCurrentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { TempDir } from "@thesiclab/trailcam-utils";
import { Settings } from "../../../src/config/settings";
import { MORGAN_LINE_PREFIX } from "../../../src/modes/interactive/morgan-line";
import { convertToLlm } from "../../../src/session/messages";
import { initTheme } from "../../../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";

const restoreTheme = currentTheme();
beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(restoreTheme));

function notice(text: string, timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: "morgan-line",
		content: `${MORGAN_LINE_PREFIX}\n${text}`,
		display: true,
		details: undefined,
		timestamp,
	};
}

describe("the Morgan line popup", () => {
	let tempDir: TempDir;
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-morgan-line-");
	});
	afterEach(() => {
		vi.useRealTimers();
		tempDir.removeSync();
	});

	it("gives each card five seconds, without changing its note or reviving an expired card", async () => {
		vi.useFakeTimers();
		const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
		const term = attachTerminal(ctx);
		const first = notice("First timeout note", 1);
		const second = notice("Second timeout note", 2);
		const before = convertToLlm([first, second]);
		ctx.presentMessage(first);
		await Promise.resolve();
		vi.advanceTimersByTime(2000);
		ctx.presentMessage(second);
		await Promise.resolve();

		vi.advanceTimersByTime(2999);
		term.render();
		expect(term.screen().join("\n")).toContain("First timeout note");
		expect(term.screen().join("\n")).toContain("Second timeout note");
		vi.advanceTimersByTime(1);
		ctx.presentMessage(first); // A replay must not create another popup.
		await Promise.resolve();
		term.render();
		expect(term.screen().join("\n")).not.toContain("First timeout note");
		expect(term.screen().join("\n")).toContain("Second timeout note");

		vi.advanceTimersByTime(2000);
		term.render();
		expect(term.screen().join("\n")).not.toContain("Second timeout note");
		expect(convertToLlm([first, second])).toEqual(before);
	});

	it.each([
		{ seconds: 1.25, wait: 1250, remains: false },
		{ seconds: 0, wait: 60_000, remains: true },
	])("uses a timeout setting of $seconds seconds", async ({ seconds, wait, remains }) => {
		vi.useFakeTimers();
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({ display: { morganCardTimeoutSeconds: seconds } }),
		});
		const term = attachTerminal(ctx);
		ctx.presentMessage(notice("Configured timeout note", 1));
		await Promise.resolve();

		vi.advanceTimersByTime(wait - 1);
		term.render();
		expect(term.screen().join("\n")).toContain("Configured timeout note");
		vi.advanceTimersByTime(1);
		term.render();
		expect(term.screen().join("\n").includes("Configured timeout note")).toBe(remains);
	});

	it("dismisses a card by click before its timer fires without shortening another card's lifetime", async () => {
		vi.useFakeTimers();
		const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
		const term = attachTerminal(ctx);
		const first = notice("Manually dismissed note", 1);
		const second = notice("Later timeout note", 2);
		const before = convertToLlm([first, second]);
		ctx.presentMessage(first);
		await Promise.resolve();
		vi.advanceTimersByTime(1000);
		ctx.presentMessage(second);
		await Promise.resolve();
		term.render();

		const dismiss = "[ dismiss ]";
		const screen = term.screen();
		const row = screen.findIndex(line => line.includes(dismiss));
		expect(row).toBeGreaterThanOrEqual(0);
		const line = screen[row]!;
		const col = visibleWidth(line.slice(0, line.indexOf(dismiss)));
		term.mouse({ row, col, button: "left", action: "press", mods: [] });
		term.mouse({ row, col, button: "left", action: "release", mods: [] });
		term.render();
		expect(term.screen().join("\n")).not.toContain("Manually dismissed note");

		vi.advanceTimersByTime(4000);
		term.render();
		expect(term.screen().join("\n")).toContain("Later timeout note");
		vi.advanceTimersByTime(1000);
		term.render();
		expect(term.screen().join("\n")).not.toContain("Later timeout note");
		expect(convertToLlm([first, second])).toEqual(before);
	});

	it("shows a notice, a send and its receipt as cards and leaves the chat and the model input as they were", async () => {
		const notices = path.join(tempDir.path(), "morgan-line", "notices");
		fs.mkdirSync(notices, { recursive: true });
		const noticePath = path.join(notices, "38b70df2bf6d43cb96fea51d774bb469.json");
		fs.writeFileSync(
			noticePath,
			JSON.stringify({
				sender: "sic-hq",
				state: "delivered",
				reply_to: null,
				text: "Baselines were agreed for Q1, not measured.",
				timestamp: "2026-12-20T06:24:23Z",
			}),
		);
		const incoming: AgentMessage = {
			role: "custom",
			customType: "morgan-line",
			content: `${MORGAN_LINE_PREFIX}\n${noticePath}`,
			display: true,
			details: undefined,
			timestamp: 1,
		};
		const receipt: AgentMessage = {
			role: "custom",
			customType: "async-result",
			content:
				"<system-notice>\nBackground job printf-1 (printf '%s\\n' 'Mabus: hold the merge' | /usr/local/bin/morgan-say 2>&1 | tail -1) has completed.\n89ddd050b10941e7b0da5e09733fb528 queued\n</system-notice>",
			display: true,
			details: { jobs: [{ jobId: "printf-1", type: "bash", status: "completed" }] },
			timestamp: 3,
		};
		const messages = [incoming, receipt];
		const before = structuredClone(messages);
		const modelInput = convertToLlm(structuredClone(messages));

		const ctx = createInteractiveModeContext();
		const term = attachTerminal(ctx, { columns: 120, rows: 40 });
		ctx.presentMessage(incoming);
		const send = ctx.presentToolCall({
			name: "bash",
			id: "call-1",
			cwd: tempDir.path(),
			tool: undefined,
			timestamp: 2,
			args: { command: "printf '%s\\n' 'Mabus: please hold the merge.' | /usr/local/bin/morgan-say 2>&1 | tail -1" },
		});
		send.setArgsComplete("call-1");
		send.updateResult(
			{ content: [{ type: "text", text: "938e654686ec483e9d3e1070712a3e50 queued\n" }] },
			false,
			"call-1",
		);
		ctx.presentMessage(receipt);
		// Cards land in a microtask after the transcript draws.
		await Promise.resolve();
		term.render();

		const chat = renderTranscript(ctx).join("\n");
		expect(chat).not.toContain("Baselines");
		expect(chat).not.toContain("hold the merge");
		expect(chat).not.toContain("queued");
		// Card text wraps inside the popup: compare it with the screen's line breaks and box edges removed.
		const screen = term
			.screen()
			.map(row => row.replace(/[│╭╮╰╯─]/g, " "))
			.join(" ")
			.replace(/\s+/g, " ");
		expect(screen).toContain("Morgan line");
		expect(screen).toContain("sic-hq");
		expect(screen).toContain("Baselines were agreed for Q1, not measured.");
		expect(screen).toContain("Mabus: please hold the merge.");
		expect(screen).toContain("delivered");
		expect(screen).toContain("queued 938e6546");
		expect(screen).toContain("Background send finished: queued as 89ddd050.");
		expect(screen.match(/\[ dismiss \]/g)?.length).toBe(3);

		expect(messages).toEqual(before);
		expect(convertToLlm(messages)).toEqual(modelInput);
	});
});
