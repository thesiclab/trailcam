import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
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
