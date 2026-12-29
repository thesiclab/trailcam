import { expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { type Call, launcher, scriptedHome as setup, session, spawn } from "../../helpers/scripted-home";

const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

const open = (repo: string, body: string): Call => [
	"bash",
	{ command: `gh pr create -R ${repo} --title x --body "${body}"`, i: "Opening" },
];

test.skipIf(process.platform === "win32")(
	"a required repo refuses a pull request without a ticket, in the main session and in a started agent",
	async () => {
		using tmp = TempDir.createSync("trailcam-ticket-session-");
		const attempts = (who: string) => [open("acme/app", `${who} none`), open("acme/app", `${who} Refs ABC-1`)];
		const run = await setup(
			tmp,
			{ main: [attempts("main"), [spawn]], child: [attempts("child")] },
			"trailcam:\n  ticket-guard:\n    repos:\n      acme/*: required\n",
		);
		using _server = run.server;
		// Settings written into hooks.yml apply once the person approved them.
		const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
			cwd: run.cwd,
			env: run.env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 30_000,
		});
		expect(await trust.exited).toBe(0);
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
		const opened = await run.opened();
		for (const who of ["main", "child"]) {
			expect(run.seen[who], who).toContain("a pull request in acme/app needs a ticket");
			expect(opened).toContain(`--body ${who} Refs ABC-1`);
			expect(opened).not.toContain(`${who} none`);
		}
	},
	120_000,
);

test.skipIf(process.platform === "win32")(
	"a started agent's pull request asks once on the main screen and saves the answer",
	async () => {
		using tmp = TempDir.createSync("trailcam-ticket-pty-");
		const attempts = [open("globex/site", "none"), open("globex/shop", "none")];
		const run = await setup(tmp, { main: [[spawn]], child: [attempts] }, "version: 1\n");
		using _server = run.server;
		using vt = KittyTerminal.createSync({ columns: 140, rows: 40, wasm });
		const screen = () => Array.from({ length: vt.rows }, (_, row) => vt.line(row).trimEnd()).join("\n");
		const question = /globex\/(?:site|shop): should pull requests here need a ticket\?/;
		const asked = new Set<string>();
		let changed = Promise.withResolvers<void>();
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 40,
			data(_term, bytes) {
				vt.write(bytes);
				const title = question.exec(screen())?.[0];
				if (title) asked.add(title);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([launcher, ...session], { cwd: run.cwd, env: run.env, terminal, timeout: 60_000 });
		// The spawn timeout ends a stuck run; the wait then reports the screen it stopped on.
		async function until(ok: () => boolean, what: string) {
			while (!ok()) {
				if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${what}:\n${screen()}`);
				await Promise.race([changed.promise, proc.exited]);
			}
		}
		try {
			await until(() => screen().includes("❯"), "the composer");
			terminal.write("ROLE-main\r");
			await until(() => question.test(screen()) && screen().includes("Never ask again"), "the question");
			terminal.write("\x1b[B");
			await until(() => /❯[^\n]*Yes, in all of globex's repos/.test(screen()), "the second choice");
			terminal.write("\r");
			await until(() => run.seen.child.match(/needs a ticket/g)?.length === 2, "both refusals");
			await until(() => !screen().includes("Never ask again"), "the closed question");
			expect(asked.size).toBe(1);
			expect(await Bun.file(run.hooksFile).text()).toContain("globex/*: required");
			expect(await run.opened()).toBe("");
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	90_000,
);
