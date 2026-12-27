import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

let home = "";

afterEach(async () => {
	await fs.rm(home, { recursive: true, force: true });
});

// The launcher sets PI_CONFIG_DIR inside the process, where native code cannot see it. The empty PATH has no
// `xdg-mime`, so the start stops after creating its folder and before it registers anything.
it.skipIf(process.platform !== "linux").each([
	[".trailcam", ".trailcam"],
	["", ".omp"],
])(
	"keeps the sign-in callback below the config folder with PI_CONFIG_DIR=%j",
	async (configDir, folder) => {
		home = await fs.mkdtemp(path.join(os.tmpdir(), "native-scheme-callback-"));
		const module = path.join(import.meta.dir, "../src/registry/oauth/native-scheme-callback.ts");
		const script = `
		import { createNativeSchemeCallbackReceiver } from ${JSON.stringify(module)};
		process.env.PI_CONFIG_DIR = ${JSON.stringify(configDir)};
		await createNativeSchemeCallbackReceiver("omp-test").catch(() => {});
	`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			env: { HOME: home, PATH: "", DISPLAY: ":test" },
			stdout: "ignore",
			stderr: "pipe",
		});
		const [stderr, exitCode] = await Promise.all([child.stderr.text(), child.exited]);
		expect(exitCode, stderr).toBe(0);
		// Bun may add its own `.bun`.
		expect((await fs.readdir(home)).filter(name => name !== ".bun")).toEqual([folder]);
		expect(await fs.readdir(path.join(home, folder, "oauth", "native", "linux", "omp-test"))).toContain("lease");
	},
	60_000,
);
