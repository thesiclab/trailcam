import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { checkBundleInputs, recordOrCheckBundle } from "./release-inputs";

const SOURCE = "registry+https://github.com/rust-lang/crates.io-index";
const entry = (name: string, version = "1.0.0") => [name, version] as const;
const consistent = { name: "regular", version: "1.0.0", source: SOURCE };
const uluru = { name: "uluru", version: "3.1.0", source: SOURCE };
const lock = (...crates: { name: string; version: string; source: string }[]) =>
	`version = 4\n${crates.map(crate => `[[package]]\nname = "${crate.name}"\nversion = "${crate.version}"\nsource = "${crate.source}"`).join("\n")}\n`;

async function fixture() {
	const root = await fs.mkdtemp(path.join(import.meta.dir, ".license-test-"));
	const write = (file: string, content: string) => Bun.write(path.join(root, file), content);
	const npm = (project: string, entries: Record<string, readonly [string, string]>) =>
		write(
			path.join(project, "bun.lock"),
			JSON.stringify({
				lockfileVersion: project === ".omp/tools" ? 2 : 1,
				packages: Object.fromEntries(
					Object.entries(entries).map(([slot, [name, version]]) => [
						slot,
						[`${name}@${version}`, "", {}, "sha512-fixture"],
					]),
				),
			}),
		);
	const manifest = (dir: string, name: string, license: string, version = "1.0.0") =>
		write(`${dir}/package.json`, JSON.stringify({ name, version, license }));
	const cargo = (exit: number) =>
		write(
			"bin/cargo",
			exit ? "#!/bin/sh\necho 'registry cache unavailable' >&2\nexit 1\n" : "#!/bin/sh\ncat metadata.json\n",
		);
	await Promise.all([
		npm("", {}),
		npm(".omp/tools", {}),
		write(
			"packages/coding-agent/examples/extensions/with-deps/package-lock.json",
			'{"lockfileVersion":3,"packages":{"":{}}}',
		),
		write("packages/coding-agent/THIRD-PARTY-NOTICES.txt", ""),
		write("packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt", ""),
		write("Cargo.toml", "[workspace]\nmembers = []\n"),
		write("sdk/rust/omp-rpc/Cargo.toml", "[workspace]\nmembers = []\n"),
		write("Cargo.lock", lock()),
		write("sdk/rust/omp-rpc/Cargo.lock", lock()),
		write("metadata.json", '{"packages":[]}'),
		write("sdk/rust/omp-rpc/metadata.json", '{"packages":[]}'),
		write(
			"deny.toml",
			'[licenses]\nallow = ["MIT", "Apache-2.0", "Apache-2.0 WITH LLVM-exception"]\nexceptions = [{crate = "uluru@3.1.0", allow = ["MPL-2.0"]}]\n',
		),
		write("scripts/trailcam/license-decisions.toml", "decision = []\n"),
		cargo(0),
	]);
	await fs.chmod(path.join(root, "bin/cargo"), 0o755);
	return {
		root,
		write,
		npm,
		manifest,
		cargo,
		async run(...args: string[]) {
			const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "license-scan.ts"), ...args], {
				cwd: root,
				env: {
					...process.env,
					PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
					BUN_INSTALL_CACHE_DIR: path.join(root, "bun-cache"),
					npm_config_cache: path.join(root, "npm-cache"),
					CARGO_HOME: path.join(root, "cargo-cache"),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, stderr };
		},
		dispose: () => fs.rm(root, { recursive: true, force: true }),
	};
}

const offlineTest = test.skipIf(process.platform === "win32");

test("the Trailcam native notice credits the locked Candle and zip releases under applicable licenses", async () => {
	const root = path.resolve(import.meta.dir, "../..");
	const [lockfile, notice] = await Promise.all([
		Bun.file(path.join(root, "Cargo.lock")).text(),
		Bun.file(path.join(root, "packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt")).text(),
	]);
	const { package: crates } = Bun.TOML.parse(lockfile) as { package: { name: string; version: string }[] };
	const credits = [...notice.matchAll(/^License: [^\n]+ \(([^\n]+)\)\nUsed by:\n((?:- [^\n]+\n)+)/gm)].flatMap(
		([, license, packages]) =>
			[...packages.matchAll(/^- (\S+) (\S+)/gm)].map(([, name, version]) => ({ license, name, version })),
	);
	const licenses = {
		"candle-core": "Apache-2.0",
		"candle-metal-kernels": "Apache-2.0",
		"candle-nn": "Apache-2.0",
		zip: "MIT",
	};
	for (const [name, license] of Object.entries(licenses)) {
		const expected = crates.filter(crate => crate.name === name).map(({ version }) => ({ license, name, version }));
		expect(credits.filter(credit => credit.name === name)).toEqual(expected);
	}
});

