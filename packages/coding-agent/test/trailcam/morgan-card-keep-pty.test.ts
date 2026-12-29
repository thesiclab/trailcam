import { expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { MORGAN_LINE_PREFIX } from "../../src/modes/interactive/morgan-line";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
// The card timers run in the spawned Trailcam process, so this test waits on the real clock past them.
const TIMEOUT_SECONDS = 3;

function reply(delta: object, finish: string) {
	const chunk = {
		id: "fixture",
		object: "chat.completion.chunk",
		model: "morgan-keep",
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

test.skipIf(process.platform !== "linux")(
	"a clicked Morgan card stays past its timeout and through updates until dismissed, without taking the composer",
	async () => {
		using tmp = TempDir.createSync("morgan-card-keep-pty-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const kept = "Kept Morgan note";
		const other = "Unclicked Morgan note";
		const sent = "Hold the merge";
		const release = join(home, "release-send");
		const say = join(home, "bin", "morgan-say");
		const timestamp = new Date().toISOString();
		const notices = [kept, other].map((text, index) => join(home, "morgan-line", "notices", `${index + 1}abc.json`));
		const session = join(home, "fixture.jsonl");
		const models = [{ id: "morgan-keep", name: "morgan-keep", contextWindow: 65_536, maxTokens: 2048 }];
		using model = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await req.json()) as { messages: { role: string }[] };
				if (messages.some(message => message.role === "tool")) return reply({ content: "Send finished." }, "stop");
				const command = `printf '%s\\n' '${sent}' | ${say}`;
				return reply(
					{
						tool_calls: [
							{
								index: 0,
								id: "call_say",
								type: "function",
								function: { name: "bash", arguments: JSON.stringify({ command }) },
							},
						],
					},
					"tool_calls",
				);
			},
		});
		await Promise.all([
			...[kept, other].map((text, index) =>
				Bun.write(notices[index]!, JSON.stringify({ text, sender: "Morgan", timestamp, state: "delivered" })),
			),
			// Blocks until the test releases it, so the send card is clicked before its result updates it.
			Bun.write(
				say,
				`#!/bin/sh\ncat >/dev/null\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\necho 0123456789abcdef0123456789abcdef queued\n`,
			),
			Bun.write(
				session,
				[
					{ type: "session", version: 3, id: "morgan-keep", cwd: home, timestamp },
					...notices.map((notice, index) => ({
						type: "custom_message",
						id: `notice-${index}`,
						parentId: index ? `notice-${index - 1}` : null,
						// Cards are keyed by message time: each notice needs its own.
						timestamp: new Date(Date.parse(timestamp) + index).toISOString(),
						customType: "morgan-line",
						display: true,
						content: `${MORGAN_LINE_PREFIX}\n${notice}`,
					})),
				]
					.map(entry => JSON.stringify(entry))
					.join("\n") + "\n",
			),
			Bun.write(
				join(dir, "models.yml"),
				JSON.stringify({
					providers: {
						loopback: { baseUrl: `${model.url.origin}/v1`, api: "openai-completions", auth: "none", models },
					},
				}),
			),
			Bun.write(
				join(dir, "config.yml"),
				JSON.stringify({
					modelRoles: { default: "loopback/morgan-keep" },
					composer: { predictions: false },
					display: { morganCardTimeoutSeconds: TIMEOUT_SECONDS },
					startup: { checkUpdate: false, setupWizard: false },
					tui: { mouse: true },
					retry: { enabled: false },
				}),
			),
		]);
		await chmod(say, 0o755);
		const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
		using vt = KittyTerminal.createSync({ columns: 140, rows: 36, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 36,
			data(_terminal, data) {
				vt.write(data);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--resume", session, "--offline", "--no-title", "--no-lsp"], {
			cwd: home,
			terminal,
			timeout: 25_000,
			env: {
				HOME: home,
				PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
				TERM: "xterm-256color",
				TRAILCAM_NO_ESSENCE: "1",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row));
		const contains = (text: string) => screen().some(line => line.includes(text));
		const rowOf = (text: string) => screen().findIndex(line => line.includes(text));
		async function until(ok: () => boolean, ms = 4000) {
			const timeout = Promise.withResolvers<"timeout">();
			const timer = setTimeout(() => timeout.resolve("timeout"), ms);
			try {
				while (!ok()) {
					const result = await Promise.race([changed.promise, proc.exited, timeout.promise]);
					if (typeof result === "number" || result === "timeout") {
						throw new Error(`Morgan PTY state not reached (exit ${proc.exitCode}):\n${screen().join("\n")}`);
					}
				}
			} finally {
				clearTimeout(timer);
			}
		}
		function click(text: string, row = rowOf(text)) {
			const line = screen()[row]!;
			const col = visibleWidth(line.slice(0, line.indexOf(text))) + 2;
			terminal.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
		}
		/** The card whose body shows `text`: its head row (with `kept` when kept) and its dismiss row. */
		function card(text: string) {
			const lines = screen();
			const body = lines.findIndex(line => line.includes(text));
			// A chat frame can start beside the card body. Search only inside the Morgan panel.
			const panel = lines.find(line => line.includes("╭─ Morgan line"))?.indexOf("╭─ Morgan line") ?? -1;
			if (panel < 0 || body < 0) return { kept: false, dismissRow: -1 };
			let head = body;
			while (head > 0 && !lines[head]!.slice(panel + 1).includes("╭")) head--;
			let foot = body;
			while (foot < lines.length - 1 && !lines[foot]!.includes("[ dismiss ]")) foot++;
			return { kept: lines[head]!.slice(panel + 1).includes("kept"), dismissRow: foot };
		}
		try {
			await until(() => contains(kept) && contains(other));
			expect(card(kept).kept).toBe(false);
			terminal.write("composer before");
			await until(() => contains("composer before"));

			// A body click keeps only that card and leaves the composer focused.
			click(kept);
			await until(() => card(kept).kept);
			expect(card(other).kept).toBe(false);
			terminal.write(" and after");
			await until(() => contains("composer before and after"));

			// The unclicked card still closes on its own timer; the kept one stays well past it.
			await until(() => !contains(other), TIMEOUT_SECONDS * 1000 + 2000);
			await Bun.sleep(TIMEOUT_SECONDS * 1000 + 500);
			expect(contains(kept)).toBe(true);
			expect(card(kept).kept).toBe(true);

			// An update to a kept card (sending → sent) does not restart its timer.
			for (let i = 0; i < "composer before and after".length; i++) terminal.write("\x7f");
			await until(() => !contains("composer before"));
			terminal.write("Send it\r");
			await until(() => contains(sent) && contains("sending"));
			click(sent);
			await until(() => card(sent).kept);
			await Bun.write(release, "");
			await until(() => contains("Send finished.") && !contains("sending"));
			await Bun.sleep(TIMEOUT_SECONDS * 1000 + 500);
			expect(contains(sent)).toBe(true);
			expect(card(sent).kept).toBe(true);

			// Dismiss on a kept card only dismisses that card.
			click("[ dismiss ]", card(kept).dismissRow);
			await until(() => !contains(kept));
			expect(contains(sent)).toBe(true);
			terminal.write("still typing");
			await until(() => contains("still typing"));
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	30_000,
);
