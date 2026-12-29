import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tmux = Bun.which("tmux");
const fixture = join(import.meta.dir, "../fixtures/transcript-copy-frame.tsx");

// Real driver, mouse reports, keyboard binding and OSC 52. The outer terminal is a byte sink,
// not the developer's terminal. Every tmux operation names a socket created for this test.
test.skipIf(!tmux || process.platform === "win32")(
	"tmux forwards a framed transcript click and drag with their distinct clipboard bytes",
	async () => {
		const home = await mkdtemp(join(tmpdir(), "trailcam-copy-"));
		const socket = join(home, "tmux.sock");
		const config = join(home, "tmux.conf");
		const command = `printf '%s\\n'   BEGIN ${"x".repeat(123)}  END`;
		const body = `${command}\n\n\t  printf 'a\\b'  \\\n    finish`;
		const second = "  printf 'only second'  \n\n\tprintf 'λ'";
		const env = {
			HOME: home,
			PI_CONFIG_DIR: home,
			PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
			TERM: "xterm-256color",
			LANG: "C.UTF-8",
			SSH_TTY: "/dev/pts/fixture",
			TRAILCAM_COPY_FIXTURE: `\`\`\`sh\n${body}\n\`\`\`\n\nBetween blocks.\n\n~~~bash\n${second}\n~~~`,
		};
		const mux = [tmux!, "-S", socket, "-f", config];
		const run = (...args: string[]) => Bun.spawnSync([...mux, ...args], { env, cwd: home, stderr: "pipe" });
		const screen = () => run("capture-pane", "-p").stdout.toString().split("\n");
		await Bun.write(
			config,
			"set -g status off\nset -g mouse on\nset -g allow-passthrough on\nset -s set-clipboard off\n",
		);
		let bytes = "";
		let changed = Promise.withResolvers<void>();
		await using tty = new Bun.Terminal({
			cols: 160,
			rows: 32,
			data(_, chunk) {
				bytes += Buffer.from(chunk).toString("latin1");
				changed.resolve();
				changed = Promise.withResolvers<void>();
			},
		});
		const proc = Bun.spawn([...mux, "new-session", process.execPath, "--no-install", "--no-env-file", fixture], {
			terminal: tty,
			cwd: home,
			env,
		});
		async function until(ready: () => boolean, what: string) {
			const timeout = AbortSignal.timeout(4500);
			const expired = Promise.withResolvers<void>();
			timeout.addEventListener("abort", () => expired.resolve(), { once: true });
			while (!ready()) {
				if (timeout.aborted || proc.exitCode !== null)
					throw new Error(`Missing ${what} on isolated tmux screen:\n${screen().join("\n")}`);
				await Promise.race([changed.promise, expired.promise, proc.exited]);
			}
		}
		async function copy(report: string, expected: string) {
			bytes = "";
			tty.write(report);
			await until(
				() => bytes.includes("\x1b]52;c;") && bytes.slice(bytes.indexOf("\x1b]52;c;")).includes("\x07"),
				"OSC 52",
			);
			const encoded = bytes.match(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/)?.[1];
			expect(encoded).toBe(Buffer.from(expected).toString("base64"));
		}
		try {
			for (const width of [160, 141]) {
				const divider = Math.floor((width - 9) / 2) + 4;
				if (width !== 160) {
					tty.resize(width, 32);
					// Size the private tmux pane as well. Not every PTY host signals the attached client.
					expect(run("resize-window", "-x", String(width), "-y", "32").exitCode).toBe(0);
				}
				await until(() => {
					const rows = screen();
					return (
						rows[1]?.indexOf("│  Tool calls") === divider &&
						rows.some(row => row.slice(divider).includes("Selection context")) &&
						rows.some(row => row.includes("only second"))
					);
				}, `split transcript at ${width} columns`);
				const rows = screen();
				const point = (needle: string, last = false) => {
					const y = rows.findIndex(row => row.includes(needle));
					expect(y).toBeGreaterThanOrEqual(0);
					return `${rows[y]!.indexOf(needle) + (last ? needle.length : 1)};${y + 1}`;
				};
				const first = point("printf '%s");
				const end = point("END", true);
				const drag = (a: string, b: string) => `\x1b[<0;${a}M\x1b[<32;${b}M\x1b[<0;${b}m`;
				const footer = rows.findIndex(row => row.includes("⧉ copy  ↩ reply"));
				expect(footer).toBeGreaterThan(0);
				expect(rows[footer - 1]).toMatch(/^╰─+╯/);
				expect(rows[footer - 2]).toMatch(/^│\s*(?:⏱\s*)?3 tok this turn\s*│/);
				expect(rows.slice(0, footer).filter(row => row.includes("⧉ copy"))).toHaveLength(2);
				if (process.env.TRAILCAM_CAPTURE_COPY_FRAME && width === 160) {
					console.log(rows.slice(footer - 2, footer + 1).join("\n"));
				}
				for (const [heading, expected] of [
					["```sh  ", body],
					["```bash  ", second],
					["⧉ copy  ↩ reply", env.TRAILCAM_COPY_FIXTURE],
				] as const) {
					const row = rows.findIndex(row => row.includes(heading));
					expect(row).toBeGreaterThanOrEqual(0);
					const x = rows[row]!.indexOf("⧉ copy") + 1;
					const button = `${x};${row + 1}`;
					await copy(`\x1b[<0;${button}M\x1b[<0;${button}m`, expected);
				}
				await copy(drag(first, `${width - 1};${end.split(";")[1]}`), command);
				await copy("\x1bc", command); // app-owned keyboard copy, after copy on release
				await copy(drag(point("END"), point("BEGIN", true)), command.slice(command.indexOf("BEGIN") + 4, -2));
				await copy(drag(first, point("finish", true)), body);
			}
			// Control: tmux copy-mode owns physical rows, not Trailcam's logical selection.
			const firstRow = screen().findIndex(row => row.includes("printf '%s"));
			expect(firstRow).toBeGreaterThan(0);
			expect(run("copy-mode").exitCode).toBe(0);
			const key = (...keys: string[]) => expect(run("send-keys", "-X", ...keys).exitCode).toBe(0);
			key("history-top");
			key("-N", String(firstRow), "cursor-down");
			key("select-line");
			key("cursor-down");
			key("copy-selection-and-cancel");
			const native = run("show-buffer").stdout.toString();
			expect(native).toContain("printf '%s");
			expect(native).toContain("│");
			expect(native).toContain("\n");
			expect(native).not.toContain(command);
		} finally {
			run("kill-server");
			proc.kill();
			await proc.exited;
			await rm(home, { recursive: true, force: true });
		}
	},
	15000,
);