offlineTest("adding a lock-only crate invalidates both committed license snapshots", async () => {
	const f = await fixture();
	try {
		expect(await f.run("--write")).toEqual({ code: 0, stderr: "" });
		const reportFile = path.join(f.root, "docs/trailcam/licenses.md");
		const noticeFile = path.join(f.root, "THIRD-PARTY-NOTICES");
		const oldNotices = await Bun.file(noticeFile).text();
		await f.write("Cargo.lock", lock(consistent));
		const crate = "cargo-cache/registry/src/index.crates.io-1949cf8c6b5b557f/regular-1.0.0";
		await f.write(`${crate}/Cargo.toml`, '[package]\nname = "regular"\nversion = "1.0.0"\nlicense = "MIT"\n');
		await f.write(`${crate}/LICENSE`, "Regular crate attribution");

		expect((await f.run("--check")).stderr).toContain("Stale docs/trailcam/licenses.md");
		expect(await f.run("--write")).toEqual({ code: 0, stderr: "" });
		expect(await Bun.file(reportFile).text()).toContain("| Rust | regular | 1.0.0 | MIT | allowed");
		const newNotices = await Bun.file(noticeFile).text();
		expect(newNotices).toContain(`Rust: regular 1.0.0 (${SOURCE})`);
		expect(newNotices).toContain("Regular crate attribution");
		await f.write("THIRD-PARTY-NOTICES", oldNotices);
		expect((await f.run("--check")).stderr).toContain("Stale THIRD-PARTY-NOTICES");
		await f.write("THIRD-PARTY-NOTICES", newNotices);
		expect(await f.run("--check")).toEqual({ code: 0, stderr: "" });
	} finally {
		await f.dispose();
	}
});

offlineTest("release notices cover nested npm, alternate targets, and lock-only Rust crates", async () => {
	const f = await fixture();
	try {
		const nested = "node_modules/@scope/parent/node_modules/@scope/child";
		const cached = ".omp/tools";
		const sdk = "sdk/rust/omp-rpc";
		await Promise.all([
			f.npm("", { "@scope/parent": entry("@scope/parent"), "@scope/parent/@scope/child": entry("@scope/child") }),
			f.npm(cached, { "@scope/platform": entry("@scope/platform") }),
			f.manifest("node_modules/@scope/parent", "@scope/parent", "GPL-3.0-only OR (MIT AND Apache-2.0)"),
			f.manifest(nested, "@scope/child", "MIT"),
			f.write(`${nested}/NOTICE`, "Nested author attribution\n"),
			f.manifest("bun-cache/@scope/platform@1.0.0@@@1", "@scope/platform", "MIT"),
			f.write("bun-cache/@scope/platform@1.0.0@@@1/LICENSE.md", "Alternate-platform copyright\n"),
			f.write("Cargo.lock", lock(consistent)),
			f.write(`${sdk}/Cargo.lock`, lock(uluru)),
			f.write(
				"cargo-cache/registry/src/index.crates.io-1949cf8c6b5b557f/regular-1.0.0/Cargo.toml",
				'[package]\nname = "regular"\nversion = "1.0.0"\nlicense = "MIT/Apache-2.0"\n',
			),
			f.write("cargo-cache/registry/src/index.crates.io-1949cf8c6b5b557f/regular-1.0.0/COPYING", "Rust copyright\n"),
			f.write(
				`${sdk}/metadata.json`,
				JSON.stringify({
					packages: [
						{
							...uluru,
							source: "sparse+https://index.crates.io/",
							license: "MPL-2.0",
							manifest_path: path.join(f.root, "uluru/Cargo.toml"),
						},
					],
				}),
			),
			f.write("uluru/LICENSE", "Scoped MPL text\n"),
		]);
		const result = await f.run("--notices");
		expect(result).toEqual({ code: 0, stderr: "" });
		const notices = await Bun.file(path.join(f.root, "THIRD-PARTY-NOTICES")).text();
		for (const text of [
			"Nested author attribution",
			"Alternate-platform copyright",
			"Rust copyright",
			"Scoped MPL text",
		]) {
			expect(notices).toContain(text);
		}
	} finally {
		await f.dispose();
	}
});

