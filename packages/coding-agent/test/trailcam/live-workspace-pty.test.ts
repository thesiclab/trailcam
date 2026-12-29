import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"open chats keep independent requests and drafts while another chat is still working",
	async () => {
		using tmp = TempDir.createSync("trailcam-workspace-");
		const home = tmp.path();
		const dir = join(home, ".trailcam", "agent");
		const model = "workspace-test";
		const models = [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }];
		const release = Promise.withResolvers<void>();
		let changed = Promise.withResolvers<void>();
		let cedarStarted = false;
		let birchContext = "";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 45,
			async fetch(request) {
				if (request.method === "GET") return Response.json({ object: "list", data: models });
				const { messages } = (await request.json()) as {
					messages: { role: string; content: string | { text: string }[] }[];
				};
				const context = JSON.stringify(messages.filter(message => message.role === "user"));
				const birch = context.includes("Check birch 179");
				if (birch) {
					birchContext = context;
				} else if (context.includes("Check cedar 237")) {
					cedarStarted = true;
					changed.resolve();
					changed = Promise.withResolvers<void>();
					await release.promise;
				}
				const answer = birch ? "Birch answered." : "Cedar answered.";
				const chunk = {
					id: "reply",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await Bun.write(
			join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				composer: { shape: "borderless", predictions: false },
				features: { unexpectedStopDetection: "none" },
				modelRoles: { default: `loopback/${model}` },
				startup: { checkUpdate: false, setupWizard: false },
				tui: { mouse: true, exitTranscript: false },
				retry: { enabled: false },
			}),
		);
		const rows = 36;
		using vt = KittyTerminal.createSync({ columns: 140, rows, wasm });
		let transition: { bytes: string; lostFrame: boolean } | undefined;
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows,
			data(_term, bytes) {
				vt.write(bytes);
				if (transition) {
					transition.bytes += Buffer.from(bytes).toString("latin1");
					transition.lostFrame ||= vt.isMainScreen || !screen().some(line => line.trim());
				}
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		vt.onOutput = reply => terminal.write(reply);
		const proc = Bun.spawn([launcher, "--offline", "--no-lsp", "--no-title"], {
			cwd: home,
			terminal,
			timeout: 40_000,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				TERM: "xterm-256color",
				PI_TUI_NATIVE: "0",
				OMP_TUI_NATIVE: "0",
				TRAILCAM_NO_ESSENCE: "1",
				BUN_CONFIG_NO_INSTALL: "1",
				AWS_EC2_METADATA_DISABLED: "true",
				HTTP_PROXY: "http://127.0.0.1:9",
				HTTPS_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			},
		});
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd());
		const has = (text: string) => screen().some(line => line.includes(text));
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			const deadline = AbortSignal.timeout(12_000);
			const expired = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve()));
			while (!ok()) {
				if (deadline.aborted || proc.exitCode !== null || proc.signalCode)
					throw new Error(`Missing ${what} (exit ${proc.exitCode}):\n${screen().join("\n")}`);
				await Promise.race([changed.promise, proc.exited, expired]);
			}
		}
		async function switchChat(key: string, ready: () => boolean, what: string) {
			transition = { bytes: "", lostFrame: false };
			terminal.write(key);
			await until(ready, what);
			// A leave and re-entry can land in the same PTY read and disappear from the final snapshot.
			expect(transition.bytes).not.toMatch(/\x1b\[\?1049[hl]|\x1b\[[23]J/);
			expect(transition.lostFrame).toBe(false);
			expect(vt.mode(2004)).toBe(1);
			transition = undefined;
		}
		try {
			await until(() => has("Start a new job"), "the composer");
			terminal.write("Check cedar 237\r");
			await until(() => cedarStarted, "the first request");
			terminal.write("cedar draft");
			await until(() => has("cedar draft"), "the first draft");
			await switchChat("\x1b[15;2~", () => has("switch chats") && !has("cedar draft"), "a fresh composer");
			terminal.write("Check birch 179\r");
			await until(() => has("Birch answered."), "the second answer before releasing the first");
			expect(birchContext).toContain("Check birch 179");
			expect(birchContext).not.toContain("Check cedar 237");
			expect(birchContext).not.toContain("cedar draft");
			terminal.write("birch draft");
			await until(() => has("birch draft"), "the second draft");
			release.resolve();
			await switchChat(
				"\x1b[18;2~",
				() => has("Cedar answered.") && has("cedar draft"),
				"the first answer and draft",
			);
			expect(has("birch draft")).toBe(false);
			await switchChat(
				"\x1b[19;2~",
				() => has("Birch answered.") && has("birch draft"),
				"the second answer and draft",
			);
			expect(has("cedar draft")).toBe(false);

			// Quit only the sibling. Reopening it from History restores the transcript, not its draft.
			terminal.write("\x03");
			await until(() => !has("birch draft"), "an empty composer");
			terminal.write("/quit\r");
			await until(() => has("cedar draft"), "the original chat after its sibling closes");
			terminal.write("\x03");
			await until(() => !has("cedar draft"), "an empty composer for Home navigation");
			terminal.write("\x1bOS"); // F4
			await until(() => has("History") && has("Birch answered."), "the saved sibling in History");
			terminal.write("\x1b[B\r");
			await until(
				() => has("Check birch 179") && has("Birch answered.") && has("switch chats"),
				"the reopened transcript",
			);
			expect(has("birch draft")).toBe(false);
			terminal.write("/quit\r");
			await until(() => has("Cedar answered.") && !has("Birch answered."), "the original chat after History closes");
			terminal.write("/quit\r");
			expect(await proc.exited).toBe(0);
			expect(vt.isMainScreen).toBe(true);
			expect(vt.dump({ history: true })).not.toContain("Cedar answered.");
			expect(vt.mode(2004)).toBe(0);
			expect(vt.keyEncodingFlags).toBe(0);
		} finally {
			release.resolve();
			proc.kill();
			await proc.exited;
		}
	},
	50_000,
);
