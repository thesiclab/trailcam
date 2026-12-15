import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { duplicateInstallReport, findTrailcamInstalls } from "../../src/trailcam/installs";
import { runTrailcamUpdate } from "../../src/trailcam/update";
import { TRAILCAM_VERSION } from "../../src/trailcam/version";

let root: string;
let home: string;
let bunBin: string;
let npmPrefix: string;
let bunEntry: string;
let npmEntry: string;

/** A global copy: the package's cli.js plus the manager's `trailcam` link to it. */
function copy(modules: string, bin: string): string {
	const entry = path.join(modules, "@thesiclab", "trailcam", "dist", "cli.js");
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(entry, "", { mode: 0o755 });
	fs.mkdirSync(bin, { recursive: true });
	fs.symlinkSync(entry, path.join(bin, "trailcam"));
	return entry;
}

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trailcam-update-")));
	home = path.join(root, "home");
	bunBin = path.join(home, ".bun", "bin");
	npmPrefix = path.join(home, ".npm-global");
	bunEntry = copy(path.join(home, ".bun", "install", "global", "node_modules"), bunBin);
	npmEntry = copy(path.join(npmPrefix, "lib", "node_modules"), path.join(npmPrefix, "bin"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

async function update(entry: string, PATH: string, channel: Partial<Parameters<typeof runTrailcamUpdate>[0]> = {}) {
	const spawned: string[][] = [];
	let output = "";
	const status = await runTrailcamUpdate({
		force: false,
		rc: false,
		nightly: false,
		entry,
		bun: "/usr/bin/bun",
		npm: "/usr/bin/npm",
		env: { PATH },
		home,
		write: text => {
			output += text;
		},
		spawn: async argv => {
			spawned.push(argv);
			return 0;
		},
		...channel,
	});
	return { status, spawned, output };
}

const rcUrl = "https://github.com/thesiclab/trailcam/releases/download/v9.0.0-rc.2/trailcam-9.0.0.tgz";
const candidate = (version: string, assetVersion = version.split("-rc.")[0]) => ({
	tag_name: `v${version}`,
	prerelease: true,
	draft: false,
	assets: [{ name: `trailcam-${assetVersion}.tgz` }],
});
const namedRc = async (url: string) => {
	expect(url).toEndWith("/releases/tags/v9.0.0-rc.2");
	return Response.json(candidate("9.0.0-rc.2"));
};

test("a Bun copy updates with Bun on every channel, then runs trailcam --version", async () => {
	const stable = await update(bunEntry, bunBin);
	expect(stable.status).toBe(0);
	expect(stable.spawned).toEqual([
		[
			"/usr/bin/bun",
			"add",
			"--global",
			"--no-cache",
			"--registry=https://registry.npmjs.org",
			"@thesiclab/trailcam@latest",
		],
		[path.join(bunBin, "trailcam"), "--version"],
	]);
	expect(stable.output).toContain(`Updating the Bun copy at ${path.join(bunBin, "trailcam")} to the latest release:`);

	const rc = await update(bunEntry, bunBin, { rc: true, rcVersion: "9.0.0-rc.2", request: namedRc });
	expect(rc.spawned[0]).toEqual(["/usr/bin/bun", "add", "--global", "--no-cache", rcUrl]);
	const nightly = await update(bunEntry, bunBin, { nightly: true });
	expect(nightly.spawned[0].at(-1)).toBe(
		"https://github.com/thesiclab/trailcam/releases/download/nightly/trailcam-nightly.tgz",
	);
	const pinned = await update(bunEntry, bunBin, { version: "1.3.3" });
	expect(pinned.spawned[0].at(-1)).toBe("@thesiclab/trailcam@1.3.3");
});

test("an npm copy updates its own prefix with npm and allows the remote tarball npm 12 refuses", async () => {
	const result = await update(npmEntry, path.join(npmPrefix, "bin"), {
		rc: true,
		rcVersion: "v9.0.0-rc.2",
		request: namedRc,
	});
	expect(result.spawned[0]).toEqual([
		"/usr/bin/npm",
		"install",
		"--global",
		"--prefix",
		npmPrefix,
		rcUrl,
		"--allow-remote=all",
	]);
});

test("a copy that is not first on PATH is refused, with the reason and the command to remove it", async () => {
	const result = await update(npmEntry, `${bunBin}:${path.join(npmPrefix, "bin")}`);
	expect(result).toMatchObject({ status: 1, spawned: [] });
	expect(result.output).toContain(`trailcam runs ${path.join(bunBin, "trailcam")} (Bun)`);
	expect(result.output).toContain(`npm rm -g --prefix ${npmPrefix} @thesiclab/trailcam`);
});

test("the copy first on PATH updates and the other copy is named with its removal command", async () => {
	const result = await update(bunEntry, `${bunBin}:${path.join(npmPrefix, "bin")}`);
	expect(result.status).toBe(0);
	expect(result.output).toContain("Trailcam is installed 2 times.");
	expect(result.spawned[0][0]).toBe("/usr/bin/bun");
});

test("--rc finds the newest release candidate and refuses one that is not newer than the running copy", async () => {
	const releases =
		(...versions: string[]) =>
		async () =>
			Response.json(versions.map(version => candidate(version)));
	const newest = await update(bunEntry, bunBin, {
		rc: true,
		request: releases("9.0.0-rc.1", "9.0.0", "9.0.0-rc.2", "8.9.9-rc.7"),
	});
	expect(newest.spawned[0].at(-1)).toBe(rcUrl);
	const old = await update(bunEntry, bunBin, { rc: true, request: releases("0.0.1-rc.1") });
	expect(old).toMatchObject({ status: 0, spawned: [] });
	expect(old.output).toContain(`You run Trailcam ${TRAILCAM_VERSION}`);
});

test("an RC can replace another build with the same final version", async () => {
	const tag = `${TRAILCAM_VERSION}-rc.2`;
	const result = await update(bunEntry, bunBin, { rc: true, request: async () => Response.json([candidate(tag)]) });
	expect(result.spawned[0].at(-1)).toEndWith(`/v${tag}/trailcam-${TRAILCAM_VERSION}.tgz`);
});

test("a pinned legacy RC still installs its RC-version tarball", async () => {
	const tag = "9.0.0-rc.1";
	const result = await update(bunEntry, bunBin, {
		version: tag,
		request: async () => Response.json(candidate(tag, tag)),
	});
	expect(result.spawned[0].at(-1)).toEndWith(`/v${tag}/trailcam-${tag}.tgz`);
});

test("channels conflict and a stray argument without --rc are errors", async () => {
	await expect(update(bunEntry, bunBin, { rc: true, nightly: true })).rejects.toThrow("Pick one");
	await expect(update(bunEntry, bunBin, { rcVersion: "1.2.3" })).rejects.toThrow("Unexpected argument");
});

test("one copy on PATH twice through a symlinked directory is one copy", () => {
	const alias = path.join(root, "alias-bin");
	fs.symlinkSync(bunBin, alias);
	const installs = findTrailcamInstalls({ PATH: `${bunBin}:${alias}` }, home);
	expect(installs).toHaveLength(1);
	expect(duplicateInstallReport(installs)).toBeUndefined();
});
