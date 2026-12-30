import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const python = "/usr/bin/python3";
const guard = path.join(import.meta.dir, "confine-installed-pair.py");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
export const installed = Boolean(process.env.TEST_TRAILCAM_BIN && process.env.TEST_ESSENCE_ENTRY);
export const legacyReceipt = process.env.TEST_ESSENCE_LEGACY_RECEIPT;
if (process.env.TEST_PAIR_RELEASE === "1" && (!installed || !legacyReceipt))
	throw Error("Release acceptance requires TEST_TRAILCAM_BIN, TEST_ESSENCE_ENTRY and TEST_ESSENCE_LEGACY_RECEIPT");
export const preference = "I prefer almond colored diagrams, not blue ones.";
export const jot = "Fold the solar atlas before departure.";

export async function eventually<T>(observe: () => T | Promise<T>, ok: (v: T) => boolean, label: string) {
	const deadline = Date.now() + 12_000;
	for (;;) {
		const value = await observe();
		if (ok(value)) return value;
		if (Date.now() >= deadline) {
			const message = `${label}: ${String(JSON.stringify(value)).slice(-6000)}`;
			process.stderr.write(`${message}\n`);
			throw new Error(message);
		}
		await Bun.sleep(35);
	}
}

export class Screen {
	readonly vt = KittyTerminal.createSync({ columns: 180, rows: 58, wasm });
	readonly terminal = new Bun.Terminal({
		cols: 180,
		rows: 58,
		data: (_, data) => {
			this.vt.write(data);
			if (process.env.TEST_PAIR_TRACE) {
				const notice = this.text()
					.split("\n")
					.map(line => line.trim())
					.filter(line => /^(Warning:|Error:|Essence:|No supported)/u.test(line))
					.join(" ");
				if (notice && notice !== this.lastNotice) process.stderr.write(`Fixture UI: ${notice}\n`);
				this.lastNotice = notice;
			}
		},
	});
	private lastNotice = "";
	readonly proc: Bun.Subprocess;
	constructor(fixture: Pair, args: string[]) {
		this.proc = Bun.spawn(fixture.argv([fixture.bin, ...args]), {
			cwd: fixture.cwd,
			env: fixture.env,
			terminal: this.terminal,
		});
	}
	text() {
		return this.vt.text();
	}
	key(value: string) {
		this.terminal.write(value);
	}
	see(needle: string) {
		return eventually(
			() => {
				const text = this.text();
				if (!text.includes(needle) && (this.proc.exitCode !== null || this.proc.signalCode))
					throw Error(`CLI exited waiting for ${needle}: ${text}`);
				return text;
			},
			value => value.includes(needle),
			`Waiting for ${needle}`,
		);
	}
	/** Click the visible tab, not a fixed position in the header. */
	async tab(name: "Home" | "Memory") {
		const rows = (await this.see("Helpers")).split("\n");
		const y = rows.findIndex(row => row.includes("Home") && row.includes("Chat") && row.includes("Helpers"));
		if (y < 0 || !rows[y]!.includes(name)) throw Error(`No ${name} tab: ${this.text()}`);
		const x = rows[y]!.indexOf(name) + 1;
		this.key(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
	}
	async input(value: string, submit = "\r") {
		this.key(value);
		await this.see(value);
		this.key(submit);
	}
	/** Only the rows of the named question card or boxed dialog, not the adjacent tool pane or footer. */
	private dialog(title: string) {
		const rows = this.text().split("\n");
		const cardText = (line: string) => line.replace(/ {2}│(?:  .*|$)$/u, "");
		const start = rows.findLastIndex(line => {
			const heading = line.trimStart();
			return heading.startsWith("? ")
				? cardText(heading).includes(title)
				: /^[╭┌]─+\s/u.test(heading) && heading.includes(title);
		});
		if (start < 0) return [];
		const card = rows[start]!.trimStart().startsWith("? ");
		const body = rows.slice(start + 1);
		const content = card ? body.map(cardText) : body;
		const end = content.findIndex(line => /^(?:[╰└]─|─{2,})/u.test(line.trimStart()));
		return end < 0 ? content : content.slice(0, end);
	}
	/** Follow PgDn while the dialog reports another page or more rows below. */
	async pageTo(title: string, needle: string) {
		const hint = (text: string) => {
			const numbered = text.match(/ scroll · (\d+)\/(\d+)/u);
			if (numbered) return { at: Number(numbered[1]), more: numbered[1] !== numbered[2] };
			const clipped = text.match(/^[ \t]*(?:↓ (\d+) more rows · )?(?:↑ (\d+) rows above · )?\S+ scroll[ \t]*$/mu);
			if (clipped?.[1] || clipped?.[2]) return { at: Number(clipped[2] ?? 0), more: !!clipped[1] };
		};
		let previous = -1;
		for (;;) {
			const shown = await eventually(
				() => this.dialog(title).join("\n"),
				text => text.includes(needle) || (hint(text)?.at ?? -1) > previous,
				`Waiting for ${needle} or the next page of ${title}`,
			);
			if (shown.includes(needle)) return;
			const page = hint(shown)!;
			if (!page.more) throw Error(`${needle} is on no page of ${title}: ${shown}`);
			previous = page.at;
			this.key("\x1b[6~");
		}
	}
	// Navigate the highlighted menu row, not a fixed index or search in scrollback.
	async pick(title: string, label: string, move: "up" | "down" = "down") {
		await this.see(title);
		const row = () =>
			this.dialog(title)
				.map(l => l.trim().replace(/^[│┃|]\s*/, ""))
				.find(l => /^[❯>●]\s/.test(l));
		for (let i = 0; i < 64; i++) {
			const selected = await eventually(row, r => !!r, `No highlighted row in ${title}: ${this.text()}`);
			if (selected!.includes(label)) {
				this.key("\r");
				return;
			}
			this.key(move === "up" ? "\x1b[A" : "\x1b[B");
			await eventually(row, r => !!r && r !== selected, `Cannot select ${label} in ${title}: ${this.text()}`);
		}
		throw Error(`No option ${label} in ${title}`);
	}
	async command(value: string) {
		const editor = (echo = "") => {
			const lines = this.text()
				.split("\n")
				.map(line => line.trimStart());
			return lines.findLast((line, i) => {
				// A highlighted slash suggestion can follow the editor. Match the echo on the prompt itself.
				if (echo && !line.slice(2).startsWith(echo)) return false;
				if (/^›(?: |$)/u.test(line)) return /^─+/u.test(lines[i - 1] ?? "");
				return /^❯(?: |$)/u.test(line) && !/^❯ {2,}\d+ /u.test(line);
			});
		};
		const ready = await eventually(
			() => (this.text().includes("back to the chat") && this.text().includes("Enter open") ? "home" : editor()),
			line => line !== undefined,
			"Waiting for Home or the composer",
		);
		if (ready === "home") {
			this.key("\x1bOS"); // F4 returns to Chat without opening another directory entry.
			await eventually(editor, line => line !== undefined, "Waiting for the Chat composer");
		}
		this.key(value);
		await eventually(
			() => editor(value),
			line => line !== undefined,
			`Waiting for editor echo of ${value}`,
		);
		this.key("\r");
	}
	async quit() {
		await this.command("/quit");
		await eventually(
			() => this.proc.exitCode,
			n => n !== null,
			"Graceful shutdown",
		);
		expect(await this.proc.exited).toBe(0);
	}
	async close() {
		if (this.proc.exitCode === null && !this.proc.signalCode) this.proc.kill("SIGKILL");
		await this.proc.exited;
		this.terminal.close();
		this.vt.dispose();
	}
}

interface Body {
	model: string;
	messages: { role: string; content: unknown }[];
	tools?: unknown[];
}
interface Capture {
	path: string;
	method: string;
	body?: Body;
}
export interface Source {
	profileId: string;
	sessionId: string;
	branchId: string;
	start: number;
	end: number;
	firstId: string;
	lastId: string;
}
export interface Proposal {
	proposalId: string;
	status: string;
	source: Source;
}
interface Target {
	documentId: string;
	baseHash: string;
}
export class Pair {
	readonly outer: string;
	readonly root: string;
	readonly home: string;
	readonly cwd: string;
	readonly bin: string;
	readonly entry: string;
	readonly env: Record<string, string>;
	readonly calls: Capture[] = [];
	readonly processes: Screen[] = [];
	readonly errors: string[] = [];
	readonly server: Bun.Server<undefined>;
	readonly modules: string;
	readonly #pins = new Map<string, { fd: number; identity: string }>();
	readonly #writes: string[];
	nextRead?: string;
	badProposal = false;
	chatLine = "Observation saved";
	constructor(legacy = false) {
		// This is a release gate, not a preference to use a proxy. Never try an external address.
		if (
			Object.values(os.networkInterfaces())
				.flat()
				.some(i => i && !i.internal) ||
			(process.platform === "linux" &&
				fs
					.readFileSync("/proc/net/dev", "utf8")
					.split("\n")
					.slice(2)
					.some(line => line.trim() && !line.trimStart().startsWith("lo:")))
		)
			throw Error("Run installed-pair acceptance in the release runner's private loopback-only network namespace");
		const bin = process.env.TEST_TRAILCAM_BIN!,
			entry = process.env.TEST_ESSENCE_ENTRY!;
		if (![bin, entry].every(p => path.isAbsolute(p)))
			throw Error("Supply absolute paths to both installed artifacts");
		this.bin = fs.realpathSync(bin);
		this.entry = fs.realpathSync(entry);
		const modules = (this.modules = path.resolve(this.bin, "../../../.."));
		const expected = [path.join(modules, "@thesiclab/trailcam/node_modules"), modules]
			.map(m => path.join(m, "@thesiclab/essence/scripts/essence-protocol.py"))
			.find(p => fs.existsSync(p));
		if (
			path.basename(modules) !== "node_modules" ||
			this.bin !== path.join(modules, "@thesiclab/trailcam/dist/cli.js") ||
			expected !== this.entry
		)
			throw Error(
				"Expected the installed @thesiclab/trailcam/dist/cli.js and its package-relative companion, not a checkout",
			);
		this.outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tc-installed-")));
		this.root = path.join(this.outer, "fixture");
		this.home = legacy ? path.resolve(modules, "../../home") : path.join(this.root, "home");
		if (
			legacy &&
			(fs.realpathSync(this.home) !== this.home ||
				legacyReceipt !== path.resolve(this.home, "../legacy-receipt.json"))
		)
			throw Error("Expected the disposable installer HOME and its adjacent receipt");
		this.cwd = path.join(this.root, "project");
		const dir = (name: string) => {
			const p = path.join(this.root, name);
			fs.mkdirSync(p, { recursive: true, mode: 0o700 });
			return p;
		};
		dir("home");
		dir("project");
		const binDir = dir("bin");
		this.#writes = legacy ? [this.root, this.home] : [this.root];
		for (const base of [this.outer, ...this.#writes, ...(legacy ? [path.dirname(this.home)] : [])]) {
			const fd = fs.openSync(base, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY);
			const { dev, ino } = fs.fstatSync(fd, { bigint: true });
			this.#pins.set(base, { fd, identity: `${dev}:${ino}` });
		}
		for (const [name, target] of [
			["bun", process.execPath],
			["python3", python],
			["sh", "/bin/sh"],
			["bash", "/bin/bash"],
		])
			fs.symlinkSync(target!, path.join(binDir, name!));
		this.env = {
			HOME: this.home,
			PATH: binDir,
			TMPDIR: dir("tmp"),
			XDG_CONFIG_HOME: dir("config"),
			XDG_CACHE_HOME: dir("cache"),
			XDG_DATA_HOME: dir("data"),
			XDG_STATE_HOME: dir("state"),
			XDG_RUNTIME_DIR: dir("run"),
			BUN_INSTALL_CACHE_DIR: dir("bun-cache"),
			BUN_CONFIG_NO_INSTALL: "1",
			TERM: "xterm-256color",
			LC_ALL: "C.UTF-8",
			OMP_SKIP_SETUP: "1",
			OMP_TUI_NATIVE: "0",
			PI_TUI_NATIVE: "0",
			AWS_EC2_METADATA_DISABLED: "true",
		};
		fs.writeFileSync(path.join(this.outer, "canary"), "unchanged");
		const outside = path.join(this.outer, "canary");
		const probe = Bun.spawnSync(
			this.argv([
				python,
				"-IBS",
				"-c",
				"import os,sys\nfor mode in (os.O_RDONLY,os.O_WRONLY):\n try: os.open(sys.argv[1],mode)\n except PermissionError: continue\n sys.exit('unconfined canary access')",
				outside,
			]),
			{ cwd: this.cwd, env: this.env },
		);
		expect(probe.exitCode, probe.stderr.toString()).toBe(0);
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const route = new URL(request.url).pathname;
				const call: Capture = { path: route, method: request.method };
				this.calls.push(call);
				const sequence = this.calls.length;
				try {
					if (
						request.method !== "POST" ||
						!(route.endsWith("/v1/chat/completions") || route.endsWith("/v1/messages"))
					)
						throw Error(`Unexpected ${request.method} ${route}`);
					const body = (await request.json()) as Body;
					call.body = body;
					if (process.env.TEST_PAIR_TRACE)
						process.stderr.write(
							`Fixture ${sequence}: ${body.model}, ${body.tools?.length ?? 0} tools; final ${JSON.stringify(body.messages.at(-1)?.content).slice(-200)}\n`,
						);
					let answer = `${this.chatLine} ${sequence}.`;
					if (body.model === "summary") answer = "The reader discussed a diagram.";
					if (route.endsWith("/v1/messages")) {
						const readPath = this.nextRead;
						this.nextRead = undefined;
						const tools = body.tools as { name: string }[] | undefined;
						const tool = readPath ? tools?.find(t => /^_?read$/i.test(t.name)) : undefined;
						if (readPath && !tool) throw Error("Installed chat did not offer the requested tool");
						const events = [
							{
								type: "message_start",
								message: {
									type: "message",
									id: `msg_${sequence}`,
									role: "assistant",
									model: body.model,
									content: [],
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 120, output_tokens: 0 },
								},
							},
							{
								type: "content_block_start",
								index: 0,
								content_block: tool
									? {
											type: "tool_use",
											id: `toolu_essence_${sequence}`,
											name: tool.name,
											input: {},
										}
									: { type: "text", text: "" },
							},
							{
								type: "content_block_delta",
								index: 0,
								delta: tool
									? {
											type: "input_json_delta",
											partial_json: JSON.stringify({ path: readPath, i: "Reading fixture reference" }),
										}
									: { type: "text_delta", text: answer },
							},
							{ type: "content_block_stop", index: 0 },
							{
								type: "message_delta",
								delta: {
									stop_reason: tool ? "tool_use" : "end_turn",
									stop_sequence: null,
								},
								usage: { output_tokens: 12 },
							},
							{ type: "message_stop" },
						];
						return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
							headers: { "Content-Type": "text/event-stream" },
						});
					}
					if (body.model === "learn") {
						if ((body.tools?.length ?? 0) !== 0) throw Error("Synthesis received tools");
						const content = body.messages.at(-1)?.content;
						const prompt = JSON.parse(
							typeof content === "string" ? content : (content as { text: string }[])[0]!.text,
						) as { requestHash: string; targets: Target[]; messages: { role: string; text: string }[] };
						if (!/^[0-9a-f]{32}$/.test(prompt.requestHash)) throw Error("Missing synthesis request binding");
						const t = prompt.targets.find(t => t.documentId === "landscape:drawings");
						if (!t) throw Error("Missing drawings target");
						answer = this.badProposal
							? "malformed response"
							: JSON.stringify({
									schemaVersion: 2,
									requestHash: prompt.requestHash,
									edits: [
										{
											documentId: t.documentId,
											baseHash: t.baseHash,
											// The last sentence of the newest user message.
											append: `- ${prompt.messages
												.findLast(m => m.role === "user")!
												.text.trim()
												.split(/(?<=[.!?:;])\s+/)
												.at(-1)}`,
											reason: "The reader corrected the diagram style.",
										},
									],
								});
					}
					const chunk = {
						id: "fixture",
						object: "chat.completion.chunk",
						model: body.model,
						choices: [
							{
								index: 0,
								delta: { role: "assistant", content: answer },
								finish_reason: "stop",
							},
						],
					};
					return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "Content-Type": "text/event-stream" },
					});
				} catch (e) {
					this.errors.push(String(e));
					process.stderr.write(`Fixture provider: ${String(e)}\n`);
					return Response.json({ error: { message: String(e) } }, { status: 400 });
				}
			},
		});
	}
	argv(cmd: string[]) {
		return [
			python,
			"-IBS",
			guard,
			...this.#writes.flatMap(base => ["--write-id", base, this.#pins.get(base)!.identity]),
			"--read",
			path.dirname(this.modules),
			"--read",
			process.execPath,
			"--",
			...cmd,
		];
	}
	file(
		op: "write" | "age" | "sha256" | "atime" | "months" | "read" | "receipt" | "exists",
		target: string,
		data = "",
	) {
		const base =
			this.#writes.find(p => target.startsWith(p + path.sep)) ??
			(op === "receipt" && target === legacyReceipt
				? path.dirname(this.home)
				: op === "read" && target === path.join(this.outer, "canary")
					? this.outer
					: undefined);
		if (!base || !this.#pins.has(base)) throw Error("Out-of-scope fixture access");
		const proc = Bun.spawnSync(
			[
				python,
				"-IBS",
				path.join(import.meta.dir, "pair-file.py"),
				base,
				this.#pins.get(base)!.identity,
				op,
				path.relative(base, target),
			],
			{ env: this.env, stdin: Buffer.from(data) },
		);
		if (proc.exitCode !== 0) throw Error(`Invalid or inaccessible fixture file (${op})`);
		const result = proc.stdout.toString();
		return op === "read" || op === "receipt" ? result : result.trim();
	}
	document(target: string) {
		return {
			exists: () => this.file("exists", target) === "yes",
			text: () => this.file("read", target),
			json: () => JSON.parse(this.file("read", target)),
		};
	}
	async init(profile: string) {
		const dir = path.join(this.home, ".trailcam", ...(profile === "default" ? [] : ["profiles", profile]), "agent");
		this.file(
			"write",
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					anthropic: {
						api: "anthropic-messages",
						type: "vllm", // Static local endpoint; use its Messages API, never an inference or discovery probe.
						auth: "none", // Uses the local endpoint without enabling account model discovery.
						baseUrl: `${this.server.url.origin}/${profile}`,
						// Offline compaction accepts only models from the active chat provider.
						models: ["chat", "summary"].map(id => ({
							id,
							name: id,
							contextWindow: 65536,
							maxTokens: 2048,
							reasoning: false,
							...(id === "chat" && { compactionModel: "anthropic/summary" }),
						})),
					},
					fixture: {
						api: "openai-completions",
						type: "vllm", // A known OpenAI-compatible endpoint; no network fingerprinting.
						auth: "none",
						baseUrl: `${this.server.url.origin}/${profile}/v1`,
						models: ["learn", "aux"].map(id => ({
							id,
							name: id,
							contextWindow: 65536,
							reasoning: false,
							maxTokens: 2048,
						})),
					},
				},
			}),
		);
		this.file(
			"write",
			path.join(dir, "config.yml"),
			JSON.stringify({
				startup: { setupWizard: false, checkUpdate: false },
				composer: { shape: "borderless", predictions: false },
				paste: { largeMenuThreshold: 6 },
				retry: { enabled: false },
				modelRoles: {
					default: "anthropic/chat",
					tiny: "fixture/aux",
					smol: "fixture/aux",
					judge: "fixture/aux",
				},
				compaction: { keepRecentTokens: 1, autoContinue: false },
			}),
		);
	}
	screen(args: string[]) {
		const s = new Screen(this, args);
		this.processes.push(s);
		return s;
	}
	launch(profile: string, resume = false) {
		return this.screen([
			"--profile",
			profile,
			"--model",
			"anthropic/chat",
			"--offline",
			"--no-title",
			"--no-lsp",
			...(resume ? ["--continue"] : []),
		]);
	}
	store(profile: string) {
		return path.join(this.home, ".trailcam-essence", profile, "essence-store");
	}
	async wire<T>(store: string, op: string, args: object = {}): Promise<T> {
		const reply = await this.#wire(store, op, args);
		expect(reply, op).toMatchObject({ ok: true });
		return reply.result as T;
	}
	/** One companion request. A store busy with Trailcam's own operation answers `conflict`. */
	async #wire(
		store: string,
		op: string,
		args: object,
	): Promise<{ ok: boolean; result?: unknown; error?: { code?: string } }> {
		const request = {
			v: 1,
			id: crypto.randomUUID(),
			op,
			args: { path: store, ...args },
		};
		const proc = Bun.spawn(this.argv([python, "-IBS", this.entry]), {
			cwd: this.cwd,
			env: this.env,
			stdin: new Blob([JSON.stringify(request)]),
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5000,
		});
		const [code, out, err] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
		expect(code, err).toBe(0);
		const reply = JSON.parse(out);
		expect(reply, op).toMatchObject({ v: 1, id: request.id });
		return reply;
	}
	async proposals(profile: string) {
		return (await this.wire<{ items: Proposal[] }>(this.store(profile), "proposal.list", { profileId: profile }))
			.items;
	}
	async pending(profile: string) {
		// Polling races Trailcam's own store writes; a busy store is not an answer yet.
		const poll = async () => {
			const reply = await this.#wire(this.store(profile), "proposal.list", { profileId: profile });
			if (!reply.ok && reply.error?.code === "conflict") return [];
			const result = reply.result;
			if (!reply.ok || !result || typeof result !== "object" || !("items" in result) || !Array.isArray(result.items))
				throw Error(`proposal.list: ${JSON.stringify(reply)}`);
			const items: Proposal[] = result.items;
			return items;
		};
		return (
			await eventually(poll, rows => rows.some(r => r.status === "pending"), "Waiting for persisted proposal")
		).find(r => r.status === "pending")!;
	}
	async cursors(source: Source) {
		const { profileId, sessionId, branchId } = source;
		return this.wire<Record<"pending" | "accepted" | "rejected", Source[]>>(
			this.store(profileId),
			"proposal.cursors",
			{ profileId, sessionId, branchId },
		);
	}
	byModel(model: string) {
		return this.calls.filter(c => c.body?.model === model);
	}
	async [Symbol.asyncDispose]() {
		try {
			await Promise.all(this.processes.map(s => s.close()));
			this.server.stop(true);
			expect(fs.readdirSync(this.outer).sort()).toEqual(["canary", "fixture"]);
			expect(this.file("read", path.join(this.outer, "canary"))).toBe("unchanged");
			expect(this.errors).toEqual([]);
		} catch (error) {
			// Bun may show only "SuppressedError" if cleanup and the scenario both failed.
			process.stderr.write(`Installed-pair teardown: ${String(error)}\n`);
			throw error;
		} finally {
			for (const { fd } of this.#pins.values()) fs.closeSync(fd);
			fs.rmSync(this.outer, { recursive: true, force: true });
		}
	}
}
