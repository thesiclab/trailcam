import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import type { Tier, TierChange } from "../../../../extensions/item17/api";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { approvalHost, item17Tls } from "./fixtures/item17-tls";

const root = path.resolve(import.meta.dir, "../../../..");
const launcher = path.join(root, "trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const rid = "q20261210150000-01234567";

// Stand-in for the site's stdio client. This fixture never starts the installed client.
const stdio = `import { createInterface } from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
 const res = await fetch('http://localhost/mcp/cloudflare',{unix:process.argv[2],method:'POST',body:line});
 if(res.status!==202) process.stdout.write((await res.text())+'\\n');
}`;

for (const shortcut of ["ctrl+alt+w", "ctrl+o"] as const)
	test.skipIf(process.platform !== "linux")(
		shortcut === "ctrl+alt+w"
			? "the trusted TUI shows request cards, opens a window, turns Sas Mode on, renews, turns it off, and edits tiers"
			: "the trusted TUI shows request cards and preserves a conflicting window shortcut",
		async () => {
			using temp = TempDir.createSync("item17-");
			const home = temp.path();
			const app = path.join(home, "operator");
			const project = path.join(home, "project");
			const agentDir = path.join(home, ".trailcam", "agent");
			await fs.mkdir(project);
			await fs.mkdir(path.dirname(agentDir), { mode: 0o700 });
			await fs.cp(path.join(root, "extensions/item17"), app, { recursive: true });
			let pending = false;
			const windowId = "q20261210150100-01234568";
			let windowRequested = false,
				windowOpen = false;
			const socket = path.join(home, "gate.sock");
			const client = path.join(home, "pipe.ts");
			const signers = path.join(home, "signers.json");
			const ask = (asking: { what: string; request: string | null; text: string } | null) =>
				Bun.write(signers, JSON.stringify({ v: 1, at: Math.floor(Date.now() / 1000), yubikey: "pc", asking }));
			const granted = new Set<string>();
			const sasCalls: string[] = [];
			const sasTouched = Promise.withResolvers<void>();
			const renewTouched = Promise.withResolvers<void>();
			let renewedUntil = 0;
			let sasOn = false;
			const { cert, tls } = item17Tls(home);
			let transportProbe = false;
			const probePaths: string[] = [];
			const tierPosts: TierChange[] = [];
			const tierGets: number[] = [];
			const mutable = {
				id: "publish",
				action: "Publish\u2028release &#65; **draft**",
				tier: "window" as Tier,
				fixed: false,
			};
			const fixed = { id: "secrets", action: "Read protected records", tier: "touch", fixed: true };
			const policyId = "q20261210150200-01234569";
			let editable = false;
			let duplicate = false;
			let failBegin = false;
			let applyTightening = false;
			using service = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				tls,
				async fetch(req): Promise<Response> {
					const route = new URL(req.url).pathname;
					if (transportProbe) {
						probePaths.push(route);
						return route === "/api/reviews"
							? Response.redirect(`${origin}/redirected`, 307)
							: Response.json({ ok: true });
					}
					if (req.headers.get("host") !== new URL(origin).host) return new Response(null, { status: 403 });
					if (route === "/api/tiers" && req.method === "GET" && (await req.text()) === "") {
						tierGets.push(tierPosts.length);
						return Response.json({
							v: 1,
							rows: [fixed, mutable, ...(duplicate ? [mutable] : [])],
							...(editable ? { tier_edit: 1 } : {}),
						});
					}
					if (route === "/api/tier/begin" && req.method === "POST" && req.headers.get("origin") === origin) {
						const change = (await req.json()) as TierChange;
						tierPosts.push(change);
						if (failBegin || !editable || change.row !== mutable.id || change.from !== mutable.tier) {
							return new Response(null, { status: 409 });
						}
						if (change.to === "touch") {
							if (applyTightening) mutable.tier = change.to;
							return Response.json({ v: 1, ok: true, line: "fixture says tightened" });
						}
						return Response.json({
							v: 1,
							ok: true,
							request: policyId,
							link: "https://wrong.fixture.invalid/not-the-request",
						});
					}
					const status = /^\/api\/status\/(q[0-9]{14}-[0-9a-f]{8})$/.exec(route);
					if (status && req.method === "GET")
						return Response.json({
							v: 1,
							ok: true,
							request: status[1],
							state: granted.has(status[1]) ? "granted" : "parked",
						});
					if (route.startsWith("/api/sas/") && req.method === "POST" && req.headers.get("origin") === origin) {
						const body = await req.text();
						sasCalls.push(`${route} ${body}`);
						if (route === "/api/sas/keys")
							return Response.json({
								v: 1,
								ok: true,
								max_minutes: 240,
								credentials: [{ id: "desk-credential-00001", label: "desk", policy: "desk-touch" }],
							});
						if (route === "/api/sas/desk") {
							await ask({ what: "sas_on", request: null, text: "Sas Mode on" });
							await sasTouched.promise;
							await ask(null);
							sasOn = true;
						} else if (route === "/api/sas/renew") {
							if (!sasOn)
								return Response.json(
									{ v: 1, error: "sas_off", message: "Sas Mode is off; use /sas on" },
									{ status: 409 },
								);
							await ask({ what: "sas_renew", request: null, text: "Renewing the desk lease" });
							await renewTouched.promise;
							await ask(null);
							renewedUntil = Math.floor(Date.now() / 1000) + 7200;
							return Response.json({ v: 1, ok: true, until: renewedUntil });
						} else if (route === "/api/sas/off") {
							sasOn = false;
						}
						return Response.json({ v: 1, ok: true });
					}
					if (
						!["/api/reviews", "/api/window/begin"].includes(route) ||
						req.method !== "POST" ||
						req.headers.get("origin") !== origin
					)
						return new Response(null, { status: 403 });
					if (route === "/api/window/begin") {
						windowRequested = true;
						return Response.json({ v: 1, ok: true, request: windowId });
					}
					return Response.json({
						v: 1,
						ok: true,
						at: Math.floor(Date.now() / 1000),
						window_until: windowOpen ? Math.floor(Date.now() / 1000) + 3600 : null,
						reviews: [
							...(pending
								? [{ id: rid, who: "job:sample", operation: "Review sample change", tier: "touch" }]
								: []),
							...(windowRequested && !windowOpen
								? [{ id: windowId, tier: "touch", who: "approval service", operation: "Open fixture window" }]
								: []),
						],
					});
				},
			});
			const origin = `https://${approvalHost}:${service.port}`;
			await Bun.write(client, stdio);
			await Bun.write(
				path.join(app, "site.json"),
				JSON.stringify({
					approvalOrigin: origin,
					approvalAddress: "127.0.0.1",
					windowShortcut: shortcut,
					signers,
					guard: [process.execPath, "-e", "await Bun.stdin.text()"],
				}),
			);
			await Bun.write(
				path.join(app, "mcp.json"),
				JSON.stringify({
					mcpServers: {
						"item17-test": {
							type: "stdio",
							command: process.execPath,
							args: [client, socket],
						},
					},
				}),
			);
			await Bun.write(
				path.join(agentDir, "config.yml"),
				JSON.stringify({
					mcp: { shared: false },
					startup: { checkUpdate: false, setupWizard: false },
				}),
			);
			const listed = Promise.withResolvers<void>();
			using _gate = Bun.serve({
				unix: socket,
				async fetch(req): Promise<Response> {
					const route = new URL(req.url).pathname;
					if (route !== "/mcp/cloudflare") return new Response(null, { status: 404 });
					const { method, id } = (await req.json()) as {
						method: string;
						id: string | number;
					};
					if (method === "tools/call") {
						pending = true;
						return Response.json(
							{ hop: "gate", error: `Approval required: ${origin}/r/${rid}` },
							{ status: 423 },
						);
					}
					if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
					const result =
						method === "initialize"
							? {
									protocolVersion: "2025-11-25",
									capabilities: { tools: {} },
									serverInfo: { name: "fixture", version: "1" },
								}
							: {
									tools: [
										{
											name: "read_sample",
											inputSchema: { type: "object", properties: {} },
										},
									],
								};
					if (method === "tools/list") listed.resolve();
					return Response.json({ jsonrpc: "2.0", id, result });
				},
			});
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
			if (shortcut !== "ctrl+o") {
				transportProbe = true;
				const probe = Bun.spawn(
					[
						process.execPath,
						"-e",
						`
        import { operatorApi } from ${JSON.stringify(path.join(root, "extensions/item17/api.ts"))};
        for (const name of ["wrong.fixture.invalid", "approval.fixture.invalid"]) {
          try { await operatorApi("https://" + name + ":${service.port}", "reviews", new AbortController().signal, "127.0.0.1"); process.exit(1); }
          catch { /* both must fail closed */ }
        }`,
					],
					{ env, cwd: project, stderr: "pipe" },
				);
				expect(await probe.exited).toBe(0);
				expect(probePaths).toEqual(["/api/reviews"]); // no HTTP on a name mismatch, no redirect hop
				transportProbe = false;
			}
			// Trust through the public command, not by manufacturing trust-store entries.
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
			async function until(predicate: () => boolean) {
				while (!predicate()) {
					if (proc.exitCode !== null || proc.signalCode)
						throw new Error(`Exited before expected frame:\n${vt.text()}`);
					await Promise.race([changed.promise, proc.exited]);
				}
			}
			try {
				await Promise.race([
					listed.promise,
					proc.exited.then(() => {
						throw new Error(`Pipe not discovered:\n${vt.text()}`);
					}),
				]);
				if (shortcut === "ctrl+o") await until(() => vt.text().includes("conflicts with a Trailcam binding"));
				// A call from the site's operator identity parks at the gate after this TUI is running.
				const parked = await fetch("http://localhost/mcp/cloudflare", {
					unix: socket,
					method: "POST",
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 3,
						method: "tools/call",
						params: { name: "sample", arguments: {} },
					}),
				});
				expect(parked.status).toBe(423);
				// The touch service asks the key for this request: the card says so, in the service's words.
				await ask({ what: "approval", request: rid, text: "Review sample change" });
				await until(() => vt.text().includes("Review sample change — touch YubiKey"));
				expect(vt.text()).not.toContain("https://");
				if (shortcut === "ctrl+o") {
					// Reserved key: preserve Trailcam's binding. The slash command still works over SSH.
					tty.write("/window");
					tty.write("\r");
				} else tty.write("\x1b[119;7u"); // Kitty protocol: Ctrl+Alt+W
				await until(() => vt.text().includes("Open fixture window — waiting"));
				expect(windowRequested).toBe(true);
				// The operator touched the key (or approved on the phone): both requests leave the list, granted.
				granted.add(rid);
				granted.add(windowId);
				windowOpen = true;
				pending = false;
				await ask(null);
				await until(
					() =>
						vt.text().includes("Review sample change — approved") &&
						vt.text().includes("Open fixture window — approved") &&
						vt.text().includes("Window open until"),
				);
				expect(vt.text()).not.toContain("touch YubiKey");
				if (shortcut === "ctrl+alt+w") {
					const has = (text: string) => vt.text().includes(text);
					const waitFor = (text: string) => until(() => has(text));
					const next = "\x1b[B";
					const enter = "\r";
					const esc = "\x1b";
					async function browse() {
						tty.write("/approvals tiers");
						tty.write(enter);
						await waitFor("Approval tiers");
					}
					async function inspect() {
						tty.write("publish");
						await until(() => !has("Read protected records") && has("Publish release &#65; **draft**"));
						tty.write(enter);
						await waitFor("Current tier: window");
					}
					async function chooseTarget(loosen: boolean) {
						await browse();
						await inspect();
						if (loosen) tty.write(next);
						tty.write(enter);
						await waitFor("choose a target");
						tty.write(enter);
						await waitFor(loosen ? "Submit loosening request" : "Submit tightening");
					}

					await waitFor("0 waiting");
					tty.write("/sas renew");
					tty.write(enter);
					await waitFor("Sas Mode is off; use /sas on");
					tty.write("/sas on 5h");
					tty.write(enter);
					await waitFor("Sas Mode can be on for at most 4 h");
					tty.write("/sas on 30m");
					tty.write(enter);
					await waitFor("Sas Mode on — touch YubiKey");
					sasTouched.resolve();
					await until(() => has("Sas Mode on") && !has("Sas Mode on — touch YubiKey"));
					tty.write("/sas renew 2h");
					tty.write(enter);
					await until(
						() => has("Sas Mode renew — touch YubiKey") || has("Renewing the desk lease — touch YubiKey"),
					);
					await waitFor("Renewing the desk lease — touch YubiKey");
					renewTouched.resolve();
					await waitFor("Sas Mode renewed");
					await until(() => /Sas Mode is ON \(until \d\d:\d\d\)/.test(vt.text()));
					tty.write("/sas off");
					tty.write(enter);
					await waitFor("Sas Mode off");
					expect(sasCalls).toEqual([
						"/api/sas/keys {}",
						'/api/sas/renew {"credential_id":"desk-credential-00001"}',
						"/api/sas/keys {}",
						"/api/sas/keys {}",
						'/api/sas/desk {"credential_id":"desk-credential-00001","minutes":30}',
						"/api/sas/keys {}",
						'/api/sas/renew {"credential_id":"desk-credential-00001","minutes":120}',
						"/api/sas/off {}",
					]);
					await browse();
					expect(vt.text()).toContain("Browse only");
					expect(vt.text()).toContain("8h window");
					expect(vt.text()).toContain("touch · fixed");
					await inspect();
					expect(has("Tighten immediately") || has("Request loosening")).toBe(false);
					tty.write(esc);
					await until(() => !has("Current tier: window"));
					expect(tierPosts).toEqual([]);

					editable = true;
					await browse();
					tty.write(enter); // the fixed row
					await waitFor("Fixed: this row cannot be changed.");
					expect(has("Tighten immediately") || has("Request loosening")).toBe(false);
					tty.write(esc);
					await until(() => !has("Fixed: this row cannot be changed."));

					await chooseTarget(false);
					tty.write(enter); // Cancel is the default, not Submit.
					await until(() => !has("Submit tightening"));
					expect(tierPosts).toEqual([]);

					await chooseTarget(true);
					duplicate = true;
					tty.write(next);
					tty.write(enter);
					await waitFor("approval tiers unavailable. Nothing submitted.");
					expect(tierPosts).toEqual([]);
					duplicate = false;

					await chooseTarget(false);
					mutable.tier = "touch";
					tty.write(next);
					tty.write(enter);
					await waitFor("the selected row or its restrictions changed");
					expect(tierPosts).toEqual([]);
					mutable.tier = "window";

					await chooseTarget(true);
					failBegin = true;
					tty.write(next);
					tty.write(enter);
					await waitFor("tier submission not verified");
					expect(tierPosts).toEqual([{ v: 2, row: "publish", from: "window", to: "free" }]);
					failBegin = false;

					await chooseTarget(true);
					tty.write(next);
					tty.write(enter);
					await waitFor(`${origin}/r/${policyId}`);
					expect(vt.text()).toContain("remains window pending approval");
					expect(vt.text()).toContain("master recovery");
					expect(vt.text()).not.toContain("wrong.fixture.invalid");
					expect(tierPosts).toHaveLength(2);
					tty.write(enter);
					await until(() => !has("Loosening requested"));

					await chooseTarget(false);
					tty.write(next);
					tty.write(enter);
					await waitFor("the table did not confirm the requested tier");
					expect(has("Verified current tier")).toBe(false);

					await chooseTarget(false);
					applyTightening = true;
					tty.write(next);
					tty.write(enter);
					await waitFor("Verified current tier: publish — touch");
					expect(tierGets.at(-1)).toBe(4);
					expect(tierPosts.slice(1)).toEqual([
						{ v: 2, row: "publish", from: "window", to: "free" },
						{ v: 2, row: "publish", from: "window", to: "touch" },
						{ v: 2, row: "publish", from: "window", to: "touch" },
					]);
				}
			} finally {
				proc.kill();
				await proc.exited;
			}
		},
		40000,
	);
