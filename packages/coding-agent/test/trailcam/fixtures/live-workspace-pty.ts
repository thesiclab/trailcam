import { join, resolve } from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

type Screen = {
	readonly exited: Promise<number>;
	openChat(): Promise<string>;
	resize(cols: number, rows: number): void;
	key(bytes: string): void;
	text(): string;
	see(check: (text: string) => boolean, label: string): Promise<void>;
};
export async function inWorkspace(
	home: string,
	baseUrl: string,
	args: string[],
	run: (screen: Screen) => Promise<void>,
	cwd = home,
) {
	const agent = join(home, ".trailcam", "agent");
	await Bun.write(
		join(agent, "config.yml"),
		JSON.stringify({
			startup: { checkUpdate: false, setupWizard: false },
			title: { icons: "boring" },
			composer: { shape: "borderless", predictions: false },
			tui: { mouse: true },
			modelRoles: { default: "local/forest" },
		}),
	);
	await Bun.write(
		join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: baseUrl,
					api: "openai-completions",
					auth: "none",
					models: [{ id: "forest", name: "forest", contextWindow: 65536, maxTokens: 1024 }],
				},
			},
		}),
	);
	using vt = KittyTerminal.createSync({ columns: 80, rows: 32, wasm });
	let changed = Promise.withResolvers<void>();
	let capture: { stream: string; first?: string } | undefined;
	await using terminal = new Bun.Terminal({
		cols: 80,
		rows: 32,
		data: (_, bytes) => {
			if (capture && capture.first === undefined) {
				// Ignore the outgoing renderer. After the child probes the terminal, take its very
				// first synchronized paint, even if another frame arrives in the same PTY read.
				const previous = capture.stream.length;
				capture.stream += Buffer.from(bytes).toString("latin1");
				const paint = /\x1b\[\?2026\$p[\s\S]*?\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/.exec(capture.stream);
				if (paint) {
					const cut = paint.index + paint[0].length - previous;
					vt.write(bytes.subarray(0, cut));
					capture.first = screen();
					bytes = bytes.subarray(cut);
				}
			}
			vt.write(bytes);
			changed.resolve();
			changed = Promise.withResolvers<void>();
		},
	});
	const proc = Bun.spawn(
		[
			resolve(import.meta.dir, "../../../../../trailcam"),
			"--offline",
			"--no-title",
			"--no-extensions",
			"--no-lsp",
			"--cwd",
			cwd,
			...args,
		],
		{
			cwd: home,
			terminal,
			timeout: 85000,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				TERM: "xterm-256color",
				PI_TUI_SYNC_OUTPUT: "1",
				OMP_TUI_NATIVE: "0",
				PI_TUI_NATIVE: "0",
				AWS_EC2_METADATA_DISABLED: "true",
				TRAILCAM_NO_ESSENCE: "1",
				HTTPS_PROXY: "http://127.0.0.1:9",
				HTTP_PROXY: "http://127.0.0.1:9",
				NO_PROXY: "127.0.0.1,localhost",
			},
		},
	);
	const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row)).join("\n");
	const see = async (check: (text: string) => boolean, label: string) => {
		const deadline = AbortSignal.timeout(15000);
		const timeout = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
		while (!check(screen())) {
			if (deadline.aborted || proc.exitCode !== null || proc.signalCode)
				throw new Error(`Missing ${label}:\n${screen()}`);
			await Promise.race([changed.promise, proc.exited, timeout]);
		}
	};
	try {
		await run({
			exited: proc.exited,
			async openChat() {
				capture = { stream: "" };
				terminal.write("\x1b[15;2~"); // Shift+F5
				await see(() => capture?.first !== undefined, "the first published child frame");
				const first = capture.first!;
				capture = undefined;
				return first;
			},
			key: bytes => terminal.write(bytes),
			text: screen,
			see,
			resize(cols, rows) {
				vt.resize(cols, rows);
				terminal.resize(cols, rows);
				process.kill(proc.pid, "SIGWINCH"); // Bun PTY children need not own the foreground group.
			},
		});
	} finally {
		proc.kill();
		await proc.exited;
	}
}
