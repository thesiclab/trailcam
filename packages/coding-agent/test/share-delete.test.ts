import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { deleteSharedSnapshot, formatShareResult, shareSession } from "@thesiclab/trailcam-coding-agent/export/share";
import { findShare, saveShare } from "@thesiclab/trailcam-coding-agent/export/saved-shares";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@thesiclab/trailcam-coding-agent/slash-commands/acp-builtins";
import {
	executeBuiltinSlashCommand,
	type SlashCommandRuntime,
	type TuiSlashCommandRuntime,
} from "@thesiclab/trailcam-coding-agent/slash-commands/builtin-registry";
import { getAgentDir, getSharesPath, setAgentDir, TempDir } from "@thesiclab/trailcam-utils";

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN = "delete-token-123";
const CLI_ENTRY = path.join(import.meta.dir, "..", "src", "cli.ts");
const SAVED_SHARES = path.join(import.meta.dir, "..", "src", "export", "saved-shares.ts");

const originalAgentDir = getAgentDir();
let tempDir: TempDir;
const servers: Bun.Server<undefined>[] = [];

beforeEach(() => {
	tempDir = TempDir.createSync("omp-share-delete-");
	setAgentDir(path.join(tempDir.path(), "agent"));
});

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
	setAgentDir(originalAgentDir);
	tempDir.removeSync();
});

/** A share server that answers uploads with `upload` and deletions with `remove`, and records the deletions. */
function shareServer(upload: object, remove: () => Response = () => new Response(null, { status: 204 })) {
	const deletions: { path: string; authorization: string | null }[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			if (request.method === "POST") return Response.json(upload);
			deletions.push({ path: new URL(request.url).pathname, authorization: request.headers.get("Authorization") });
			return remove();
		},
	});
	servers.push(server);
	return { base: `http://localhost:${server.port}/s`, deletions };
}

const share = (base: string) => shareSession(SessionManager.inMemory("/work"), { serverUrl: base });

/** The error message `/share delete` shows; fails when it reports success instead. */
async function refusal(link: string): Promise<string> {
	const outcome = await deleteSharedSnapshot(link).then(
		message => ({ message }),
		(error: Error) => ({ error: error.message }),
	);
	if ("message" in outcome) throw new Error(`expected a refusal, got: ${outcome.message}`);
	return outcome.error;
}

describe("sharing with a server that returns a delete token", () => {
	it("prints the delete command and saves the address and token, but not the key, for the owner only", async () => {
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		const result = await share(base);
		expect(formatShareResult(result).split("\n")).toEqual([
			`Share URL: ${result.url}`,
			`Delete it sooner: /share delete ${result.url}`,
		]);

		const saved = await Bun.file(getSharesPath()).text();
		expect(JSON.parse(saved)).toEqual([
			{ url: `${base}/snapshot-one`, deleteToken: TOKEN, sharedAt: expect.any(Number) },
		]);
		expect(saved).not.toContain(result.url.split("#")[1]!);
		if (process.platform !== "win32") expect((await fs.stat(getSharesPath())).mode & 0o777).toBe(0o600);
	});

	it("still shares when the token cannot be saved, and says so", async () => {
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		await Bun.write(getSharesPath(), "not json");
		const output = formatShareResult(await share(base));
		expect(output).toContain(`Share URL: ${base}/snapshot-one#`);
		expect(output).toContain("/share delete will not work for this link");
		// The damaged file may still hold tokens, so it is left alone.
		expect(await Bun.file(getSharesPath()).text()).toBe("not json");
	});
});

it("prints no delete command and saves nothing when the server gives no token", async () => {
	const { base, deletions } = shareServer({ id: "snapshot-one" });
	const result = await share(base);
	expect(formatShareResult(result)).toBe(`Share URL: ${result.url}`);
	expect(await Bun.file(getSharesPath()).exists()).toBe(false);
	expect(await refusal(result.url)).toContain("no delete token is saved for it here");
	expect(deletions).toEqual([]);
});

