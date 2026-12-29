import { expect, it } from "bun:test";
import { loadExtensions } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { TempDir } from "@thesiclab/trailcam-utils";

/** Oh My Pi's scope, spelled in two parts so that renaming our packages leaves it alone. */
const LEGACY_SCOPE = `@${"oh-my-pi"}`;

it("remaps plugin imports to the same bundled module instance (#973)", async () => {
	await using dir = await TempDir.create("pi-scope-aliases-");
	const plugin = dir.join("alias-probe-plugin");
	const entry = dir.join("alias-probe-plugin/dist/extension.ts");
	await Bun.write(
		`${plugin}/package.json`,
		JSON.stringify({ name: "alias-probe-plugin", version: "1.0.0", pi: { extensions: ["./dist/extension.ts"] } }),
	);
	const imports: string[] = [];
	const checks: string[] = [];
	const cases = [
		["@thesiclab/trailcam-utils", "@thesiclab/trailcam-utils", "logger"],
		["@thesiclab/trailcam-coding-agent", "@thesiclab/trailcam-coding-agent", "isToolCallEventType"],
		[`${LEGACY_SCOPE}/pi-utils`, "@thesiclab/trailcam-utils", "logger"],
		[`${LEGACY_SCOPE}/pi-coding-agent`, "@thesiclab/trailcam-coding-agent", "isToolCallEventType"],
		[`${LEGACY_SCOPE}/pi-ai/oauth`, "@thesiclab/trailcam-ai/oauth", "refreshOAuthToken"],
		[`${LEGACY_SCOPE}/omptype`, "@thesiclab/trailcam-omptype", "type"],
		[
			"@mariozechner/pi-coding-agent/extensibility/extensions",
			"@thesiclab/trailcam-coding-agent/extensibility/extensions",
			"isToolCallEventType",
		],
		["@mariozechner/pi-ai/oauth", "@thesiclab/trailcam-ai/oauth", "refreshOAuthToken"],
	] as const;
	for (const [index, [alias, current, symbol]] of cases.entries()) {
		const canonical = Bun.resolveSync(current, import.meta.dir);
		imports.push(`import { ${symbol} as alias${index} } from ${JSON.stringify(alias)};`);
		imports.push(`import { ${symbol} as bundled${index} } from ${JSON.stringify(canonical)};`);
		checks.push(
			`if (alias${index} !== bundled${index}) throw new Error(${JSON.stringify(`Duplicate module: ${alias}`)});`,
		);
	}
	await Bun.write(entry, [...imports, ...checks, "export default function () {}"].join("\n"));

	const result = await loadExtensions([entry], dir.path());
	expect(result.errors).toEqual([]);
	expect(result.extensions.map(extension => extension.path)).toEqual([entry]);
});
