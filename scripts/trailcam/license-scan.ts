import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { ReleaseExclusion } from "./release-inputs";

const EXAMPLE = "packages/coding-agent/examples/extensions/with-deps";
const SDK = "sdk/rust/omp-rpc";
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const REPORT = "docs/trailcam/licenses.md";
const NOTICES = "THIRD-PARTY-NOTICES";
const NOTICE_NAME = /^(licen[cs]es?|copying|copyright|notices?|unlicense)(?:$|[._-])/i;

type Ecosystem = "npm" | "Rust";
type Row = {
	ecosystem: Ecosystem;
	name: string;
	version: string;
	source: string;
	license?: string;
	dir?: string;
	problem?: string;
	noticeHint?: string;
	archiveNotices?: Map<string, File>;
	licenseFile?: string;
	evidence: string;
};
type Decision = Pick<Row, "ecosystem" | "name" | "version" | "source"> & { license: string; reason: string };
type Result = Row & { allowed: boolean; reason: string; held?: boolean };
type Hold = { ecosystem: Ecosystem; source: string; license: string; packages: string[]; recommendation: string };
type Manifest = { name: string; version: string; license?: unknown; licenses?: { type: string }[] };

function npmLicense(manifest: Manifest): string | undefined {
	const declared = licenseField(manifest.license);
	if (declared) return declared;
	// Old manifests can declare a single license in the deprecated object array.
	if (manifest.licenses?.length === 1) return licenseField(manifest.licenses[0].type);
}
type BunLock = {
	lockfileVersion: number;
	packages: Record<string, [string, string?, unknown?, string?]>;
	patchedDependencies?: Record<string, string>;
};
type Crate = { name: string; version: string; source?: string | null };
type CargoPackage = Crate & { license?: string | null; license_file?: string | null; manifest_path: string };
type CargoToml = {
	package?: {
		name: string;
		version: string | { workspace: true };
		license?: string | { workspace: true };
		"license-file"?: string;
	};
	workspace?: { members?: string[]; package?: { version: string; license?: string } };
};
type LicensePolicy = { allow: string[]; exceptions?: { crate: string; allow: string[] }[] };

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function toml<T>(file: string): Promise<T> {
	return Bun.TOML.parse(await Bun.file(file).text()) as T;
}