offlineTest("an AND obligation, unapproved WITH exception, or malformed alternative blocks release", async () => {
	const f = await fixture();
	try {
		await Promise.all([
			f.npm(".omp/tools", { mixed: entry("mixed"), exception: entry("exception"), malformed: entry("malformed") }),
			f.manifest(".omp/tools/node_modules/mixed", "mixed", "MIT AND (Apache-2.0 OR GPL-3.0-only) AND MPL-2.0"),
			f.manifest(".omp/tools/node_modules/exception", "exception", "Apache-2.0 WITH OpenSSL-exception"),
			f.manifest(".omp/tools/node_modules/malformed", "malformed", "MIT OR ("),
		]);
		const result = await f.run("--notices");
		expect(result.code).toBe(1);
		for (const name of ["mixed", "exception", "malformed"]) expect(result.stderr).toContain(`${name}@1.0.0`);
		expect(await Bun.file(path.join(f.root, "THIRD-PARTY-NOTICES")).exists()).toBe(false);
	} finally {
		await f.dispose();
	}
});

offlineTest("upstream notices and nearby versions cannot pass the strict gate", async () => {
	const f = await fixture();
	try {
		await Promise.all([
			f.npm("", { proof: entry("proof"), unknown: entry("unknown") }),
			f.manifest("node_modules/unknown", "unknown", "MIT", "1.0.1"),
			f.write("packages/coding-agent/THIRD-PARTY-NOTICES.txt", "- proof 1.0.0 — MIT\n"),
			f.write("Cargo.lock", lock(consistent)),
			f.write(
				"packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt",
				"\nLicense: MIT License (MIT)\nUsed by:\n- regular 1.0.0\n\nFull license text:\n",
			),
		]);
		const checked = await f.run();
		expect(checked.code).toBe(1);
		for (const name of ["proof", "unknown", "regular"]) expect(checked.stderr).toContain(`${name}@1.0.0: Unknown`);
		expect((await f.run("--report")).code).toBe(1);
		const report = await Bun.file(path.join(f.root, "docs/trailcam/licenses.md")).text();
		expect(report).toMatch(/\| proof \| 1\.0\.0 \| Unknown \(upstream notices only: MIT\) \| flagged/);
		expect(report).toMatch(/\| regular \| 1\.0\.0 \| Unknown \(upstream notices only: MIT\) \| flagged/);
		expect(report).toMatch(/\| unknown \| 1\.0\.0 \| Unknown \| flagged/);
	} finally {
		await f.dispose();
	}
});

offlineTest("a written decision approves only the named source, version and declaration", async () => {
	const f = await fixture();
	try {
		await Promise.all([
			f.npm("", { custom: entry("custom") }),
			f.manifest("node_modules/custom", "custom", "LicenseRef-Reviewed"),
			f.write(
				"scripts/trailcam/license-decisions.toml",
				'[[decision]]\necosystem = "npm"\nname = "custom"\nversion = "1.0.0"\nsource = "npm registry"\nlicense = "LicenseRef-Reviewed"\nreason = "Reviewed terms for this version."\n',
			),
		]);
		expect((await f.run()).code).toBe(0);
		await f.manifest("node_modules/custom", "custom", "LicenseRef-Different");
		expect((await f.run()).code).toBe(1);
		await Promise.all([
			f.npm("", { custom: entry("custom", "1.1.0") }),
			f.manifest("node_modules/custom", "custom", "LicenseRef-Reviewed", "1.1.0"),
		]);
		expect((await f.run()).code).toBe(1);
	} finally {
		await f.dispose();
	}
});

offlineTest("failed Cargo metadata is not a clean scan even if manifests supply all licenses", async () => {
	const f = await fixture();
	try {
		await f.cargo(1);
		const result = await f.run();
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("registry cache unavailable");
	} finally {
		await f.dispose();
	}
});

