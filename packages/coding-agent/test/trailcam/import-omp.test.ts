import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

const importer = path.resolve(import.meta.dir, "../../src/trailcam/import-omp.ts");
const initialize = "await initializeTrailcamHome(true);";
const manual = "await runImportOmp({ dryRun: false, link: false });";
const dryRun = "await runImportOmp({ dryRun: true, link: false });";
let home: string;
let omp: string;
let trailcam: string;

beforeEach(async () => {
	home = await fs.mkdtemp(path.join(process.cwd(), ".trailcam-test-"));
	omp = path.join(home, ".omp");
	trailcam = path.join(home, ".trailcam");
});

afterEach(async () => {
	await fs.rm(home, { recursive: true, force: true });
});

function entry(code: string): string[] {
	return [
		process.execPath,
		"--no-env-file",
		"--no-install",
		"-e",
		`import { initializeTrailcamHome, runImportOmp } from ${JSON.stringify(importer)}; ${code}`,
	];
}

function environment(override?: string) {
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		PI_CONFIG_DIR: override,
		PI_BUNDLED: "true",
		PI_COMPILED: undefined,
	};
}

async function piped(code: string, override?: string) {
	const child = Bun.spawn(entry(code), {
		cwd: home,
		env: environment(override),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 3000,
	});
	const [stdout, stderr, status] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
	return { stdout, stderr, status };
}

async function interact(code: string, prompt: string, answer: string, override?: string) {
	let output = "";
	let answered = false;
	const decoder = new TextDecoder();
	await using terminal = new Bun.Terminal({
		cols: 100,
		rows: 30,
		data(tty, bytes) {
			output += decoder.decode(bytes, { stream: true });
			if (!answered && output.includes(prompt)) {
				answered = true;
				tty.write(`${answer}\n`);
			}
		},
	});
	const child = Bun.spawn(entry(code), { cwd: home, env: environment(override), terminal, timeout: 3000 });
	expect(await child.exited).toBe(0);
	expect(output).toContain(prompt);
	return output;
}

async function populate(root: string, files: Record<string, string>): Promise<void> {
	for (const [relative, content] of Object.entries(files)) await Bun.write(path.join(root, relative), content);
}

test("fresh startup creates the Trailcam home, not the OMP home", async () => {
	const result = await piped(initialize);
	expect(result).toEqual({ stdout: "", stderr: "", status: 0 });
	expect((await fs.lstat(trailcam)).isDirectory()).toBe(true);
	await expect(fs.lstat(omp)).rejects.toMatchObject({ code: "ENOENT" });
});

test("non-TTY startup initializes without importing and prints the later command once", async () => {
	await populate(omp, { "agent/config.yml": "example: old\n" });
	expect(await piped(initialize)).toEqual({
		stdout: "",
		stderr: "OMP settings found; import later with: trailcam import-omp\n",
		status: 0,
	});
	expect(await fs.readdir(trailcam)).toEqual([]);
	expect(await piped(initialize)).toEqual({ stdout: "", stderr: "", status: 0 });
});

