import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { runUninstall } from "../../src/trailcam/uninstall";

let root: string;
let home: string;
let npm: string;
let calls: string;
let entry: string;
let output: string;
const now = new Date(2026, 11, 13, 9, 5);
const suffix = ".old-20261213-0905";

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trailcam-uninstall-")));
	home = path.join(root, "home");
	calls = path.join(root, "npm-calls");
	npm = path.join(root, "bin", "npm");
	fs.mkdirSync(path.dirname(npm), { recursive: true });
	fs.writeFileSync(npm, `#!/bin/sh\necho "$@" >> '${calls}'\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(root, "bin", "bun"), `#!/bin/sh\necho bun "$@" >> '${calls}'\n`, { mode: 0o755 });
	const modules = path.join(root, "prefix", "lib", "node_modules", "@thesiclab");
	entry = path.join(modules, "trailcam", "src", "cli.ts");
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(entry, "");
	fs.mkdirSync(path.join(modules, "essence"));
	for (const dir of [".trailcam/agent", ".trailcam-essence/default", "data/trailcam", ".omp", ".claude"])
		fs.mkdirSync(path.join(home, dir), { recursive: true });
	output = "";
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function run(answer: boolean, uid = 1000, PATH?: string) {
	let asked = 0;
	const result = runUninstall({
		yes: false,
		confirm: async () => {
			asked++;
			return answer;
		},
		entry,
		bun: path.join(root, "bin", "bun"),
		npm,
		env: { XDG_DATA_HOME: path.join(home, "data"), PATH },
		home,
		uid,
		now,
		write: text => {
			output += text;
		},
	});
	return result.then(status => ({ status, asked }));
}

const folders = () => [".trailcam", ".trailcam-essence", "data/trailcam"].map(dir => path.join(home, dir));

test("the plan lists what exists and N changes nothing", async () => {
	expect(await run(false)).toEqual({ status: 0, asked: 1 });
	expect(output).toBe(
		[
			"trailcam uninstall will:",
			`  move these folders aside (renamed to <folder>${suffix}, not deleted):`,
			...folders().map(folder => `    ${folder}`),
			"  then remove the package:",
			`    npm uninstall --global --prefix ${path.join(root, "prefix")} @thesiclab/trailcam @thesiclab/essence`,
			"It leaves alone: Bun, ~/.omp, ~/.claude, your project folders and lines in your shell profile.",
			"Nothing changed.",
			"",
		].join("\n"),
	);
	for (const folder of folders()) expect(fs.existsSync(folder)).toBe(true);
	expect(fs.existsSync(calls)).toBe(false);
});

test("y moves every folder aside and removes the package once", async () => {
	expect(await run(true)).toEqual({ status: 0, asked: 1 });
	for (const folder of folders()) {
		expect(fs.existsSync(folder)).toBe(false);
		expect(fs.existsSync(folder + suffix)).toBe(true);
	}
	expect(fs.existsSync(path.join(home, ".omp"))).toBe(true);
	expect(fs.existsSync(path.join(home, ".claude"))).toBe(true);
	expect(fs.readFileSync(calls, "utf8")).toBe(
		`uninstall --global --prefix ${path.join(root, "prefix")} @thesiclab/trailcam @thesiclab/essence\n`,
	);
	expect(output).toContain(
		`rm -rf ${folders()
			.map(folder => `'${folder}${suffix}'`)
			.join(" ")}\n`,
	);
	expect(output).toContain(`  mv '${path.join(home, ".trailcam")}${suffix}' '${path.join(home, ".trailcam")}'\n`);
	expect(output).toContain("  npm install --global @thesiclab/trailcam\n");
});

test("a symlink to outside the home is listed and nothing changes", async () => {
	const elsewhere = path.join(root, "elsewhere");
	fs.mkdirSync(elsewhere);
	fs.rmSync(path.join(home, ".trailcam-essence"), { recursive: true });
	fs.symlinkSync(elsewhere, path.join(home, ".trailcam-essence"));
	expect(await run(true)).toEqual({ status: 1, asked: 0 });
	expect(output).toContain(`  ${path.join(home, ".trailcam-essence")} -> ${elsewhere}\n`);
	expect(fs.existsSync(path.join(home, ".trailcam"))).toBe(true);
	expect(fs.existsSync(calls)).toBe(false);
});

test("root is refused before anything is read or asked", async () => {
	await expect(run(true, 0)).rejects.toThrow("not as root");
	expect(fs.existsSync(path.join(home, ".trailcam"))).toBe(true);
	expect(fs.existsSync(calls)).toBe(false);
});

test("every copy on PATH is listed and removed: the Bun copy and the npm copy", async () => {
	const bunGlobal = path.join(home, ".bun", "install", "global");
	const bunEntry = path.join(bunGlobal, "node_modules", "@thesiclab", "trailcam", "dist", "cli.js");
	fs.mkdirSync(path.dirname(bunEntry), { recursive: true });
	fs.writeFileSync(bunEntry, "", { mode: 0o755 });
	fs.writeFileSync(
		path.join(bunGlobal, "package.json"),
		JSON.stringify({ dependencies: { "@thesiclab/trailcam": "latest" } }),
	);
	const bunBin = path.join(home, ".bun", "bin");
	fs.mkdirSync(bunBin, { recursive: true });
	fs.symlinkSync(bunEntry, path.join(bunBin, "trailcam"));
	expect(await run(true, 1000, bunBin)).toEqual({ status: 0, asked: 1 });
	expect(output).toContain("  then remove all 2 copies:\n");
	expect(fs.readFileSync(calls, "utf8")).toBe(
		`uninstall --global --prefix ${path.join(root, "prefix")} @thesiclab/trailcam @thesiclab/essence\nbun remove --global @thesiclab/trailcam\n`,
	);
});
