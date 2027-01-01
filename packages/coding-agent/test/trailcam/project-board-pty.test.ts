import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { ProjectStore } from "../../src/trailcam/project-manager/store";

const launcher = resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform === "win32")(
	"Kiosk shows the Project Manager queue and takes a confirmed answer at wide and narrow sizes",
	async () => {
		using tmp = TempDir.createSync("kiosk-projects-");
		const home = tmp.path();
		const dir = join(home, ".trailcam/agent");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const model = "offline-test";
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (req.method === "GET") return Response.json({ data: [{ id: model }] });
				const chunk = {
					id: "fixture",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content: "Noted." }, finish_reason: "stop" }],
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
					fixture: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			join(dir, "config.yml"),
			JSON.stringify({
				projectManager: { enabled: true },
				modelRoles: { default: `fixture/${model}` },
				tui: { mouse: true },
				startup: { checkUpdate: false, setupWizard: false },
			}),
		);
		const store = new ProjectStore(dir);
		const queue = store.openSession();
		for (const [id, title] of [
			["sign", "Paint the orchard sign"],
			["path", "Rake the gravel path"],
		] as const)
			await queue.apply({
				type: "create",
				request: {
					id,
					title,
					outcome: title,
					exclusions: [],
					decisionMaker: "operator",
					dependencies: [],
					owner: "PM",
					trigger: { event: "Await a decision" },
					allowedKinds: ["report"],
					criteria: [
						{
							id: "done",
							description: "Photo of the result",
							proof: { description: "Photo", source: "manual", target: { resource: id } },
						},
					],
				},
			});
		await queue.apply({
			type: "ask",
			requestId: "sign",
			question: { id: "color", prompt: "Which color for the sign?", owner: "PM" },
		});
		queue.close();

		using vt = KittyTerminal.createSync({ columns: 120, rows: 34, wasm });
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 120,
			rows: 34,
			data(_, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		vt.onOutput = bytes => terminal.write(bytes);
		const proc = Bun.spawn([launcher, "--offline", "--no-lsp", "--no-title"], {
			cwd: home,
			terminal,
			timeout: 25000,
			env: {
				NO_PROXY: "127.0.0.1,localhost",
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
			},
		});
		const capture = async (name: string) => {
			if (process.env.TRAILCAM_TEST_SCREEN_DIR)
				await Bun.write(join(process.env.TRAILCAM_TEST_SCREEN_DIR, name), vt.text());
		};
		const see = async (pattern: RegExp) => {
			const expired = AbortSignal.timeout(7000);
			const timer = new Promise<void>(ok => expired.addEventListener("abort", () => ok()));
			while (!pattern.test(vt.text())) {
				if (expired.aborted || proc.exitCode !== null || proc.signalCode)
					throw Error(`Missing ${pattern}:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited, timer]);
			}
		};
		try {
			await see(/Open Chats/);
			terminal.write("\x1b[1;2S"); // Shift+F4: Kiosk.
			await see(/P · Project Manager \(2 open, 1 needs you\)/);
			await capture("projects-link.txt");
			terminal.write("p");
			await see(/1\. Paint the orchard sign · needs you[\s\S]*→ Answer: Which color for the sign\?[\s\S]*2\. Rake/);
			await capture("projects-wide.txt");
			vt.resize(48, 24);
			terminal.resize(48, 24);
			process.kill(proc.pid, "SIGWINCH");
			// The status strip drops its counts only once the narrow frame is drawn.
			await see(/Project Manager +Enter run · Esc back[\s\S]*Which color for the/);
			await capture("projects-narrow.txt");
			terminal.write("\r");
			await see(/⏎ submit/);
			await capture("projects-answer.txt");
			terminal.write("Green");
			await see(/Green/);
			terminal.write("\r");
			await see(/Confirm operator input/);
			await capture("projects-confirm.txt");
			terminal.write("\r");
			await see(/Answer recorded/);
			await capture("projects-answered.txt");
			expect((await store.snapshot()).requests[0]!.questions[0]!.answer).toBe("Green");
			terminal.write("\x1b");
			await see(/In flight/);
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	30000,
);
