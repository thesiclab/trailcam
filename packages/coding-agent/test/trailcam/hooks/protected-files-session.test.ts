import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { type Call, launcher, scriptedHome, session, spawn } from "../../helpers/scripted-home";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const hooks = "trailcam:\n  protected-files:\n    files: [mine.txt, config.yml]\n";
const append = (text: string, i = "Writing"): Call => [
	"bash",
	{ command: `echo ${text} >> ~/.trailcam/agent/mine.txt`, i },
];
const reason = "The list misses one line, and the next step of this test reads it.";

/** A home where mine.txt is listed, and the list is approved. */
async function protectedHome(tmp: TempDir, script: Record<string, Call[][]>) {
	const run = await scriptedHome(tmp, script, hooks);
	const file = path.join(path.dirname(run.hooksFile), "mine.txt");
	await Bun.write(file, "first\n");
	const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
		cwd: run.cwd,
		env: run.env,
		stdin: Buffer.from("y\n"),
		stdout: "ignore",
		stderr: "ignore",
		timeout: 30_000,
	});
	expect(await trust.exited).toBe(0);
	return { ...run, file };
}

test.skipIf(process.platform === "win32")(
	"without a person at the terminal the main session and a started agent are refused",
	async () => {
		using tmp = TempDir.createSync("trailcam-protected-session-");
		const run = await protectedHome(tmp, { main: [[append("main")], [spawn]], child: [[append("child")]] });
		using _server = run.server;
		const child = Bun.spawn([launcher, ...session, "-p", "ROLE-main"], {
			cwd: run.cwd,
			env: run.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 90_000,
		});
		const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
		expect(status, `${out}\n${err}`).toBe(0);
		for (const who of ["main", "child"]) expect(run.seen[who], who).toContain("Blocked: the person protects");
		expect(await Bun.file(run.file).text()).toBe("first\n");
	},
	120_000,
);

/** Trailcam in a terminal, with the prompt that starts the script sent. */
async function openTerminal(run: Awaited<ReturnType<typeof scriptedHome>>, ...args: string[]) {
	const vt = KittyTerminal.createSync({ columns: 140, rows: 40, wasm });
	const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd()).join("\n");
	const seen = { settingsQuestion: false };
	let changed = Promise.withResolvers<void>();
	const terminal = new Bun.Terminal({
		cols: 140,
		rows: 40,
		data(_term, bytes) {
			vt.write(bytes);
			seen.settingsQuestion ||= screen().includes("Your agent wants to save");
			changed.resolve();
			changed = Promise.withResolvers<void>();
		},
	});
	const proc = Bun.spawn([launcher, ...session, ...args], { cwd: run.cwd, env: run.env, terminal, timeout: 60_000 });
	// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
	async function until(ok: () => boolean, what: string) {
		while (!ok()) {
			if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${what}:\n${screen()}`);
			await Promise.race([changed.promise, proc.exited, Bun.sleep(200)]);
		}
	}
	const asks = (text: string) => screen().includes("wants to change a file you protect") && screen().includes(text);
	return {
		screen,
		seen,
		until,
		asks,
		write: (keys: string) => terminal.write(keys),
		async allow() {
			terminal.write("\x1b[B");
			await until(() => /❯[^\n]*Allow this one change/.test(screen()), "the second choice");
			terminal.write("\r");
		},
		async start() {
			await until(() => screen().includes("❯"), "the composer");
			terminal.write("ROLE-main\r");
		},
		async [Symbol.asyncDispose]() {
			proc.kill();
			await proc.exited;
			await terminal[Symbol.asyncDispose]();
			vt[Symbol.dispose]();
		},
	};
}

test.skipIf(process.platform === "win32")(
	"a started agent's change asks on the main screen with its reason, and yes lets that one change through",
	async () => {
		using tmp = TempDir.createSync("trailcam-protected-pty-");
		const run = await protectedHome(tmp, {
			main: [[spawn]],
			child: [[append("one", reason)], [append("two")], [append("two")]],
		});
		using _server = run.server;
		await using ui = await openTerminal(run);
		await ui.start();
		await ui.until(
			() => ui.asks(`Why: ${reason}`) && ui.screen().includes("Allow this one change"),
			"the first question",
		);
		await ui.allow();
		// "Writing" is too short: that call goes back once, and the same call again asks.
		await ui.until(() => ui.asks("Why: Writing."), "the second question");
		expect(run.seen.child.split("Send the same call again")).toHaveLength(2);
		expect(await Bun.file(run.file).text()).toBe("first\none\n");
		// Enter alone is No.
		ui.write("\r");
		await ui.until(() => run.seen.child.includes("Blocked: the person protects"), "the refusal");
		expect(await Bun.file(run.file).text()).toBe("first\none\n");
	},
	90_000,
);

test.skipIf(process.platform === "win32")(
	"an agent that saves a setting to a protected config.yml asks once",
	async () => {
		using tmp = TempDir.createSync("trailcam-protected-save-");
		const save: Call = ["write", { path: "cfg://advisor/syncBacklog/save", content: '"3"', i: reason }];
		const run = await protectedHome(tmp, { main: [[save]] });
		using _server = run.server;
		const config = path.join(path.dirname(run.hooksFile), "config.yml");
		await using ui = await openTerminal(run);
		await ui.start();
		await ui.until(() => ui.asks('Saves the setting advisor.syncBacklog: "off" → "3"'), "the question");
		expect(await Bun.file(config).text()).not.toContain("syncBacklog");
		await ui.allow();
		await ui.until(() => /advisor\.syncBacklog/.test(run.seen.main ?? ""), "the result of the save");
		expect(await Bun.file(config).text()).toMatch(/syncBacklog\W+3/);
		expect(ui.seen.settingsQuestion).toBe(false);
	},
	90_000,
);

test.skipIf(process.platform === "win32")(
	"the approval popup of a tool says why: a short reason goes back once, and an eval cell shows its title",
	async () => {
		using tmp = TempDir.createSync("trailcam-approval-why-");
		const touch: Call = ["bash", { command: "touch made.txt", i: "Trying" }];
		const cell: Call = ["eval", { language: "js", title: "Count the orchard trees", code: "1 + 1" }];
		const run = await scriptedHome(tmp, { main: [[touch], [touch], [cell]] }, "");
		using _server = run.server;
		await using ui = await openTerminal(run, "--approval-mode", "always-ask");
		await ui.start();
		await ui.until(() => ui.screen().includes("Why: Trying."), "the popup of the command");
		expect(ui.screen()).toContain("Allow tool: bash");
		expect(run.seen.main.split("Send the same call again")).toHaveLength(2);
		expect(await Bun.file(path.join(run.cwd, "made.txt")).exists()).toBe(false);
		// The popup takes no answer in its first half second.
		await Bun.sleep(700);
		ui.write("\r");
		await ui.until(() => ui.screen().includes("Why: Count the orchard trees."), "the popup of the cell");
		expect(run.seen.main.split("Send the same call again")).toHaveLength(2);
	},
	90_000,
);