offlineTest("hashed prerelease directories join by manifest; conflicting exact copies never pass", async () => {
	const f = await fixture();
	try {
		const ver = "2.0.0-beta.3";
		await f.npm("", { "@scope/core": entry("@scope/core", ver) });
		await f.manifest("bun-cache/@scope/core@2.0.0-bad@@@1", "@scope/core", "GPL-3.0-only", "2.0.0-beta.2");
		await f.manifest("bun-cache/@scope/core@2.0.0-digest@@@1", "@scope/core", "MIT", ver);
		expect((await f.run()).code).toBe(0);
		await f.manifest("node_modules/@scope/core", "@scope/core", "MPL-2.0", ver);
		const result = await f.run("--report");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Conflicting declarations");
		const report = await Bun.file(path.join(f.root, "docs/trailcam/licenses.md")).text();
		expect(report).toContain("installed package.json: MPL-2.0; Bun cache package.json: MIT");
	} finally {
		await f.dispose();
	}
});

offlineTest("same-version Rust path packages in independent locks keep their own declarations", async () => {
	const f = await fixture();
	try {
		const sdk = "sdk/rust/omp-rpc";
		for (const [prefix, license] of [
			["", "MIT"],
			[`${sdk}/`, "GPL-3.0-only"],
		]) {
			await f.write(`${prefix}Cargo.lock`, 'version = 4\n[[package]]\nname = "example"\nversion = "1.0.0"\n');
			await f.write(
				`${prefix}metadata.json`,
				JSON.stringify({
					packages: [
						{
							name: "example",
							version: "1.0.0",
							source: null,
							license,
							manifest_path: path.join(f.root, prefix, "example/Cargo.toml"),
						},
					],
				}),
			);
		}
		expect((await f.run("--report")).code).toBe(1);
		const report = await Bun.file(path.join(f.root, "docs/trailcam/licenses.md")).text();
		expect(report).toMatch(/example \| 1\.0\.0 \| MIT \| allowed .*?workspace:example;/);
		expect(report).toMatch(/example \| 1\.0\.0 \| GPL-3.0-only \| flagged .*?workspace:sdk\/rust\/omp-rpc\/example;/);
	} finally {
		await f.dispose();
	}
});

offlineTest(
	"an integrity-matched offline npm tarball supplies the license and notice, not a nearby version",
	async () => {
		const f = await fixture();
		try {
			const bytes = await new Bun.Archive(
				{
					"package/package.json": JSON.stringify({ name: "cached", version: "1.0.0", license: "MIT" }),
					"package/LICENSE": "Cached package attribution",
				},
				{ compress: "gzip" },
			).bytes();
			const hash = new Bun.CryptoHasher("sha512").update(bytes).digest();
			const hex = hash.toString("hex");
			const tar = path.join(
				f.root,
				"npm-cache/_cacache/content-v2/sha512",
				hex.slice(0, 2),
				hex.slice(2, 4),
				hex.slice(4),
			);
			await Bun.write(tar, bytes);
			const locked = (version: string) =>
				f.write(
					"bun.lock",
					JSON.stringify({
						lockfileVersion: 1,
						packages: { cached: [`cached@${version}`, "", {}, `sha512-${hash.toString("base64")}`] },
					}),
				);
			await locked("1.0.0");
			expect((await f.run("--notices")).code).toBe(0);
			expect(await Bun.file(path.join(f.root, "THIRD-PARTY-NOTICES")).text()).toContain(
				"Cached package attribution",
			);
			await locked("1.0.1");
			expect((await f.run()).code).toBe(1);
			await Bun.write(tar, "damaged cache");
			expect((await f.run()).code).toBe(2);
		} finally {
			await f.dispose();
		}
	},
);

offlineTest("divergent copies of a lock-only crate block the gate", async () => {
	const f = await fixture();
	try {
		await f.write("Cargo.lock", lock(consistent));
		for (const [cache, license] of [
			["index.crates.io-1949cf8c6b5b557f", "MIT"],
			["github.com-1ecc6299db9ec823", "MPL-2.0"],
		]) {
			await f.write(
				`cargo-cache/registry/src/${cache}/regular-1.0.0/Cargo.toml`,
				`[package]\nname = "regular"\nversion = "1.0.0"\nlicense = "${license}"\n`,
			);
		}
		expect((await f.run("--report")).code).toBe(1);
		const report = await Bun.file(path.join(f.root, "docs/trailcam/licenses.md")).text();
		expect(report).toContain("1 unresolved; 0 known declarations outside policy");
		expect(report).toContain("flagged — Conflicting declarations");
	} finally {
		await f.dispose();
	}
});