async function npmManifest(dir: string, name: string, version: string): Promise<Manifest | undefined> {
	try {
		const manifest: Manifest = await Bun.file(path.join(dir, "package.json")).json();
		if (manifest.name === name && manifest.version === version) return manifest;
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

async function names(dir: string): Promise<string[]> {
	try {
		return (await fs.readdir(dir)).sort();
	} catch (error) {
		if (!missing(error)) throw error;
		return [];
	}
}

function key(row: Pick<Row, "ecosystem" | "name" | "version" | "source">): string {
	return JSON.stringify([row.ecosystem, row.name, row.version, row.source]);
}

function licenseField(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

// The lock identifies a package, not whichever copy readdir happens to return first.
function combine(row: Row, other: Row): Row {
	if (row.problem) return row;
	if (other.problem) return other;
	if (row.license !== other.license) {
		return {
			...row,
			license: undefined,
			problem: "Conflicting declarations",
			evidence: `${row.evidence}: ${row.license ?? "undeclared"}; ${other.evidence}: ${other.license ?? "undeclared"}`,
		};
	}
	return !row.dir && other.dir ? other : row;
}

async function cachedArchive(
	row: Row,
	integrity: string,
	notices: boolean,
	fetchMissing: boolean,
): Promise<Row | undefined> {
	// npm's content-addressed cache can contain targets that Bun never unpacked.
	const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity);
	if (!match) return;
	const hash = Buffer.from(match[1], "base64").toString("hex");
	const cache = Bun.env.npm_config_cache || path.join(os.homedir(), ".npm");
	const file = Bun.file(
		path.join(cache, "_cacache/content-v2/sha512", hash.slice(0, 2), hash.slice(2, 4), hash.slice(4)),
	);
	let bytes: Uint8Array<ArrayBuffer>;
	let downloaded = false;
	try {
		bytes = await file.bytes();
	} catch (error) {
		if (!missing(error)) throw error;
		if (!fetchMissing) return;
		const url = `https://registry.npmjs.org/${row.name}/-/${path.basename(row.name)}-${row.version}.tgz`;
		const response = await fetch(url, { redirect: "error" });
		if (!response.ok) throw new Error(`Cannot fetch ${url}: HTTP ${response.status}`);
		bytes = new Uint8Array(await response.arrayBuffer());
		downloaded = true;
	}
	if (new Bun.CryptoHasher("sha512").update(bytes).digest("hex") !== hash) {
		throw new Error(`Cached tarball integrity mismatch: ${row.name}@${row.version}`);
	}
	if (downloaded) await Bun.write(file, bytes);
	const archive = new Bun.Archive(bytes);
	const manifests = await archive.files("*/package.json");
	if (manifests.size !== 1) return;
	const [manifestFile] = manifests.values();
	const manifest: Manifest = JSON.parse(await manifestFile.text());
	if (manifest.name !== row.name || manifest.version !== row.version) return;
	const archiveNotices = notices
		? await archive.files([
				"*/[Ll][Ii][Cc][Ee][Nn]*",
				"*/[Cc][Oo][Pp][Yy]*",
				"*/[Nn][Oo][Tt][Ii][Cc][Ee]*",
				"*/[Uu][Nn][Ll][Ii][Cc][Ee][Nn]*",
			])
		: undefined;
	return {
		...row,
		license: npmLicense(manifest),
		evidence: "lock integrity verified npm tarball",
		archiveNotices,
	};
}

async function scanNpm(root: string, notices: boolean, fetchMissing: boolean, verified: boolean): Promise<Row[]> {
	const cache =
		Bun.env.BUN_INSTALL_CACHE_DIR ||
		path.join(Bun.env.BUN_INSTALL || path.join(os.homedir(), ".bun"), "install/cache");
	const cacheListings = new Map<string, Promise<string[]>>();
	const packages = new Map<string, { row: Row; installed: Set<string>; canUseCache: boolean; integrity?: string }>();
	for (const project of ["", ".omp/tools"]) {
		const dir = path.join(root, project);
		const lock = Bun.JSON5.parse(await Bun.file(path.join(dir, "bun.lock")).text()) as BunLock;
		if (lock.lockfileVersion !== 1 && lock.lockfileVersion !== 2) {
			throw new Error(`Unsupported bun.lock version in ${dir}`);
		}
		for (const [slot, [resolution, tarball, , integrity]] of Object.entries(lock.packages)) {
			const match = /^((?:@[^/]+\/)?[^@/]+)@(.+)$/.exec(resolution);
			if (!match) throw new Error(`Unrecognized Bun resolution: ${resolution}`);
			const [, name, version] = match;
			if (version.startsWith("workspace:")) {
				const workspace = path.join(dir, version.slice("workspace:".length));
				const manifest: Manifest = await Bun.file(path.join(workspace, "package.json")).json();
				if (manifest.name !== name || !manifest.version)
					throw new Error(`Invalid workspace manifest: ${workspace}`);
				const row: Row = {
					ecosystem: "npm",
					name,
					version: manifest.version,
					source: `workspace:${path.relative(root, workspace)}`,
					license: licenseField(manifest.license),
					dir: workspace,
					evidence: "workspace package.json",
				};
				packages.set(key(row), { row, installed: new Set(), canUseCache: false });
				continue;
			}
			const patched = lock.patchedDependencies?.[resolution];
			const source = tarball || (patched ? `patch:${project ? `${project}/` : ""}${patched}` : "npm registry");
			const row: Row = { ecosystem: "npm", name, version, source, evidence: "package.json unavailable" };
			const id = key(row);
			let entry = packages.get(id);
			if (!entry) {
				entry = { row, installed: new Set(), canUseCache: !tarball && !patched, integrity };
				packages.set(id, entry);
			} else if (entry.integrity !== integrity) {
				entry.row.problem = "Conflicting lockfile integrity";
			}
			// A Bun lock slot is a chain of package names; a scope is part of its name.
			const chain = slot.match(/@[^/]+\/[^/]+|[^/]+/g) ?? [];
			entry.installed.add(path.join(dir, "node_modules", chain.join("/node_modules/")));
		}
	}
	const exampleDir = path.join(root, EXAMPLE);
	const exampleLock: {
		lockfileVersion: number;
		packages: Record<
			string,
			{ name?: string; version: string; license?: string; resolved?: string; integrity?: string }
		>;
	} = await Bun.file(path.join(exampleDir, "package-lock.json")).json();
	if (exampleLock.lockfileVersion !== 3) throw new Error("Unsupported example package-lock.json version");
	for (const [slot, pkg] of Object.entries(exampleLock.packages)) {
		if (!slot) continue;
		const name = pkg.name ?? slot.slice(slot.lastIndexOf("node_modules/") + "node_modules/".length);
		const registry = pkg.resolved?.startsWith("https://registry.npmjs.org/");
		const row: Row = {
			ecosystem: "npm",
			name,
			version: pkg.version,
			source: registry ? "npm registry" : (pkg.resolved ?? `example:${slot}`),
			license: licenseField(pkg.license),
			evidence: "example package-lock.json",
		};
		const id = key(row);
		const entry = packages.get(id);
		if (entry) {
			entry.installed.add(path.join(exampleDir, slot));
			if (entry.integrity !== pkg.integrity) entry.row.problem = "Conflicting lockfile integrity";
			if (row.license && !entry.row.problem) entry.row = entry.row.license ? combine(entry.row, row) : row;
		} else {
			packages.set(id, {
				row,
				installed: new Set([path.join(exampleDir, slot)]),
				canUseCache: !!registry,
				integrity: pkg.integrity,
			});
		}
	}
	const rows: Row[] = [];
	for (const { row, installed, canUseCache, integrity } of packages.values()) {
		if (row.dir || row.problem) {
			rows.push(row);
			continue;
		}
		// Snapshots use the publisher's bytes, never a machine-dependent installed
		// copy or a same-name/same-version directory from another registry.
		if (verified && canUseCache) {
			const archived = integrity && (await cachedArchive(row, integrity, notices, fetchMissing));
			if (!archived) throw new Error(`Missing verified archive: ${row.name}@${row.version}; use --fetch`);
			rows.push(row.license ? combine(archived, row) : archived);
			continue;
		}
		const { name, version } = row;
		let found = row.license ? row : undefined;
		const collect = async (dir: string, evidence: string) => {
			const manifest = await npmManifest(dir, name, version);
			if (!manifest) return;
			const next = { ...row, dir, license: npmLicense(manifest), evidence };
			found = found ? combine(found, next) : next;
		};
		for (const dir of installed) await collect(dir, "installed package.json");
		if (canUseCache) {
			const parent = path.join(cache, path.dirname(name));
			let listing = cacheListings.get(parent);
			if (!listing) {
				listing = names(parent);
				cacheListings.set(parent, listing);
			}
			// Bun hashes prerelease identifiers in cache directory names. Read the
			// manifest for identity rather than treating the encoded path as a version.
			const prefix = `${path.basename(name)}@${version.split(/[-+]/, 1)[0]}`;
			for (const file of await listing) {
				if (!file.startsWith(prefix) || !file.endsWith("@@@1")) continue;
				await collect(path.join(parent, file), "Bun cache package.json");
			}
			if (!found?.dir && !found?.problem && integrity) {
				const archived = await cachedArchive(row, integrity, notices, fetchMissing);
				if (archived) found = found ? combine(archived, found) : archived;
			}
		}
		rows.push(found ?? row);
	}
	return rows;
}

function crateId(pkg: Crate): string {
	const source = pkg.source === "sparse+https://index.crates.io/" ? CRATES_IO : pkg.source;
	return JSON.stringify([pkg.name, pkg.version, source ?? null]);
}

async function scanCargo(root: string, fetchMissing: boolean): Promise<{ rows: Row[]; errors: string[] }> {
	const errors: string[] = [];
	const rows = new Map<string, Row>();
	const registry = path.join(Bun.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "registry/src");
	// The sparse (old/new Cargo hash) and git index cache names for crates.io.
	const registryDirs = (await names(registry)).filter(name =>
		["index.crates.io-1949cf8c6b5b557f", "index.crates.io-6f17d22bba15001f", "github.com-1ecc6299db9ec823"].includes(
			name,
		),
	);
	for (const project of ["", SDK]) {
		const dir = path.join(root, project);
		const metadata = new Map<string, CargoPackage>();
		const local = new Map<string, CargoPackage>();
		const args = [
			"cargo",
			"metadata",
			"--locked",
			...(fetchMissing ? [] : ["--offline"]),
			"--all-features",
			"--format-version",
			"1",
		];
		try {
			const child = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (code !== 0) throw new Error(stderr.trim() || `exit ${code}`);
			const result = JSON.parse(stdout) as { packages: CargoPackage[] };
			for (const pkg of result.packages) metadata.set(crateId(pkg), pkg);
		} catch (error) {
			errors.push(`cargo metadata (${project || "."}): ${error instanceof Error ? error.message : String(error)}`);
		}
		const lock = await toml<{ version: number; package?: Crate[] }>(path.join(dir, "Cargo.lock"));
		if (lock.version !== 4) throw new Error(`Unsupported Cargo.lock version in ${dir}`);
		const manifest = await toml<CargoToml>(path.join(dir, "Cargo.toml"));
		const workspace = manifest.workspace?.package;
		for (const member of [...(manifest.workspace?.members ?? []), ...(manifest.package ? ["."] : [])]) {
			const file = path.join(dir, member, "Cargo.toml");
			const pkg = (await toml<CargoToml>(file)).package;
			if (!pkg) throw new Error(`Missing [package] in ${file}`);
			const version = typeof pkg.version === "string" ? pkg.version : workspace?.version;
			if (!version) throw new Error(`Missing version in ${file}`);
			const license = typeof pkg.license === "string" ? pkg.license : pkg.license ? workspace?.license : undefined;
			const record = {
				name: pkg.name,
				version,
				license,
				license_file: licenseField(pkg["license-file"]),
				manifest_path: file,
			};
			local.set(crateId(record), record);
		}
		for (const pkg of lock.package ?? []) {
			const id = crateId(pkg);
			let manifest = metadata.get(id);
			let evidence = "cargo metadata";
			let problem: string | undefined;
			if (!manifest) {
				manifest = local.get(id);
				evidence = "workspace Cargo.toml";
			}
			if (!manifest && pkg.source === CRATES_IO) {
				// Some lockfile entries are not selected even by --all-features.
				for (const sourceDir of registryDirs) {
					const file = path.join(registry, sourceDir, `${pkg.name}-${pkg.version}`, "Cargo.toml");
					try {
						const data = (await toml<CargoToml>(file)).package;
						if (data?.name !== pkg.name || data.version !== pkg.version) continue;
						const license = licenseField(data.license);
						if (
							manifest &&
							(manifest.license !== license || manifest.license_file !== licenseField(data["license-file"]))
						) {
							problem = "Conflicting declarations";
							evidence = `registry Cargo.toml: ${manifest.license ?? "undeclared"}; ${license ?? "undeclared"}`;
							break;
						}
						manifest = {
							...pkg,
							license,
							license_file: licenseField(data["license-file"]),
							manifest_path: file,
						};
						evidence = "registry Cargo.toml";
					} catch (error) {
						if (!missing(error)) throw error;
					}
				}
			}
			const dir = manifest ? path.dirname(manifest.manifest_path) : undefined;
			// A path package has no source in Cargo.lock. The same name/version in
			// the SDK lock can refer to a different directory than in the root lock.
			const row: Row = {
				ecosystem: "Rust",
				name: pkg.name,
				version: pkg.version,
				source:
					pkg.source ?? (dir ? `workspace:${path.relative(root, dir)}` : `workspace-unresolved:${project || "."}`),
				dir,
				problem,
				license: problem ? undefined : licenseField(manifest?.license),
				licenseFile: manifest?.license_file ?? undefined,
				evidence: manifest ? evidence : "Cargo manifest unavailable",
			};
			const identity = key(row);
			const prev = rows.get(identity);
			if (!prev || !prev.dir) rows.set(identity, row);
			else if (row.dir) rows.set(identity, combine(prev, row));
		}
	}
	return { rows: [...rows.values()], errors };
}

// Parse completely before trusting any OR branch; conjunction binds more tightly.
function permits(license: string, allow: Set<string>, cargo: boolean): boolean {
	const input = cargo ? license.replace(/(?<=[\w.+-])\s*\/\s*(?=[\w.+-])/g, " OR ") : license;
	const tokens = input.match(/[^\s()]+|[()]/g) ?? [];
	let index = 0;
	function identifier(): string {
		const token = tokens[index++];
		if (!token || !/^[\w.-]+\+?$/.test(token) || /^(AND|OR|WITH)$/.test(token))
			throw new Error("Invalid license identifier");
		return token;
	}
	function atom(): boolean {
		if (tokens[index] === "(") {
			++index;
			const allowed = expression("OR", () => expression("AND", atom));
			if (tokens[index++] !== ")") throw new Error("Missing closing parenthesis");
			return allowed;
		}
		let term = identifier();
		if (tokens[index] === "WITH") {
			++index;
			term += ` WITH ${identifier()}`;
		}
		return allow.has(term);
	}
	function expression(operator: "AND" | "OR", operand: () => boolean): boolean {
		let result = operand();
		while (tokens[index] === operator) {
			++index;
			const next = operand();
			result = operator === "AND" ? result && next : result || next;
		}
		return result;
	}
	try {
		return expression("OR", () => expression("AND", atom)) && index === tokens.length;
	} catch {
		return false;
	}
}

async function addNoticeEvidence(root: string, rows: Row[]): Promise<void> {
	const native = await Bun.file(path.join(root, "packages/natives/TRAILCAM-THIRD-PARTY-NOTICES.txt")).text();
	const cli = await Bun.file(path.join(root, "packages/coding-agent/THIRD-PARTY-NOTICES.txt")).text();
	const rust = new Map<string, Set<string>>();
	for (const block of native.split("\nLicense: ").slice(1)) {
		const match = /^[^\n]+\(([^()\n]+)\)\nUsed by:\n([\s\S]*?)\n\nFull license text:/u.exec(block);
		if (!match) continue;
		for (const [, name, version] of match[2].matchAll(/^- (\S+) (\S+)/gm)) {
			const id = `${name}@${version}`;
			let licenses = rust.get(id);
			if (!licenses) rust.set(id, (licenses = new Set()));
			licenses.add(match[1]);
		}
	}
	const npm = new Map<string, Set<string>>();
	for (const [, name, version, license] of cli.matchAll(/^- (\S+) (\S+) — ([^\n]+)$/gm)) {
		const id = `${name}@${version}`;
		if (!npm.has(id)) npm.set(id, new Set());
		npm.get(id)!.add(license);
	}
	for (const row of rows) {
		if (row.dir || row.license || row.problem) continue;
		const id = `${row.name}@${row.version}`;
		const licenses =
			row.source === CRATES_IO ? rust.get(id) : row.source === "npm registry" ? npm.get(id) : undefined;
		if (licenses) row.noticeHint = [...licenses].sort().join("; ");
	}
}

function evaluate(row: Row, policy: LicensePolicy, decisions: Map<string, Decision>): Result {
	const { license } = row;
	if (row.problem) return { ...row, allowed: false, reason: row.problem };
	if (!license) return { ...row, allowed: false, reason: "Unknown license" };
	const allowed = new Set(policy.allow);
	if (permits(license, allowed, row.ecosystem === "Rust")) return { ...row, allowed: true, reason: "Allow list" };
	if (row.ecosystem === "Rust" && row.source === CRATES_IO) {
		const exception = policy.exceptions?.find(item => item.crate === `${row.name}@${row.version}`);
		if (exception && permits(license, new Set([...allowed, ...exception.allow]), true)) {
			return { ...row, allowed: true, reason: "Exact-version deny.toml exception" };
		}
	}
	const decision = decisions.get(key(row));
	if (decision?.license === license) return { ...row, allowed: true, reason: decision.reason };
	return { ...row, allowed: false, reason: "Needs Dan’s decision" };
}

function displayLicense(row: Row): string {
	if (row.noticeHint) return `Unknown (upstream notices only: ${row.noticeHint})`;
	return row.license ?? (row.licenseFile ? `Unknown (license file: ${row.licenseFile})` : "Unknown");
}

function renderReport(rows: Result[], metadataFailed: boolean): string {
	const cell = (value: string) =>
		value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("|", "&#124;").replace(/\s+/g, " ");
	const lines = [
		"# Trailcam dependency licenses",
		"",
		"Generated by `bun scripts/trailcam/license-scan.ts --write`. See [scanner usage and policy](license-scan.md).",
		"",
	];
	if (metadataFailed)
		lines.push(
			"**Incomplete:** offline Cargo metadata failed. The gate blocks even if every cached declaration is allowed.",
			"",
		);
	for (const ecosystem of ["npm", "Rust"]) {
		const group = rows.filter(row => row.ecosystem === ecosystem);
		const flagged = group.filter(row => !row.allowed);
		const unresolved = flagged.filter(row => !row.license || row.problem).length;
		lines.push(
			`- ${ecosystem}: ${group.length} packages, ${flagged.length} flagged (${unresolved} unresolved; ${flagged.length - unresolved} known declarations outside policy).`,
		);
		const known = new Map<string, number>();
		for (const row of flagged)
			if (row.license && !row.problem) known.set(row.license, (known.get(row.license) ?? 0) + 1);
		if (known.size)
			lines.push(
				`  - Outside policy: ${[...known]
					.sort(([a], [b]) => a.localeCompare(b, "en"))
					.map(([license, count]) => `${cell(license)} (${count})`)
					.join(", ")}.`,
			);
	}
	const held = rows.filter(row => row.held);
	if (held.length) {
		lines.push(
			"",
			"**Releases stop until each distribution hold below is resolved.**",
			"",
			"| Package | Version | License | Recommendation (not approval) |",
			"| --- | --- | --- | --- |",
		);
		for (const row of held)
			lines.push(
				`| ${[row.name, row.version, displayLicense(row), row.reason.slice("Distribution hold: ".length)].map(cell).join(" | ")} |`,
			);
	}
	lines.push(
		"",
		"| Ecosystem | Package | Version | License | Status | Source and evidence |",
		"| --- | --- | --- | --- | --- | --- |",
	);
	for (const row of rows) {
		const columns = [
			row.ecosystem,
			row.name,
			row.version,
			displayLicense(row),
			row.allowed ? `allowed — ${row.reason}` : `flagged — ${row.reason}`,
			`${row.source}; ${row.ecosystem === "npm" && row.license && !row.problem ? "locked package declaration" : row.evidence}`,
		];
		lines.push(`| ${columns.map(cell).join(" | ")} |`);
	}
	return `${lines.join("\n")}\n`;
}

async function renderNotices(rows: Result[]): Promise<string> {
	const lines = [
		"Trailcam CLI — Third-Party Notices",
		"",
		"Inventory includes development and alternate-platform dependencies. See the product's existing component notices for vendored material and release-specific obligations.",
	];
	const texts = new Map<string, number>();
	for (const row of rows) {
		lines.push(
			"",
			"-------------------------------------------------------------------------------",
			`${row.ecosystem}: ${row.name} ${row.version} (${row.source})`,
			`Declared license: ${displayLicense(row)}`,
			`Policy: ${row.reason}`,
		);
		const files = new Set<string>();
		if (row.dir) {
			if (row.licenseFile) files.add(row.licenseFile);
			for (const file of await names(row.dir)) {
				if (NOTICE_NAME.test(file)) files.add(file);
			}
		}
		const notices = new Map<string, string>();
		const packageRoot = row.dir && files.size ? await fs.realpath(row.dir) : undefined;
		for (const file of files) {
			if (!row.dir || !packageRoot) break;
			const source = await fs.realpath(path.resolve(row.dir, file));
			const relative = path.relative(packageRoot, source);
			if (relative.split(path.sep)[0] === ".." || path.isAbsolute(relative))
				throw new Error(`License file outside package: ${row.name}`);
			if (!(await fs.stat(source)).isFile()) continue;
			notices.set(relative, (await Bun.file(source).text()).trimEnd());
		}
		for (const [file, content] of row.archiveNotices ?? []) {
			if (!NOTICE_NAME.test(path.basename(file))) continue;
			notices.set(path.basename(file), (await content.text()).trimEnd());
		}
		for (const filename of [...notices.keys()].sort()) {
			// Match the repository's LF checkout policy before deduplicating texts.
			const text = notices.get(filename)!.replaceAll("\r\n", "\n");
			let id = texts.get(text);
			if (!id) texts.set(text, (id = texts.size + 1));
			lines.push(`${filename}: text ${id}`);
		}
		if (!notices.size)
			lines.push("No package license/notice text collected; verify against the source before distribution.");
	}
	for (const [text, id] of texts) lines.push("", `--- Text ${id} ---`, text);
	return `${lines.join("\n")}\n`;
}

async function main(root: string): Promise<number> {
	const { values } = parseArgs({
		options: {
			report: { type: "boolean" },
			notices: { type: "boolean" },
			write: { type: "boolean" },
			check: { type: "boolean" },
			release: { type: "boolean" },
			fetch: { type: "boolean" },
		},
	});
	if ([values.report, values.notices, values.write, values.check, values.release].filter(Boolean).length > 1)
		throw new Error("Choose only one output mode");
	const snapshots = !!(values.write || values.check || values.release);
	const { licenses: policy } = await toml<{ licenses: LicensePolicy }>(path.join(root, "deny.toml"));
	const {
		decision,
		hold = [],
		excluded = [],
	} = await toml<{ decision: Decision[]; hold?: Hold[]; excluded?: ReleaseExclusion[] }>(
		path.join(root, "scripts/trailcam/license-decisions.toml"),
	);
	const decisions = new Map<string, Decision>();
	for (const entry of decision) {
		const id = key(entry);
		if (
			(entry.ecosystem !== "npm" && entry.ecosystem !== "Rust") ||
			!entry.name?.trim() ||
			!entry.version?.trim() ||
			!entry.source?.trim() ||
			!entry.license?.trim() ||
			!entry.reason?.trim() ||
			decisions.has(id)
		) {
			throw new Error(`Invalid or duplicate license decision: ${id}`);
		}
		decisions.set(id, entry);
	}
	for (const group of excluded) {
		for (const pkg of group.packages) {
			const at = pkg.lastIndexOf("@");
			const entry = {
				ecosystem: group.ecosystem,
				source: group.source,
				name: pkg.slice(0, at),
				version: pkg.slice(at + 1),
				license: group.license,
				reason: group.reason,
			};
			const id = key(entry);
			if (
				group.ecosystem !== "npm" ||
				at < 1 ||
				!entry.version ||
				!entry.license ||
				!entry.reason?.trim() ||
				decisions.has(id)
			)
				throw new Error(`Invalid or duplicate bundle exclusion: ${pkg}`);
			decisions.set(id, entry);
		}
	}
	const holds = new Map<string, string>();
	for (const entry of hold) {
		for (const pkg of entry.packages) {
			const id = JSON.stringify([entry.ecosystem, entry.source, pkg, entry.license]);
			if (!entry.recommendation?.trim() || holds.has(id)) throw new Error(`Invalid hold: ${id}`);
			holds.set(id, entry.recommendation);
		}
	}
	const [npm, cargo] = await Promise.all([
		scanNpm(root, snapshots || !!values.notices, !!values.fetch, snapshots),
		scanCargo(root, !!values.fetch),
	]);
	const rows = [...npm, ...cargo.rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
	if (values.report) await addNoticeEvidence(root, rows);
	const results = rows.map(row => {
		const result = evaluate(row, policy, decisions);
		const id = JSON.stringify([row.ecosystem, row.source, `${row.name}@${row.version}`, row.license ?? "Unknown"]);
		const recommendation = holds.get(id);
		if (recommendation && !row.problem && !result.allowed && (row.dir || row.archiveNotices || row.license)) {
			holds.delete(id);
			result.held = true;
			result.reason = `Distribution hold: ${recommendation}`;
		}
		return result;
	});
	const flagged = results.filter(row => !row.allowed);
	if (values.report) await Bun.write(path.join(root, REPORT), renderReport(results, cargo.errors.length !== 0));
	for (const error of cargo.errors) console.error(error);
	for (const row of flagged.slice(0, 20))
		console.error(`${row.ecosystem} ${row.name}@${row.version}: ${displayLicense(row)} — ${row.reason}`);
	console.log(
		`Scanned ${npm.length} npm packages and ${cargo.rows.length} Rust crates; ${flagged.length} flagged (${flagged.filter(row => !row.license).length} unknown).`,
	);
	if (snapshots) {
		if (cargo.errors.length) return 1;
		if (holds.size) throw new Error(`Stale holds: ${[...holds.keys()].join(", ")}`);
		for (const [file, content] of [
			[REPORT, renderReport(results, false)],
			[NOTICES, await renderNotices(results)],
		]) {
			const target = path.join(root, file);
			if (values.write) await Bun.write(target, content);
			else if ((await Bun.file(target).text()) !== content)
				throw new Error(`Stale ${file}; regenerate with --write`);
		}
		return flagged.some(row => !row.held || values.release) ? 1 : 0;
	}
	if (flagged.length || cargo.errors.length) return 1;
	if (values.notices) await Bun.write(path.join(root, NOTICES), await renderNotices(results));
	return 0;
}

try {
	process.exitCode = await main(process.cwd());
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 2;
}
