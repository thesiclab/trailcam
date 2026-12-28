import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { LEAF_TARGETS } from "../../../packages/natives/scripts/gen-npm-packages";
import { VERSION_STAMP_MAGIC, VERSION_STAMP_SIZE } from "../../../packages/natives/native/version-sentinel.js";
import { NATIVES_PACKAGE, packNatives } from "../pack-natives";

const version = "7.8.9";
let dir: string;
let tarballs: string[];

const read = (tarball: string, file: string) => $`tar -xOzf ${tarball} package/${file}`.quiet();
const files = async (tarball: string) => (await $`tar -tzf ${tarball}`.quiet().text()).trim().split("\n");

beforeAll(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "pack-natives-"));
	const addon = Buffer.alloc(VERSION_STAMP_SIZE + 8);
	addon.write(VERSION_STAMP_MAGIC, 4, "latin1");
	for (const { tag } of LEAF_TARGETS) await Bun.write(path.join(dir, `natives-${tag}/pi_natives.${tag}.node`), addon);
	tarballs = await packNatives(dir, path.join(dir, "out"), version);
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

// A regression here publishes a package that installs without its addon, or
// with one the loader refuses.
test("each platform package holds only its own addon, stamped with the packed version", async () => {
	for (const [index, { tag, os: platform, cpu }] of LEAF_TARGETS.entries()) {
		const manifest = await read(tarballs[index], "package.json").json();
		expect(manifest).toMatchObject({ name: `${NATIVES_PACKAGE}-${tag}`, version, os: [platform], cpu: [cpu] });
		expect((await files(tarballs[index])).filter(file => file.endsWith(".node"))).toEqual([
			`package/pi_natives.${tag}.node`,
		]);
		const addon = Buffer.from(await read(tarballs[index], `pi_natives.${tag}.node`).arrayBuffer());
		expect(addon.includes(`${VERSION_STAMP_MAGIC}${version}\0`)).toBe(true);
	}
});

test("the main package installs our platform packages under the names its loader looks for", async () => {
	const main = tarballs.at(-1)!;
	const manifest = await read(main, "package.json").json();
	expect(manifest).toMatchObject({ name: NATIVES_PACKAGE, version });
	expect(manifest.optionalDependencies).toEqual(
		Object.fromEntries(
			LEAF_TARGETS.map(({ tag }) => [`@oh-my-pi/pi-natives-${tag}`, `npm:${NATIVES_PACKAGE}-${tag}@${version}`]),
		),
	);
	expect(JSON.stringify(manifest)).not.toContain("catalog:");
	const packed = await files(main);
	expect(packed).toContain("package/native/loader-state.js");
	expect(packed).toContain("package/LICENSE");
	expect(packed).toContain("package/TRAILCAM-THIRD-PARTY-NOTICES.txt");
	expect(packed.some(file => file.endsWith(".node"))).toBe(false);
});
