import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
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
