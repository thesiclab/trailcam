import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { approvalService } from "./item17-service";

const root = path.resolve(import.meta.dir, "../../../..");
const launcher = path.join(root, "trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform !== "linux")(
	"the trusted TUI tells the conversation when Sas Mode turns on and off",
	async () => {
		using temp = TempDir.createSync("item17-sas-");
		const home = temp.path();
		const app = path.join(home, "operator");
		const project = path.join(home, "project");
		const agentDir = path.join(home, ".trailcam", "agent");
		await fs.mkdir(project);
		await fs.mkdir(path.dirname(agentDir), { mode: 0o700 });
		await fs.cp(path.join(root, "extensions/item17"), app, { recursive: true });
		await using service = await approvalService(() => ({
			v: 1,
			ok: true,
			at: Math.floor(Date.now() / 1000),
			window_until: null,
			reviews: [],
		}));
		// Stand-in for the credential status socket: one JSON reply per connection.
		const sasStatus = path.join(home, "status.sock");
		let reply = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
		let served = 0;
		let polled = Promise.withResolvers<void>();
		const status = Bun.listen({
			unix: sasStatus,
			socket: {
				open(s) {
					served++;
					s.end(reply);
					polled.resolve();
					polled = Promise.withResolvers<void>();
				},
				data() {},
			},
		});
		await Bun.write(
			path.join(app, "site.json"),
			JSON.stringify({
				approvalSocket: service.socketPath,
				sasStatus,
				guard: [process.execPath, "-e", "await Bun.stdin.text()"],
			}),
		);
		await Bun.write(path.join(app, "mcp.json"), JSON.stringify({ mcpServers: {} }));
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ mcp: { shared: false }, startup: { checkUpdate: false, setupWizard: false } }),
		);
		const env = {
			HOME: home,
			PATH: process.env.PATH,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			OMP_TUI_NATIVE: "0",
			PI_TUI_NATIVE: "0",
			BUN_CONFIG_NO_INSTALL: "1",
			TRAILCAM_NO_ESSENCE: "1",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			AWS_EC2_METADATA_DISABLED: "true",
		};
		const trust = Bun.spawn([launcher, "trust", app], {
			cwd: project,
			env,
			stdin: new Blob(["y\n"]),
			stdout: "pipe",
			stderr: "pipe",
		});
		if ((await trust.exited) !== 0) throw new Error(await new Response(trust.stderr).text());
		using vt = KittyTerminal.createSync({ columns: 120, rows: 35, wasm });
		let changed = Promise.withResolvers<void>();
		await using tty = new Bun.Terminal({
			cols: 120,
			rows: 35,
			data(_term, bytes) {
				vt.write(bytes);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, "--extension", app, "--offline", "--no-session", "--no-title", "--no-lsp"], {
			cwd: project,
			env,
			terminal: tty,
			timeout: 30000,
		});
		const has = (text: string) => vt.text().includes(text);
		async function until(predicate: () => boolean) {
			while (!predicate()) {
				if (proc.exitCode !== null || proc.signalCode)
					throw new Error(`Exited before expected frame:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited, polled.promise]);
			}
		}
		try {
			await until(() => has("0 waiting"));
			// Off at the start is the normal state: the conversation hears nothing.
			const seen = served;
			await until(() => served >= seen + 2);
			expect(has("Sas Mode is")).toBe(false);
			reply = JSON.stringify({ mode: "active", seconds_left: 3600, valid_for_ms: 4999 });
			await until(() => /Sas Mode is ON \(until \d\d:\d\d\)/.test(vt.text()));
			reply = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
			await until(() => has("Sas Mode is OFF"));
			expect(vt.text().match(/Sas Mode is ON/g)).toHaveLength(1);
		} finally {
			proc.kill();
			await proc.exited;
			status.stop(true);
		}
	},
	40000,
);
