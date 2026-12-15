import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { approvalHost as host, item17Tls } from "./fixtures/item17-tls";

const api = path.resolve(import.meta.dir, "../../../../extensions/item17/api.ts");

test.skipIf(process.platform !== "linux")(
	"approval wire verifies origin and exact bodies, rejects redirects and incomplete replies, and retains Sas errors",
	async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "item17-wire-"));
		try {
			const { cert, tls } = item17Tls(dir);
			const traffic: {
				path: string;
				method: string;
				host: string | null;
				origin: string | null;
				body: string;
			}[] = [];
			const stalled = Promise.withResolvers<void>();
			const switched = Promise.withResolvers<void>();
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				tls,
				async fetch(req): Promise<Response> {
					const route = new URL(req.url).pathname;
					const index = traffic.push({
						path: route,
						method: req.method,
						host: req.headers.get("host"),
						origin: req.headers.get("origin"),
						body: await req.text(),
					});
					switch (index) {
						case 1:
							return Response.json({ v: 1, rows: [], tier_edit: 1 });
						case 2:
							return Response.json({ v: 1, ok: true, line: "fixture" });
						case 3:
							return Response.redirect(`${origin}/unexpected`, 307);
						case 4:
							return new Response("x".repeat(512 * 1024 + 1));
						case 5:
							return new Response(
								new ReadableStream({
									start(controller) {
										controller.enqueue(new Uint8Array(512 * 1024));
										controller.enqueue(new Uint8Array([0]));
										controller.close();
									},
								}),
							);
						case 6:
							return new Response(new Uint8Array([0x22, 0xff, 0x22]));
						case 7:
							return new Response('{"v":1}{"v":1}');
						case 8:
							return new Response(
								new ReadableStream({
									start(controller) {
										controller.enqueue(new TextEncoder().encode('{"v":'));
									},
									async pull(controller) {
										await stalled.promise;
										controller.close();
									},
								}),
							);
						case 9:
						case 10:
						case 12:
							return Response.json({
								v: 1,
								tier_edit: 1,
								rows: [{ id: "publish", action: "Publish release", tier: "window", fixed: false }],
							});
						case 11:
							probe.send("switch");
							await switched.promise;
							return Response.json({ v: 1, ok: true, request: "q20261210150200-01234569", link: "ignored" });
						case 13:
							return Response.json(
								{ v: 1, error: "operator_unavailable", message: "The desk YubiKey is unreachable" },
								{ status: 503 },
							);
						case 14:
							return Response.json({ v: 1, ok: true, until: 1_800_000_000 }, { status: 503 });
						default:
							return new Response(null, { status: 500 });
					}
				},
			});
			const origin = `https://${host}:${server.port}`;
			const probe = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
			import assert from "node:assert/strict";
			import { operatorApi } from ${JSON.stringify(api)};
			import { showTiers } from ${JSON.stringify(path.join(path.dirname(api), "tiers.ts"))};
			const origin = ${JSON.stringify(origin)};
			const send = (op, signal = new AbortController().signal) => operatorApi(origin, op, signal, "127.0.0.1");
			await assert.rejects(operatorApi(origin.replace(${JSON.stringify(host)}, "wrong.fixture.invalid"),
				"tiers", new AbortController().signal, "127.0.0.1"));
			await assert.rejects(send("finish"), /Unsupported approval operation/);
			assert.deepEqual(await send("tiers"), { v: 1, rows: [], tier_edit: 1 });
			const change = { v: 2, row: "publish", from: "free", to: "touch" };
			assert.deepEqual(await send(change), { v: 1, ok: true, line: "fixture" });
			await assert.rejects(send(change), /unavailable/);
			await assert.rejects(send("tiers"), /Oversize/);
			await assert.rejects(send("tiers"), /Oversize/);
			await assert.rejects(send("tiers"));
			await assert.rejects(send("tiers"), SyntaxError);
			await assert.rejects(send("tiers"), { name: "TimeoutError" });
			await assert.rejects(send("tiers", AbortSignal.abort()));
			const dialog = new AbortController();
			process.once("message", () => { dialog.abort(); process.send("closed"); });
			const choices = ["window — publish", "Request loosening", "free", "Submit loosening request"];
			const notices = [];
			const history = {};
			await showTiers(async () => choices.shift(), (message) => notices.push(message),
				origin, dialog.signal, history, "127.0.0.1");
			assert.equal(notices.length, 1);
			assert.ok(notices[0].includes(origin + "/r/q20261210150200-01234569"));
			notices.length = 0; // switching sessions rebuilds the transcript after its notifications were emitted
			const nextSession = [];
			await showTiers(async (heading) => { nextSession.push(heading); }, (message) => notices.push(message),
				origin, new AbortController().signal, history, "127.0.0.1");
			assert.ok(nextSession[0].includes("Last tier submission: publish: requested window → free; pending approval."));
			assert.ok(nextSession[0].includes(origin + "/r/q20261210150200-01234569"));
			const renew = { sas: "renew", credential: "desk-credential-00001" };
			assert.deepEqual(await send(renew), {
				v: 1, error: "operator_unavailable", message: "The desk YubiKey is unreachable",
			});
			await assert.rejects(send(renew), /unavailable/);
			process.disconnect();
		`,
				],
				{
					ipc(message) {
						if (message === "closed") switched.resolve();
					},
					env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10000,
				},
			);
			try {
				const [, stderr, code] = await Promise.all([
					new Response(probe.stdout).text(),
					new Response(probe.stderr).text(),
					probe.exited,
				]);
				if (code !== 0) throw new Error(stderr || `TLS probe exited with status ${code}`);
			} finally {
				stalled.resolve();
				switched.resolve();
			}
			const get = {
				path: "/api/tiers",
				method: "GET",
				host: new URL(origin).host,
				origin: null,
				body: "",
			};
			const post = {
				path: "/api/tier/begin",
				method: "POST",
				host: new URL(origin).host,
				origin,
				body: '{"v":2,"row":"publish","from":"free","to":"touch"}',
			};
			expect(traffic).toEqual([
				get,
				post,
				post,
				get,
				get,
				get,
				get,
				get,
				get,
				get,
				{ ...post, body: '{"v":2,"row":"publish","from":"window","to":"free"}' },
				get,
				{ ...post, path: "/api/sas/renew", body: '{"credential_id":"desk-credential-00001"}' },
				{ ...post, path: "/api/sas/renew", body: '{"credential_id":"desk-credential-00001"}' },
			]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	},
	15000,
);
