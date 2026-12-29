/**
 * A copy's OSC 52 must not tear a TUI frame: while a terminal owns stdout it takes the terminal's
 * ordered write path, and it goes straight to stdout only when no terminal owns it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Buffer } from "node:buffer";
import { copyToClipboard } from "@thesiclab/trailcam-coding-agent/utils/clipboard";
import * as natives from "@thesiclab/trailcam-natives/clipboard";
import { TempDir } from "@thesiclab/trailcam-utils/temp";
import { type ActiveTerminalHarness, startActiveTerminal } from "../helpers/active-terminal";
import { usePlatformEnv } from "../helpers/ucodingagen14";

const osc52 = (text: string) => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
const setPlatform = usePlatformEnv();

describe("copyToClipboard OSC 52 routing", () => {
	let harness: ActiveTerminalHarness | undefined;
	beforeEach(() => {
		// Linux keeps macOS runs off the real pbcopy; the native write is stubbed.
		setPlatform("linux");
		vi.spyOn(natives, "copyToClipboard").mockImplementation(() => {});
	});
	afterEach(() => {
		harness?.dispose();
		harness = undefined;
	});

	it("writes OSC 52 through the active terminal, never straight to stdout", async () => {
		harness = await startActiveTerminal();
		await copyToClipboard("probe");
		expect(harness.routed).toEqual([osc52("probe")]);
		expect(harness.direct.join("")).not.toContain("\x1b]52;");
	});

	it("offers a rich copy's HTML through OSC 5522 after the native text-only copy", async () => {
		harness = await startActiveTerminal();
		const routedAtNativeCopy: number[] = [];
		vi.spyOn(natives, "copyToClipboard").mockImplementation(() => {
			routedAtNativeCopy.push(harness!.routed.length);
		});
		const html = `<div>${"x".repeat(5000)}</div>`;

		await copyToClipboard("probe", { html });

		expect(routedAtNativeCopy).toEqual([0]);
		const b64 = (value: string) => Buffer.from(value).toString("base64");
		const data = (mime: string, chunk: string) => `\x1b]5522;type=wdata:mime=${b64(mime)};${b64(chunk)}\x07`;
		expect(harness.routed).toEqual([
			osc52("probe") +
				"\x1b]5522;type=write\x07" +
				data("text/plain", "probe") +
				data("text/html", html.slice(0, 3072)) +
				data("text/html", html.slice(3072)) +
				"\x1b]5522;type=wdata\x07",
		]);
	});

	it("delivers a multi-envelope Screen clipboard write without adding any clipboard bytes to the debug log", async () => {
		await using dir = await TempDir.create("omp-clipboard-log-");
		const log = dir.join("writes.log");
		harness = await startActiveTerminal({ env: { TERM: "screen", STY: "test", PI_TUI_WRITE_LOG: log } });
		try {
			const before = await Bun.file(log).text();
			const text = "private clipboard content ".repeat(80);
			const html = `<b>${text}</b>`;

			await copyToClipboard(text, { terminalOnly: true, passthrough: true, html });

			const envelopes = harness.routed.join("").matchAll(/\x1bP(.*?)\x1b\\/gs);
			const chunks = Array.from(envelopes, match => match[1]);
			expect(chunks.length).toBeGreaterThan(1);
			const delivered = chunks.join("");
			expect(delivered).toStartWith(osc52(text));
			expect(delivered).toContain(`${Buffer.from(html).toString("base64")}\x07`);
			expect(await Bun.file(log).text()).toBe(before);
		} finally {
			await harness.stop();
		}
	});

	it("writes only to the terminal for a remote transcript selection", async () => {
		harness = await startActiveTerminal();
		await copyToClipboard("remote selection", { terminalOnly: true });
		expect(harness.routed).toEqual([osc52("remote selection")]);
		expect(natives.copyToClipboard).not.toHaveBeenCalled();
	});

	it("writes OSC 52 straight to stdout once the terminal has stopped", async () => {
		harness = await startActiveTerminal();
		await harness.stop();
		await copyToClipboard("probe");
		expect(harness.direct).toEqual([osc52("probe")]);
		expect(harness.routed).toEqual([]);
	});

	// The computer tool copies from a Bun Worker with no route to the main thread's terminal.
	it("skips OSC 52 in a worker thread and still makes the native copy", async () => {
		const worker = new Worker(new URL("../fixtures/clipboard-worker-copy.ts", import.meta.url).href, {
			type: "module",
		});
		const report = Promise.withResolvers<{ stdout: string[]; nativeCopies: string[] }>();
		worker.addEventListener("message", event => report.resolve(event.data));
		worker.addEventListener("error", event => report.reject(event.error ?? new Error(event.message)));
		try {
			const { stdout, nativeCopies } = await report.promise;
			expect(stdout.join("")).not.toContain("\x1b]52;");
			expect(nativeCopies).toEqual(["worker probe"]);
		} finally {
			worker.terminate();
		}
	});
});
