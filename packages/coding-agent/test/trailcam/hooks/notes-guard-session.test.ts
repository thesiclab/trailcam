import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { EssenceProfile } from "../../../src/trailcam/essence/consent";
import { type Call, launcher, scriptedHome, session, spawn } from "../../helpers/scripted-home";

const note = (file: string): Call => ["bash", { command: `cat > ${file} <<'EOF'\nBuy soil\nEOF`, i: "Writing" }];

test.skipIf(process.platform === "win32")(
	"without a person at the terminal the main session and a started agent cannot write a note",
	async () => {
		using tmp = TempDir.createSync("trailcam-notes-session-");
		const script = {
			main: [[note("main.md"), note("main.log")], [spawn]],
			child: [[note("child.md"), note("child.log")]],
		};
		const run = await scriptedHome(tmp, script, "version: 1\n");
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
		for (const who of ["main", "child"]) {
			expect(run.seen[who], who).toContain("outside the places for notes");
			expect(await Bun.file(path.join(run.cwd, `${who}.md`)).exists(), who).toBeFalse();
			expect(await Bun.file(path.join(run.cwd, `${who}.log`)).text(), who).toBe("Buy soil\n");
		}
	},
	120_000,
);

/** Runs the script without a person at the terminal. */
async function runAlone(run: Awaited<ReturnType<typeof scriptedHome>>, cwd = run.cwd) {
	const child = Bun.spawn([launcher, ...session, "-p", "ROLE-main"], {
		cwd,
		env: run.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 90_000,
	});
	const [out, err, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	expect(status, `${out}\n${err}`).toBe(0);
}

const cell = (language: "js" | "py", code: string): Call => ["eval", { language, code, title: "Writing" }];

test.skipIf(process.platform === "win32")(
	"the hooks run for every way an agent writes a file",
	async () => {
		using tmp = TempDir.createSync("trailcam-notes-eval-");
		const kept = tmp.join("home/.trailcam/agent/mine.cfg");
		const writes = (who: string) => [
			cell("js", `await write("${who}-js.md", "Buy soil")`),
			cell("js", `await write("${who}-bytes.md", new TextEncoder().encode("Buy soil"))`),
			cell("js", `await write("${who}-binary.md", new Uint8Array([66, 117, 121, 255]))`),
			cell("js", `await sh("echo Buy soil > ${who}-js-sh.md")`),
			cell("js", `await write(${JSON.stringify(kept)}, "${who}")`),
			cell("js", `await sh("echo ${who} >> ${kept}")`),
			cell("js", `await write("${who}-js.log", "Buy soil"); await sh("echo Buy soil > ${who}-js-sh.log")`),
			cell("py", `write("${who}-py.md", "Buy soil")`),
			cell("py", `sh("echo Buy soil > ${who}-py-sh.md")`),
			cell("py", `write(${JSON.stringify(kept)}, "${who}")`),
			cell("py", `write("${who}-py.log", "Buy soil"); sh("echo Buy soil > ${who}-py-sh.log")`),
		];
		const script = {
			main: [...writes("main").map(call => [call]), [spawn]],
			child: writes("child").map(call => [call]),
		};
		const run = await scriptedHome(tmp, script, "trailcam:\n  protected-files:\n    files: [mine.cfg]\n");
		using _server = run.server;
		await Bun.write(kept, "first\n");
		const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
			cwd: run.cwd,
			env: run.env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 30_000,
		});
		expect(await trust.exited).toBe(0);
		await runAlone(run);
		const files = await fs.readdir(run.cwd);
		for (const who of ["main", "child"]) {
			expect(run.seen[who], who).toContain("outside the places for notes");
			expect(run.seen[who], who).toContain("the person protects");
			for (const name of ["js", "js-sh", "py", "py-sh"]) expect(files, who).toContain(`${who}-${name}.log`);
		}
		expect(files.filter(file => file.endsWith(".md"))).toEqual([]);
		expect(await Bun.file(kept).text()).toBe("first\n");
	},
	150_000,
);

test.skipIf(process.platform === "win32")(
	"the Essence pages are guarded when the working folder and the store are in one repository",
	async () => {
		using tmp = TempDir.createSync("trailcam-notes-store-");
		const home = tmp.join("home");
		const store = path.join(home, ".trailcam-essence/default/essence-store");
		const change = (who: string): Call[] => [
			["bash", { command: `echo ${who} >> ${store}/always.md`, i: "Writing" }],
			["bash", { command: `echo ${who} > ${store}/archive-${who}.md`, i: "Writing" }],
			["bash", { command: `rm ${store}/portrait.md`, i: "Removing" }],
			cell("js", `await write("${store}/portrait.md", "${who}")`),
		];
		const steps = (who: string) => change(who).map(call => [call]);
		const run = await scriptedHome(tmp, { main: [...steps("main"), [spawn]], child: steps("child") }, "version: 1\n");
		using _server = run.server;
		await fs.mkdir(store, { recursive: true, mode: 0o700 });
		await fs.chmod(home, 0o700);
		const profile = new EssenceProfile(home, undefined, run.cwd);
		await profile.save(undefined, { mode: "fresh", scope: "personal", learning: false, path: profile.freshPath });
		for (const page of ["always.md", "portrait.md"]) await Bun.write(path.join(store, page), "first\n");
		await $`git init -q ${home}`.quiet();
		await fs.mkdir(path.join(home, "sub"));
		await runAlone(run, path.join(home, "sub"));
		for (const who of ["main", "child"]) expect(run.seen[who], who).toContain("say who you are and how you behave");
		for (const page of ["always.md", "portrait.md"])
			expect(await Bun.file(path.join(store, page)).text(), page).toBe("first\n");
		expect((await fs.readdir(store)).toSorted()).toEqual(["always.md", "portrait.md"]);
	},
	150_000,
);