test("PI_CONFIG_DIR override is neither redirected nor auto-populated", async () => {
	await populate(omp, { "auth.json": "fixture credential" });
	const result = await piped(`${initialize} process.stdout.write(process.env.PI_CONFIG_DIR);`, ".config/custom");
	expect(result).toEqual({ stdout: ".config/custom", stderr: "", status: 0 });
	await expect(fs.lstat(trailcam)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(fs.lstat(path.join(home, ".config"))).rejects.toMatchObject({ code: "ENOENT" });
});

test.skipIf(process.platform === "win32")(
	"default interactive copy leaves OMP bytes, modes and links intact",
	async () => {
		const files = {
			"agent/auth.json": "fixture credential",
			"agent/agent.db-wal": "fixture credential journal",
			"agent/extensions/test.ts": "export default () => {};\n",
			"agent/sessions/keep.jsonl": '{"small":true}\n',
			"agent/sessions/large.jsonl.gz": "",
			"agent/cache/discovery": "cached",
			"agent/working.lock.json": "locked",
			"logs/old.log": "logged",
		};
		await populate(omp, files);
		const oversized = path.join(omp, "agent/sessions/large.jsonl.gz");
		await fs.truncate(oversized, 16 * 1024 * 1024 + 1);
		const mode = async (file: string) => (await fs.lstat(file)).mode & 0o777;
		await fs.chmod(path.join(omp, "agent/auth.json"), 0o644);
		await fs.chmod(path.join(omp, "agent/extensions"), 0o751);
		await fs.chmod(path.join(omp, "agent/extensions/test.ts"), 0o751);
		await fs.symlink("test.ts", path.join(omp, "agent/extensions/internal.ts"));
		await fs.symlink("../outside.ts", path.join(omp, "external.ts"));
		await Bun.write(path.join(home, "outside.ts"), "outside the OMP home");
		const socketPath = path.join(omp, "live.sock");
		const socket = Bun.listen({ unix: socketPath, socket: { data() {} } });
		const before = await Promise.all(
			Object.keys(files).map(async relative => {
				const file = path.join(omp, relative);
				return [await mode(file), Bun.hash(await Bun.file(file).arrayBuffer())];
			}),
		);
		try {
			const output = await interact(initialize, "Import your OMP settings from ~/.omp? [Y/n]", "");
			expect(output).not.toContain(files["agent/auth.json"]);
			for (const relative of [
				"agent/auth.json",
				"agent/agent.db-wal",
				"agent/extensions/test.ts",
				"agent/sessions/keep.jsonl",
			] as const) {
				expect(await Bun.file(path.join(trailcam, relative)).text()).toBe(files[relative]);
			}
			expect(await mode(path.join(trailcam, "agent/auth.json"))).toBe(0o600);
			expect(await mode(path.join(trailcam, "agent/agent.db-wal"))).toBe(0o600);
			expect(await mode(path.join(trailcam, "agent/extensions"))).toBe(0o751);
			expect(await mode(path.join(trailcam, "agent/extensions/test.ts"))).toBe(0o751);
			const internal = path.join(trailcam, "agent/extensions/internal.ts");
			expect((await fs.lstat(internal)).isFile()).toBe(true);
			expect(await Bun.file(internal).text()).toBe(files["agent/extensions/test.ts"]);
			for (const relative of [
				"agent/cache",
				"agent/working.lock.json",
				"logs",
				"live.sock",
				"agent/sessions/large.jsonl.gz",
				"external.ts",
			]) {
				await expect(fs.lstat(path.join(trailcam, relative))).rejects.toMatchObject({ code: "ENOENT" });
			}
			expect(
				await Promise.all(
					Object.keys(files).map(async relative => {
						const file = path.join(omp, relative);
						return [await mode(file), Bun.hash(await Bun.file(file).arrayBuffer())];
					}),
				),
			).toEqual(before);
			expect(await fs.readlink(path.join(omp, "agent/extensions/internal.ts"))).toBe("test.ts");
			expect(await fs.readlink(path.join(omp, "external.ts"))).toBe("../outside.ts");
			expect((await fs.lstat(socketPath)).isSocket()).toBe(true);
		} finally {
			socket.stop(true);
		}
	},
);

test.skipIf(process.platform === "win32")("import keeps OMP settings but not its look", async () => {
	await populate(omp, {
		"agent/config.yml":
			'theme: dark\nsymbolPreset: ascii\nmodel: example\ntui:\n  screen: inline\n  codeFrame: true\ndisplay:\n  toolActivity: detailed\n  splitToolDetails: false\n"display.messageFrames": false\nhideThinkingBlock: false\n',
	});
	const output = await interact(initialize, "Import your OMP settings from ~/.omp? [Y/n]", "");
	expect(Bun.YAML.parse(await Bun.file(path.join(trailcam, "agent/config.yml")).text())).toEqual({
		theme: "dark",
		model: "example",
		tui: { codeFrame: true },
	});
	expect(output).toContain(
		"Left out OMP's look settings (symbolPreset, tui.screen, display.splitToolDetails, display.messageFrames, display.toolActivity, hideThinkingBlock)",
	);
	expect(await Bun.file(path.join(omp, "agent/config.yml")).text()).toContain("screen: inline");
});

test.skipIf(process.platform === "win32")("declining first-run import creates a fresh home", async () => {
	await populate(omp, { "config.yml": "example: old\n" });
	await interact(initialize, "Import your OMP settings from ~/.omp? [Y/n]", "n");
	expect(await fs.readdir(trailcam)).toEqual([]);
});

test("manual dry run lists actions but writes nothing; non-TTY apply refuses", async () => {
	await populate(omp, { "agent/auth.json": "fixture credential", "logs/run.log": "output" });
	const preview = await piped(dryRun);
	expect(preview.status).toBe(0);
	expect(preview.stdout).toContain(`copy ${JSON.stringify(path.join("agent", "auth.json"))}`);
	expect(preview.stdout).toContain('skip "logs"');
	expect(preview.stdout).not.toContain("fixture credential");
	const unattended = await piped(manual);
	expect(unattended.status).toBe(1);
	expect(unattended.stderr).toContain("run in a terminal to confirm");
	await expect(fs.lstat(trailcam)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await Bun.file(path.join(omp, "agent/auth.json")).text()).toBe("fixture credential");
});

test.skipIf(process.platform === "win32")(
	"later --link merges missing assets without linking mutable state or following target symlinks",
	async () => {
		await populate(omp, {
			"agent/config.yml": "OMP",
			"agent/auth.json": "fixture credential",
			"agent/themes/a.json": "theme",
			"agent/skills/unsafe.txt": "should not copy",
		});
		const alternate = path.join(home, ".alternate");
		await populate(alternate, { "agent/config.yml": "Trailcam" });
		await fs.symlink(path.join(omp, "agent/skills"), path.join(alternate, "agent/skills"));
		const output = await interact(
			"await runImportOmp({ dryRun: false, link: true });",
			"Apply this import? [y/N]",
			"y",
			".alternate",
		);
		expect(output.indexOf("Import plan")).toBeLessThan(output.indexOf("Apply this import?"));
		expect(await Bun.file(path.join(alternate, "agent/config.yml")).text()).toBe("Trailcam");
		expect(await fs.readlink(path.join(alternate, "agent/themes/a.json"))).toBe(
			path.join(omp, "agent/themes/a.json"),
		);
		expect((await fs.lstat(path.join(alternate, "agent/auth.json"))).isFile()).toBe(true);
		expect(await Bun.file(path.join(alternate, "agent/auth.json")).text()).toBe("fixture credential");
		expect(await fs.readdir(path.join(omp, "agent/skills"))).toEqual(["unsafe.txt"]);
		await expect(fs.lstat(trailcam)).rejects.toMatchObject({ code: "ENOENT" });
	},
);

test.skipIf(process.platform === "win32")(
	"manual import rejects an override that aliases a missing path inside OMP",
	async () => {
		await populate(omp, { "config.yml": "example: old" });
		await fs.symlink(omp, path.join(home, "alias"));
		const result = await piped(dryRun, "alias/missing");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("homes overlap");
		expect(await fs.readdir(omp)).toEqual(["config.yml"]);
	},
);