describe("/share delete", () => {
	it("deletes the snapshot with its token and forgets it, keeping other entries", async () => {
		const { base, deletions } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		await saveShare(`${base}/another-one`, "another-token");
		const { url } = await share(base);
		expect(await deleteSharedSnapshot(url)).toBe("Deleted. The link no longer works.");
		expect(deletions).toEqual([{ path: "/s/snapshot-one", authorization: `Bearer ${TOKEN}` }]);
		expect(await findShare(`${base}/snapshot-one`)).toBeUndefined();
		expect((await findShare(`${base}/another-one`))?.deleteToken).toBe("another-token");
	});

	it.each([404, 410])("forgets a snapshot the server no longer has (HTTP %d)", async status => {
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN }, () => new Response(null, { status }));
		const { url } = await share(base);
		expect(await deleteSharedSnapshot(url)).toBe("That snapshot was already gone from the server.");
		expect(await findShare(`${base}/snapshot-one`)).toBeUndefined();
	});

	it("keeps the token after a failure, so a second try works", async () => {
		let status = 503;
		const { base, deletions } = shareServer(
			{ id: "snapshot-one", deleteToken: TOKEN },
			() => new Response(null, { status }),
		);
		const { url } = await share(base);
		expect(await refusal(url)).toContain("HTTP 503. It may still be shared. The delete token is kept");
		status = 204;
		expect(await deleteSharedSnapshot(url)).toBe("Deleted. The link no longer works.");
		expect(deletions).toHaveLength(2);
	});

	it("keeps the token when the server cannot be reached", async () => {
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		const { url } = await share(base);
		servers.pop()!.stop(true);
		expect(await refusal(url)).toContain("The delete token is kept, so you can try again.");
		expect((await findShare(`${base}/snapshot-one`))?.deleteToken).toBe(TOKEN);
	});

	it("contacts no server for a link that does not match a saved address", async () => {
		const saved = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		const other = shareServer({});
		await share(saved.base);
		expect(await refusal(`${other.base}/snapshot-one#key`)).toContain("no delete token is saved for it here");
		expect(await refusal(`${saved.base}/snapshot-two#key`)).toContain("no delete token is saved for it here");
		expect([...saved.deletions, ...other.deletions]).toEqual([]);
	});

	it("does not follow a redirect with the token", async () => {
		const other = shareServer({});
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN }, () =>
			Response.redirect(`${other.base}/snapshot-one`, 307),
		);
		const { url } = await share(base);
		expect(await refusal(url)).toContain("The delete token is kept");
		expect(other.deletions).toEqual([]);
	});

	it("points a gist link to GitHub, and asks for a link when there is none", async () => {
		const gist = "0123456789abcdef0123";
		expect(await refusal(`https://example.com/s/${gist}#key`)).toContain(`https://gist.github.com/${gist}`);
		expect(await refusal("")).toBe("Usage: /share delete <link>");
	});
});

