import * as fs from "node:fs/promises";
import * as path from "node:path";

export type ReleaseExclusion = {
	ecosystem: "npm";
	source: string;
	packages: string[];
	license: string;
	reason: string;
};
const policyFile = path.join(import.meta.dir, "license-decisions.toml");
const receipt = ".trailcam-license-receipt";
export const bundleFiles =
	/^(?:cli\.js|docs-index\.generated\.txt|trailcam-docs\.generated\.txt|CHANGELOG-[^/]+\.md|[^/]+\.node|[^/]+\.json-[^/]+\.zst)$/;

/** Reject code in the output, not build-time dependencies loaded by the bundler. */
export async function checkBundleInputs(
	meta: Bun.BuildMetafile,
	excluded: ReleaseExclusion[],
	cwd: string,
): Promise<void> {
	const packages = new Set(excluded.flatMap(group => group.packages));
	const seen = new Set<string>();
	for (const output of Object.values(meta.outputs)) {
		for (const [input, contribution] of Object.entries(output.inputs)) {
			if (!contribution.bytesInOutput) continue;
			const file = path.resolve(cwd, input).split(path.sep).join("/");
			const marker = "/node_modules/";
			const start = file.lastIndexOf(marker);
			if (start < 0) continue;
			const name = /^(?:@[^/]+\/)?[^/]+/.exec(file.slice(start + marker.length))?.[0];
			if (!name) continue;
			const dir = file.slice(0, start + marker.length) + name;
			if (seen.has(dir)) continue;
			seen.add(dir);
			const manifest = await Bun.file(path.join(dir, "package.json")).json();
			if (packages.has(`${manifest.name}@${manifest.version}`))
				throw new Error(`Release includes excluded dependency ${manifest.name}@${manifest.version}: ${input}`);
		}
	}
}

/** Used by the CLI bundle and its nested dashboard and relay builds. Other builds are unchanged. */
export async function buildWithLicenseCheck(options: Bun.BuildConfig): Promise<Bun.BuildOutput> {
	if (process.env.TRAILCAM_VERIFY_BUNDLE !== "1") return Bun.build(options);
	const result = await Bun.build({ ...options, metafile: true });
	if (result.success) {
		if (!result.metafile) throw new Error("Missing release bundle input metadata");
		const policy = Bun.TOML.parse(await Bun.file(policyFile).text()) as { excluded?: ReleaseExclusion[] };
		await checkBundleInputs(result.metafile, policy.excluded ?? [], process.cwd());
	}
	return result;
}

/** Bind the successful build check to exactly the files staged by --from-dist and its policy. */
export async function recordOrCheckBundle(dir: string, mode: "record" | "check"): Promise<void> {
	const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(policyFile).bytes());
	for (const name of (await fs.readdir(dir)).filter(name => bundleFiles.test(name)).sort()) {
		const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(path.join(dir, name)).bytes()).digest("hex");
		hash.update(`\0${name}\0${digest}`);
	}
	const expected = `${hash.digest("hex")}\n`;
	const file = Bun.file(path.join(dir, receipt));
	if (mode === "record") await Bun.write(file, expected);
	else if (!(await file.exists()) || (await file.text()) !== expected)
		throw new Error(
			"Build the current release inputs with gen:bundle --trailcam before packing; missing or stale license receipt",
		);
}