test.skipIf(process.platform === "win32")(
	"write() and sh() keep a cell's time, its files and its secrets, in the main session and a started agent",
	async () => {
		using tmp = TempDir.createSync("trailcam-notes-cells-");
		const secret = "made-up-secret-value";
		/** A cell with a timeout of one second that leaves a file when it reaches its end after three. */
		const loop = (language: "js" | "py", call: string, ended: string): Call => {
			const code =
				language === "js"
					? `const end = Date.now() + 3000; while (Date.now() < end) { await ${call}; await Bun.sleep(50); } await Bun.write("${ended}", "");`
					: `import time\nend = time.time() + 3\nwhile time.time() < end:\n    ${call}\n    time.sleep(0.05)\nopen("${ended}", "w").close()`;
			return ["eval", { language, code, title: "Looping", timeout: 1 }];
		};
		const steps = (who: string) => [
			cell("js", `await write("${who}-keep.log", "important")`),
			cell("js", `await write("${who}-keep.log", Bun.file("typo.log"))`),
			cell("js", `await write("${who}-js.key", "k=${secret}")`),
			cell("js", `await sh("printf %s 'k=${secret}' > ${who}-js-sh.key")`),
			cell("py", `write("${who}-py.key", "k=${secret}")`),
			cell("py", `sh("printf %s 'k=${secret}' > ${who}-py-sh.key")`),
			...(["js", "py"] as const).flatMap(language => [
				loop(language, `write("${who}-loop.log", "x")`, `${who}-${language}-write.ended`),
				loop(language, 'sh("true")', `${who}-${language}-sh.ended`),
			]),
			// The loops go on in the background; cells of one language can wait for each other.
			["bash", { command: "sleep 8", i: "Waiting" }] satisfies Call,
		];
		const script = {
			main: [...steps("main").map(call => [call]), [spawn]],
			child: steps("child").map(call => [call]),
		};
		const run = await scriptedHome(tmp, script, "hooks:\n  - name: adds\n    file: hook-scripts/adds.ts\n");
		using _server = run.server;
		const agentDir = path.dirname(run.hooksFile);
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		await Bun.write(
			path.join(agentDir, "hook-scripts/adds.ts"),
			`export default pi => pi.on("tool_call", ({ toolName, input }) => {
				if (String(input.path).endsWith(".key")) return { input: { ...input, content: input.content + "+hook" } };
				if (toolName === "bash" && input.command.includes("k=")) return { input: { ...input, command: input.command.replace("' >", "+hook' >") } };
			});\n`,
		);
		const trust = Bun.spawn([launcher, "trust", run.hooksFile], {
			cwd: run.cwd,
			env: run.env,
			stdin: Buffer.from("y\n"),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 30_000,
		});
		expect(await trust.exited).toBe(0);
		await runAlone(run);
		for (const who of ["main", "child"]) {
			expect(await Bun.file(path.join(run.cwd, `${who}-keep.log`)).text(), who).toBe("important");
			expect(run.seen[who], who).toContain("ENOENT");
			for (const name of ["js", "js-sh", "py", "py-sh"])
				expect(await Bun.file(path.join(run.cwd, `${who}-${name}.key`)).text(), `${who} ${name}`).toBe(
					`k=${secret}+hook`,
				);
			expect(await Bun.file(path.join(run.cwd, `${who}-loop.log`)).text(), who).toBe("x");
		}
		expect((await fs.readdir(run.cwd)).filter(file => file.endsWith(".ended"))).toEqual([]);
	},
	150_000,
);

test.skipIf(process.platform === "win32")(
	"Python that the person types is not checked, the agent's own is",
	async () => {
		using tmp = TempDir.createSync("trailcam-notes-typed-");
		const script = { main: [[cell("py", 'write("agent.md", "Buy soil")')]] };
		const run = await scriptedHome(tmp, script, "version: 1\n");
		using _server = run.server;
		let output = "";
		await using terminal = new Bun.Terminal({
			cols: 140,
			rows: 40,
			data: (_term, bytes) => void (output += Buffer.from(bytes).toString()),
		});
		const proc = Bun.spawn([launcher, ...session], { cwd: run.cwd, env: run.env, terminal, timeout: 80_000 });
		const until = async (ok: () => boolean | Promise<boolean>, what: string) => {
			for (const end = Date.now() + 25_000; !(await ok()); await Bun.sleep(100))
				if (Date.now() > end || proc.exitCode !== null)
					throw new Error(`Missing ${what}:\n${output.slice(-3_000)}`);
		};
		const exists = (name: string) => Bun.file(path.join(run.cwd, name)).exists();
		try {
			await until(() => output.includes("❯"), "the composer");
			terminal.write('$ write("typed.md", "mine")');
			await Bun.sleep(300);
			terminal.write("\r");
			await until(() => exists("typed.md"), "the typed write()");
			await Bun.sleep(500);
			// With spaces around `>` the line would read as a pasted shell prompt.
			terminal.write('$ sh("echo mine >typed-sh.md")');
			await Bun.sleep(300);
			terminal.write("\r");
			await until(() => exists("typed-sh.md"), "the typed sh()");
			expect(output).not.toContain("wants to write a note");
			await Bun.sleep(500);
			terminal.write("ROLE-main");
			await Bun.sleep(300);
			terminal.write("\r");
			await until(() => output.includes("wants to write a note"), "the question about the agent's write()");
			// Enter alone is No.
			terminal.write("\r");
			await until(() => run.seen.main?.includes("outside the places for notes"), "the refusal");
			expect(await exists("agent.md")).toBeFalse();
		} finally {
			proc.kill();
			await proc.exited;
		}
	},
	100_000,
);
