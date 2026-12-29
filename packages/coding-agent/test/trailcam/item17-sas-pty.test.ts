import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { approvalHost, item17Tls } from "./fixtures/item17-tls";

const root = path.resolve(import.meta.dir, "../../../..");
const launcher = path.join(root, "trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

test.skipIf(process.platform !== "linux")(
	"the trusted TUI renews through the popup and shortcut and reports each lease once",
	async () => {
		using temp = TempDir.createSync("item17-sas-");
		const home = temp.path();
		const app = path.join(home, "operator");
		const project = path.join(home, "project");
		const agentDir = path.join(home, ".trailcam", "agent");
		await fs.mkdir(project);
		await fs.mkdir(path.dirname(agentDir), { mode: 0o700 });
		await fs.cp(path.join(root, "extensions/item17"), app, { recursive: true });
		// Stand-in for the credential status socket: one JSON reply per connection.
		const sasStatus = path.join(home, "status.sock");
		const locked = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
		let until = 0;
		let renewals = 0;
		const active = () => until > Date.now();
		let polled = Promise.withResolvers<void>();
		const status = Bun.listen({
			unix: sasStatus,
			socket: {
				open(s) {
					s.end(
						active()
							? JSON.stringify({
									mode: "active",
									seconds_left: (until - Date.now()) / 1000,
									valid_for_ms: 4999,
									renewable: true,
								})
							: locked,
					);
					polled.resolve();
					polled = Promise.withResolvers<void>();
				},
				data() {},
			},
		});
		const { cert, tls } = item17Tls(home);
		const sasCalls: string[] = [];
		using service = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			tls,
			async fetch(req) {
				const route = new URL(req.url).pathname;
				if (route === "/api/reviews")
					return Response.json({
						v: 1,
						ok: true,
						at: Math.floor(Date.now() / 1000),
						window_until: null,
						reviews: [],
					});
				sasCalls.push(`${route} ${await req.text()}`);
				if (route === "/api/sas/keys")
					return Response.json({
						v: 1,
						ok: true,
						credentials: [{ id: "desk-credential-00001", policy: "desk-touch" }],
					});
				if (route === "/api/sas/renew" && active()) {
					until += 3600_000;
					renewals++;
					// The second success omits until: only the socket knows the new expiry.
					return Response.json({ v: 1, ok: true, ...(renewals === 1 && { until: Math.floor(until / 1000) }) });
				}
				return Response.json({ v: 1, error: "unexpected_call" }, { status: 409 });
			},
		});
		await Bun.write(
			path.join(app, "site.json"),
			JSON.stringify({
				approvalOrigin: `https://${approvalHost}:${service.port}`,
				approvalAddress: "127.0.0.1",
				access: { file: path.join(agentDir, "access.md") },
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
			NODE_EXTRA_CA_CERTS: cert,
			NO_PROXY: "127.0.0.1,localhost",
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
			timeout: 60000,
		});
		const has = (text: string) => vt.text().includes(text);
		async function untilFrame(predicate: () => boolean) {
			while (!predicate()) {
				if (proc.exitCode !== null || proc.signalCode)
					throw new Error(`Exited before expected frame:\n${vt.text()}`);
				await Promise.race([changed.promise, proc.exited, polled.promise]);
			}
		}
		try {
			await untilFrame(() => has("0 waiting") && has("Sas Mode is OFF")); // first access map notice
			tty.write("/sas renew");
			tty.write("\r");
			await untilFrame(() => has("Sas Mode is off; use /sas on"));
			expect(sasCalls).toEqual([]);

			const onLines = () => vt.text().match(/Sas Mode is ON \(until \d\d:\d\d\)/g) ?? [];
			const lease = new Date();
			lease.setSeconds(0, 0);
			until = lease.getTime() + 3610_000;
			await untilFrame(() => onLines().length === 1);
			tty.write("/sas on 30m");
			tty.write("\r");
			await untilFrame(() => has("Sas Mode is already on until"));
			expect(sasCalls).toEqual([]);

			tty.write("/sas");
			tty.write("\r");
			await untilFrame(() => has("Renew"));
			tty.write("\r");
			await untilFrame(() => renewals === 1 && onLines().length === 2);
			const first = onLines();
			tty.write("\x1b[114;7u"); // Ctrl+Alt+R
			await untilFrame(() => renewals === 2 && onLines().length === 3);
			const second = onLines();
			expect(second.filter(line => line === first[1])).toHaveLength(1);
			expect(second[2]).not.toBe(first[1]);
			expect(sasCalls).toEqual([
				"/api/sas/keys {}",
				'/api/sas/renew {"credential_id":"desk-credential-00001"}',
				"/api/sas/keys {}",
				'/api/sas/renew {"credential_id":"desk-credential-00001"}',
			]);
			until = 0;
			// Earlier lines may have scrolled off; the OFF line must come after the last ON line.
			await untilFrame(() => vt.text().lastIndexOf("Sas Mode is OFF") > vt.text().lastIndexOf("Sas Mode is ON ("));
		} finally {
			proc.kill();
			await proc.exited;
			status.stop(true);
		}
	},
	70000,
);