offlineTest("a license-file through an external directory cannot be published", async () => {
	const f = await fixture();
	try {
		await f.write("Cargo.lock", lock(consistent));
		await f.write(
			"metadata.json",
			JSON.stringify({
				packages: [
					{
						...consistent,
						license: "MIT",
						license_file: "texts/LICENSE",
						manifest_path: path.join(f.root, "regular/Cargo.toml"),
					},
				],
			}),
		);
		await f.write("outside/LICENSE", "unrelated text");
		await fs.mkdir(path.join(f.root, "regular"));
		await fs.symlink(path.join(f.root, "outside"), path.join(f.root, "regular/texts"));
		const result = await f.run("--notices");
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("License file outside package");
		expect(await Bun.file(path.join(f.root, "THIRD-PARTY-NOTICES")).exists()).toBe(false);
	} finally {
		await f.dispose();
	}
});

offlineTest("a recorded hold passes CI but cannot ship, and stale notices fail CI", async () => {
	const f = await fixture();
	try {
		await f.write("Cargo.lock", lock(consistent));
		const pkg = {
			...consistent,
			license: "GPL-3.0-only",
			manifest_path: path.join(f.root, "regular/Cargo.toml"),
		};
		await f.write("metadata.json", JSON.stringify({ packages: [pkg] }));
		await f.write("regular/LICENSE", "Copyright notice\r\nAttribution v1");
		expect((await f.run("--write")).code).toBe(1);
		expect((await f.run("--check")).code).toBe(1);
		await f.write(
			"scripts/trailcam/license-decisions.toml",
			`decision = []\n[[hold]]\necosystem="Rust"\nsource="${SOURCE}"\nlicense="GPL-3.0-only"\npackages=["regular@1.0.0"]\nrecommendation="Replace before shipping."\n`,
		);
		expect((await f.run("--write")).code).toBe(0);
		expect(await Bun.file(path.join(f.root, "THIRD-PARTY-NOTICES")).text()).toContain(
			"Copyright notice\nAttribution v1",
		);
		expect((await f.run("--check")).code).toBe(0);
		expect((await f.run("--release")).code).toBe(1);
		await f.write("regular/LICENSE", "Attribution v2");
		expect((await f.run("--check")).stderr).toContain("Stale THIRD-PARTY-NOTICES");
		await f.write("metadata.json", JSON.stringify({ packages: [{ ...pkg, license: "AGPL-3.0-only" }] }));
		expect((await f.run("--write")).stderr).toContain("Stale holds");
	} finally {
		await f.dispose();
	}
});

offlineTest("code from an excluded dependency cannot enter a release through an npm alias", async () => {
	const f = await fixture();
	try {
		const dir = "node_modules/terminal-alias";
		await f.manifest(dir, "terminal-tool", "GPL-3.0-only");
		await f.write(`${dir}/index.js`, "export const message = 'Included from terminal-tool';");
		await f.write("main.js", "import {message} from 'terminal-alias'; console.log(message);");
		const build = await Bun.build({ entrypoints: [path.join(f.root, "main.js")], metafile: true });
		await expect(
			checkBundleInputs(
				build.metafile!,
				[
					{
						ecosystem: "npm",
						source: "npm registry",
						license: "GPL-3.0-only",
						packages: ["terminal-tool@1.0.0"],
						reason: "Test-only tool.",
					},
				],
				process.cwd(),
			),
		).rejects.toThrow("Release includes excluded dependency terminal-tool@1.0.0");
	} finally {
		await f.dispose();
	}
});

offlineTest("a prebuilt payload with an added native binary cannot reuse an earlier license check", async () => {
	const f = await fixture();
	try {
		await f.write("cli.js", "console.log('build output')");
		await recordOrCheckBundle(f.root, "record");
		await f.write("unexpected.node", "additional native payload");
		await expect(recordOrCheckBundle(f.root, "check")).rejects.toThrow("stale license receipt");
	} finally {
		await f.dispose();
	}
});
