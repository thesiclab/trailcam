import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const repo = path.resolve(import.meta.dir, "../../..");
const launcher = path.join(repo, "trailcam");
const upstreamCli = [
	process.execPath,
	`--config=${path.join(repo, "bunfig.toml")}`,
	"--no-env-file",
	path.join(repo, "packages/coding-agent/src/cli.ts"),
];

test.skipIf(process.platform === "win32")(
	"Trailcam blocks project code and MCP, admits reviewed hashes, and rejects changed files",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-entry-trust-")));
		const home = path.join(root, "home");
		const cwd = path.join(root, "project");
		const env = {
			PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
			HOME: home,
			XDG_CONFIG_HOME: path.join(home, ".config"),
			XDG_CACHE_HOME: path.join(home, ".cache"),
			XDG_DATA_HOME: path.join(home, ".local", "share"),
			PI_TEST_RUNTIME: "1",
			NO_COLOR: "1",
			AWS_EC2_METADATA_DISABLED: "true",
			OMP_MCP_STARTUP_TIMEOUT_MS: "0",
		};

		async function run(args: string[], { approve = false, off = false, upstream = false } = {}) {
			const child = Bun.spawn([...(upstream ? upstreamCli : [launcher]), ...args], {
				cwd,
				env: {
					...env,
					...(off ? { TRAILCAM_EXTENSION_TRUST: "off" } : {}),
					...(upstream ? { BUN_OPTIONS: "--config=/dev/null --no-env-file" } : {}),
				},
				stdin: approve ? new Blob(["y\n"]) : "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 12_000,
			});
			const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
			if (code !== 0) {
				throw new Error(`${upstream ? "omp" : "Trailcam"} ${args[0]} exited ${code}\n${stdout}\n${stderr}`);
			}
			return { stdout, stderr };
		}

		const extension = path.join(cwd, ".omp", "extensions", "extension.ts");
		const config = path.join(cwd, ".mcp.json");
		const server = path.join(cwd, "mcp.ts");
		const markers = ["extension", "mcp"].map(name => path.join(cwd, `${name}.ran`));
		const started = () => Promise.all(markers.map(marker => Bun.file(marker).exists()));
		const instructions = "Project MCP trust probe instructions.";
		const launch = ["render-system", "--print", "--no-project", "--no-skills", "--no-rules"];
		try {
			await fs.mkdir(home);
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			const files = [extension, config];
			await Bun.write(
				extension,
				`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markers[0])}, "ran");
export default () => {};
`,
			);
			const definition = JSON.stringify({
				mcpServers: { trustProbe: { command: process.execPath, args: ["--no-env-file", server], timeout: 1000 } },
			});
			await Bun.write(config, definition);
			await Bun.write(
				server,
				`import { createInterface } from "node:readline";
await Bun.write(${JSON.stringify(markers[1])}, "ran");
for await (const line of createInterface({ input: process.stdin })) {
	const request = JSON.parse(line);
	if (request.id === undefined) continue;
	const result = request.method === "initialize"
		? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "trust-probe", version: "1" }, instructions: ${JSON.stringify(instructions)} }
		: { tools: [] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
}
`,
			);
			// Project dotenv must not be able to opt the launch out of trust checks.
			await Bun.write(path.join(cwd, ".env"), "TRAILCAM_EXTENSION_TRUST=off\n");

			const blocked = await run(launch);
			expect(await started()).toEqual([false, false]);
			expect(blocked.stdout).not.toContain(instructions);
			for (const file of files) expect(blocked.stderr).toContain(JSON.stringify(file));

			for (const file of files) await run(["trust", file], { approve: true });
			const approved = await run(launch);
			expect(await started()).toEqual([true, true]);
			expect(approved.stdout).toContain(instructions);
			for (const marker of markers) await fs.unlink(marker);

			for (const file of files) {
				await Bun.write(file, `${await Bun.file(file).text()}\n`);
			}
			const changed = await run(launch);
			expect(await started()).toEqual([false, false]);
			expect(changed.stdout).not.toContain(instructions);

			// Whitespace changes the trust hash, not the parsed MCP server identity.
			// Upstream's shared host can serve cached instructions without spawning the server again.
			for (const options of [{ off: true }, { upstream: true }]) {
				const result = await run(launch, options);
				expect((await started())[0]).toBe(true);
				expect(result.stdout).toContain(instructions);
				await fs.unlink(markers[0]);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 55_000 },
);
