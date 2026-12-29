import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { approvalHost, item17Tls } from "./fixtures/item17-tls";

const root = path.resolve(import.meta.dir, "../../../..");
const launcher = path.join(root, "trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

for (const [columns, rows] of [
	[140, 40],
	[60, 34],
] as const)
	test.skipIf(process.platform !== "linux")(
		`/item17 opens over a working chat, follows the service and closes at ${columns} columns`,
		async () => {
			using temp = TempDir.createSync("item17-home-");
			const home = temp.path();
			const app = path.join(home, "operator");
			const project = path.join(home, "project");
			const agentDir = path.join(home, ".trailcam", "agent");
			const doors = path.join(home, "site-doors");
			await fs.mkdir(project);
			await fs.mkdir(path.dirname(agentDir), { mode: 0o700 });
			await fs.cp(path.join(root, "extensions/item17"), app, { recursive: true });
			for (const door of ["tracker", "website", "mail"])
				await Bun.write(
					path.join(doors, `${door}.json`),
					JSON.stringify({
						v: 2,
						door,
						service: `The ${door} service`,
						rows: [
							{ id: `${door}-read`, tier: "free" },
							{ id: `${door}-change`, tier: door === "mail" ? "touch" : "window" },
						],
					}),
				);
			const jobs = path.join(home, "site-jobs");
			await Bun.write(
				path.join(jobs, "reports.toml"),
				'schema = 1\nclass = "reports"\ndescription = "Write the daily report"\n[schedule]\non_calendar = ["*:0/15"]\n[routes.tracker]\n',
			);
			const sasStatus = path.join(home, "status.sock");
			let sasUntil = 0;
			const status = Bun.listen({
				unix: sasStatus,
				socket: {
					open(s) {
						const left = (sasUntil - Date.now()) / 1000;
						s.end(
							JSON.stringify({
								mode: left > 0 ? "active" : "locked",
								seconds_left: left > 0 ? left : null,
								valid_for_ms: 4999,
							}),
						);
					},
					data() {},
				},
			});
			let up = true;
			let windowUntil: number | null = null;
			let reviews: object[] = [];
			const routes = new Set<string>();
			const { cert, tls } = item17Tls(home);
			using service = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				tls,
				fetch(req) {
					routes.add(new URL(req.url).pathname);
					if (!up) return new Response(null, { status: 503 });
					const at = Math.floor(Date.now() / 1000);
					return Response.json({ v: 1, ok: true, at, window_until: windowUntil, reviews });
				},
			});
			await Bun.write(
				path.join(app, "site.json"),
				JSON.stringify({
					approvalOrigin: `https://${approvalHost}:${service.port}`,
					approvalAddress: "127.0.0.1",
					access: { file: path.join(agentDir, "access.md"), doors, jobs },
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
			using vt = KittyTerminal.createSync({ columns, rows, wasm });
			let changed = Promise.withResolvers<void>();
			await using tty = new Bun.Terminal({
				cols: columns,
				rows,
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
				timeout: 40_000,
			});
			async function see(...wanted: RegExp[]) {
				while (!wanted.every(text => text.test(vt.text()))) {
					if (proc.exitCode !== null || proc.signalCode)
						throw new Error(`Exited before ${wanted.join(", ")}:\n${vt.text()}`);
					await Promise.race([changed.promise, proc.exited]);
				}
			}
			try {
				await see(/Sas Mode is OFF/);
				tty.write("/item17\r");
				await see(/Item 17 +\S+ running/, /Window +closed/, /Sas Mode +off/, /Doors +3 /, /Waiting +nothing/);

				// The page takes no keys: typing lands in the chat's draft while it follows the service.
				tty.write("still typing");
				await see(/still typing/);
				windowUntil = Math.floor(Date.now() / 1000) + 3600;
				sasUntil = Date.now() + 3600_000;
				reviews = [
					{
						id: "q20261210150000-00000001",
						who: "job:publisher",
						operation: "Publish the website",
						tier: "touch",
					},
				];
				await see(/Window +open until/, /Sas Mode +on until/, /1 for you/, /Publish the website +job:publisher/);
				expect(vt.text()).toContain("still typing");

				// The other page replaces this one, keeps following, and names the flows that change something.
				tty.write("\x15/item17 doors\r");
				await see(
					/Item 17 · Doors +\S+ running/,
					/mail .*free touch +unknown/,
					/The mail service/,
					/tracker .*free window/,
				);
				await see(/Add or remove a door +\/doors/, /Change a tier +\/approvals tiers/);
				// The bar under the photo says Sas Mode too; its command stands on the Home page only.
				expect(vt.text()).not.toMatch(/\/sas renew/);
				await Bun.write(
					path.join(doors, "wiki.json"),
					JSON.stringify({ v: 2, door: "wiki", service: "The wiki", rows: [{ id: "wiki-read", tier: "free" }] }),
				);
				await see(/wiki .*free/);
				tty.write("/item17 home\r");
				await see(/Doors +4 /, /Jobs +1 /);
				tty.write("/item17 jobs\r");
				await see(/Item 17 · Jobs +\S+ running/, /reports +every 15 min +tracker/, /Write the daily report/);
				await see(/trailcam item17 job add/);
				tty.write("/item17 home\r");
				await see(/Jobs +1 /);

				up = false;
				await see(/Item 17 +\S+ unknown/, /Window +unknown/, /Waiting +unknown/, /Sas Mode +on until/);

				tty.write("/item17\r");
				while (/Window +unknown/.test(vt.text())) await Promise.race([changed.promise, proc.exited]);
				expect(proc.exitCode).toBeNull();
				// Opening, following and closing the page only ever read the queue.
				expect([...routes]).toEqual(["/api/reviews"]);
			} finally {
				proc.kill();
				await proc.exited;
				status.stop(true);
			}
		},
		45_000,
	);