describe("the /share command", () => {
	/** Runs `text` in the terminal UI and in text mode; returns what each showed. */
	async function runBoth(text: string) {
		const tui: string[] = [];
		const show = (kind: string) => (message: string) => void tui.push(`${kind}: ${message}`);
		const ctx = {
			showStatus: show("status"),
			showWarning: show("warning"),
			showError: show("error"),
			handleShareCommand: async () => void tui.push("shared"),
			composer: { clearDraft() {} },
		};
		const handled = await executeBuiltinSlashCommand(text, { ctx } as unknown as TuiSlashCommandRuntime);
		const output: string[] = [];
		const runtime = { output: (message: string) => void output.push(message) } as unknown as SlashCommandRuntime;
		const result = await executeAcpBuiltinSlashCommand(text, runtime);
		return { handled, tui, output, result };
	}

	it("deletes in the terminal UI, and reports the second try in text mode", async () => {
		let status = 204;
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN }, () => {
			const response = new Response(null, { status });
			status = 404;
			return response;
		});
		const { url } = await share(base);
		const run = await runBoth(`/share delete ${url}`);
		expect(run.handled).toBe(true);
		expect(run.tui).toEqual(["status: Deleted. The link no longer works."]);
		expect(run.output[0]).toContain("no delete token is saved for it here");
		expect(run.result).toEqual({ consumed: true, failed: true });
	});

	it("keeps text typed while a deletion runs, and still clears the command itself", async () => {
		let draft = "";
		const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN }, () => {
			draft += "my next message";
			return new Response(null, { status: 204 });
		});
		const { url } = await share(base);
		const ctx = {
			showStatus() {},
			handleShareCommand: async () => {},
			composer: { clearDraft: () => void (draft = "") },
		};
		for (const [text, left] of [
			[`/share delete ${url}`, "my next message"],
			["/share", ""],
		] as const) {
			draft = text;
			await executeBuiltinSlashCommand(text, { ctx } as unknown as TuiSlashCommandRuntime);
			expect(draft).toBe(left);
		}
	});

	it("shows usage for anything else, without sharing the session", async () => {
		const run = await runBoth("/share remove https://example.com/s/abc#key");
		expect(run.handled).toBe(true);
		expect(run.tui).toEqual(["warning: Usage: /share [delete <link>]"]);
		expect(run.output).toEqual(["Usage: /share [delete <link>]"]);
		expect(run.result).toEqual({ consumed: true, failed: true });
	});
});

it("ignores entries older than 30 days and drops them at the next save", async () => {
	const entry = (name: string, age: number) => ({
		url: `https://example.com/s/${name}`,
		deleteToken: name,
		sharedAt: Date.now() - age,
	});
	await Bun.write(getSharesPath(), JSON.stringify([entry("old", 30 * DAY_MS), entry("recent", 29 * DAY_MS)]));
	expect(await refusal("https://example.com/s/old#key")).toContain("in the last 30 days");
	await saveShare("https://example.com/s/new", "new");
	const saved: { deleteToken: string }[] = await Bun.file(getSharesPath()).json();
	expect(saved.map(share => share.deleteToken)).toEqual(["recent", "new"]);
});

it("loses no entry when several processes save at the same moment", async () => {
	const start = Date.now() + 1_500;
	const script = `
		const { saveShare } = await import(${JSON.stringify(SAVED_SHARES)});
		await Bun.sleep(${start} - Date.now());
		for (let i = 0; i < 5; i++) await saveShare("https://example.com/s/" + process.argv.at(-1) + "-" + i, "token");
	`;
	const names = ["a", "b", "c", "d"];
	const exits = names.map(
		name =>
			Bun.spawn([process.execPath, "-e", script, name], {
				env: { ...process.env, PI_CODING_AGENT_DIR: getAgentDir() },
				stderr: "inherit",
			}).exited,
	);
	expect(await Promise.all(exits)).toEqual([0, 0, 0, 0]);
	const saved: { url: string }[] = await Bun.file(getSharesPath()).json();
	const expected = names.flatMap(name => [0, 1, 2, 3, 4].map(i => `https://example.com/s/${name}-${i}`));
	expect(saved.map(share => share.url).toSorted()).toEqual(expected);
}, 20_000);

it("`trailcam share` saves the token and prints the delete command too", async () => {
	const { base } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
	const session = path.join(tempDir.path(), "session.jsonl");
	const header = { type: "session", version: 3, id: "t", timestamp: "2026-06-12T00:00:00.000Z", cwd: tempDir.path() };
	await Bun.write(session, `${JSON.stringify(header)}\n`);
	await Bun.write(path.join(getAgentDir(), "config.yml"), `share:\n  serverUrl: ${base}\n`);
	const proc = Bun.spawn([process.execPath, CLI_ENTRY, "share", session], {
		cwd: tempDir.path(),
		env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: getAgentDir() },
		stdout: "pipe",
		stderr: "inherit",
	});
	expect(await new Response(proc.stdout).text()).toContain(
		`Delete it sooner: inside Trailcam, type /share delete ${base}/snapshot-one#`,
	);
	expect(await proc.exited).toBe(0);
	expect((await findShare(`${base}/snapshot-one`))?.deleteToken).toBe(TOKEN);
}, 20_000);

describe("`/share delete <link>` as a startup message", () => {
	/** Starts the real CLI with a fake model; returns the requests that model got and the files that hold the link's key. */
	async function launch(mode: "print" | "terminal", form: (command: string) => string[]) {
		const { base, deletions } = shareServer({ id: "snapshot-one", deleteToken: TOKEN });
		const { url } = await share(base);
		const requests: string[] = [];
		const model = Bun.serve({
			port: 0,
			async fetch(request) {
				requests.push(await request.text());
				return new Response("no model here", { status: 400 });
			},
		});
		servers.push(model);
		const agentDir = getAgentDir();
		await Bun.write(
			path.join(agentDir, "config.yml"),
			"modelRoles:\n  default: fake/fake\nstartup:\n  setupWizard: false\n  checkUpdate: false\nmarketplace:\n  autoUpdate: off\n",
		);
		await Bun.write(
			path.join(agentDir, "models.yml"),
			`providers:\n  fake:\n    baseUrl: http://localhost:${model.port}/v1\n    api: openai-completions\n    auth: none\n    models:\n      - id: fake\n`,
		);
		const cwd = path.join(tempDir.path(), "project");
		await Bun.write(path.join(cwd, "notes.txt"), "some notes");
		const args = [process.execPath, "--no-env-file", CLI_ENTRY, "--no-lsp", "--no-title"];
		const env = {
			HOME: tempDir.path(),
			PATH: Bun.env.PATH,
			TERM: "xterm-256color",
			NO_COLOR: "1",
			PI_CODING_AGENT_DIR: agentDir,
			PI_TEST_RUNTIME: "1",
			TRAILCAM_NO_ESSENCE: "1",
		};
		let shown = "";
		if (mode === "print") {
			const proc = Bun.spawn([...args, "-p", ...form(`/share delete ${url}`)], {
				cwd,
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
			shown = out + err;
			await proc.exited;
		} else {
			const done = Promise.withResolvers<void>();
			await using terminal = new Bun.Terminal({
				cols: 160,
				rows: 40,
				data: (_pty, bytes) => {
					shown += Buffer.from(bytes).toString();
					if (shown.includes("Deleted. The link no longer works.")) done.resolve();
				},
			});
			const proc = Bun.spawn([...args, ...form(`/share delete ${url}`)], { cwd, env, terminal, timeout: 20_000 });
			await Promise.race([done.promise, proc.exited]);
			proc.kill();
			await proc.exited;
		}
		const key = url.split("#")[1]!;
		const leaks: string[] = [];
		for (const file of await fs.readdir(tempDir.path(), { recursive: true, withFileTypes: true })) {
			const name = path.join(file.parentPath, file.name);
			if (file.isFile() && (await Bun.file(name).text()).includes(key)) leaks.push(name);
		}
		return { shown, requests, leaks, deletions };
	}

	const forms: [string, (command: string) => string[]][] = [
		["quoted", command => [command]],
		["after an @file", command => ["@notes.txt", command]],
		["unquoted", command => command.split(" ")],
	];
	for (const mode of ["print", "terminal"] as const) {
		it.skipIf(mode === "terminal" && process.platform === "win32").each(forms)(
			`deletes locally and keeps the key from the model and from disk: ${mode}, %s`,
			async (_name, form) => {
				const run = await launch(mode, form);
				expect(run.shown).toContain("Deleted. The link no longer works.");
				expect(run.deletions).toHaveLength(1);
				// The attached file still goes to the model; the link does not.
				expect(run.requests.filter(body => body.includes("/share") || body.includes("snapshot-one"))).toEqual([]);
				expect(run.leaks).toEqual([]);
			},
			30_000,
		);
	}
});
