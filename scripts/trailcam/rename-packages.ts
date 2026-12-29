#!/usr/bin/env bun
/**
 * Give the workspace packages our own names (#720).
 *
 * Usage: bun scripts/trailcam/rename-packages.ts
 *
 * Rewrites every tracked file that names an old package, then formats the files
 * that were formatted before. A second run changes nothing. Packages that no
 * longer exist are fine. Needs `bun install` first, for the formatter.
 *
 * Generated files are left to their own tools. Afterwards run:
 *   bun install --linker=hoisted
 *   bun run gen:prompts
 *   bun run gen:nix
 *   bun scripts/trailcam/license-scan.ts --fetch --write
 */
/* oxlint-disable eslint/no-template-curly-in-string -- EDITS quotes source code. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";

// Both parts are kept apart so this script never rewrites itself.
const OLD_SCOPE = `@${"oh-my-pi"}`;
const NEW_SCOPE = "@thesiclab";

/** Old name to new name, without the scopes. */
export const NAMES: Readonly<Record<string, string>> = {
	"pi-agent-core": "trailcam-agent-core",
	"pi-ai": "trailcam-ai",
	"browser-relay": "trailcam-browser-relay",
	"pi-catalog": "trailcam-catalog",
	// `@thesiclab/trailcam` is the published CLI bundle, which has no importable modules.
	"pi-coding-agent": "trailcam-coding-agent",
	"collab-web": "trailcam-collab-web",
	"pi-metaharness": "trailcam-metaharness",
	"pi-mnemopi": "trailcam-mnemopi",
	"pi-natives": "trailcam-natives",
	omptype: "trailcam-omptype",
	snapcompact: "trailcam-snapcompact",
	"omp-stats": "trailcam-stats",
	"pi-tui": "trailcam-tui",
	"typescript-edit-benchmark": "trailcam-typescript-edit-benchmark",
	"pi-utils": "trailcam-utils",
	"pi-wire": "trailcam-wire",
	// Outdated names that docs and examples still use.
	"pi-agent": "trailcam-agent-core",
	agent: "trailcam-agent-core",
	"coding-agent": "trailcam-coding-agent",
	"pi-*": "trailcam-*",
};

/** Files that keep the old names. */
const KEEP = [
	"**/LICENSE*",
	"**/*NOTICE*",
	"**/CHANGELOG*.md",
	// Generated; see the usage above.
	"bun.lock",
	"nix/bun.nix",
	"docs/trailcam/licenses.md",
	// Rust sources: test samples and a note on where code came from. A change here rebuilds the native code.
	"crates/**",
	// Recorded sessions.
	"packages/coding-agent/test/fixtures/*.jsonl",
	"packages/ai/test/fixtures/harmony-leak-corpus.json",
].map(pattern => new Bun.Glob(pattern));

/** Edits a name swap cannot make: file, text after the swap, replacement. */
const EDITS: readonly (readonly [file: string, find: string, replace: string])[] = [
	["AGENTS.md", "The pi-ai barrel", "The trailcam-ai barrel"],
	[
		"docs/trailcam/home-notes.md",
		"The fork retains the `@thesiclab/*` workspace package names and the legacy upstream",
		"The fork retains the legacy upstream",
	],
	["packages/coding-agent/src/cli/plugin-cli.ts", `plugin install ${NEW_SCOPE}/exa`, "plugin install @scope/plugin"],
	["packages/coding-agent/test/install-command.test.ts", `"${NEW_SCOPE}/exa"`, '"@scope/plugin"'],
	["packages/metaharness/src/tb/agent.ts", "`pi-natives-linux-${arch}`", "`trailcam-natives-linux-${arch}`"],
	// The code now imports our native package by its npm name, so no alias is needed.
	[
		"scripts/trailcam/pack.ts",
		'import { NATIVES_PACKAGE, UPSTREAM_PACKAGE } from "./pack-natives";',
		'import { NATIVES_PACKAGE } from "./pack-natives";',
	],
	[
		"scripts/trailcam/pack.ts",
		`			// Our own native package, installed under the name the code imports.
			if (name === UPSTREAM_PACKAGE) return [name, \`npm:\${NATIVES_PACKAGE}@\${trailcam.natives}\`];`,
		`			// Our own native package has its own version.
			if (name === NATIVES_PACKAGE) return [name, trailcam.natives];`,
	],
	[
		"scripts/trailcam/pack-natives.ts",
		` * The code keeps importing \`@thesiclab/trailcam-natives\`; packages install ours under
 * that name with an npm alias, so upstream merges stay free of renames. The
 * version is \`natives\` in trailcam.version.json, stamped into every addon
 * because the loader refuses an addon of another version.`,
		` * The version is \`natives\` in trailcam.version.json, stamped into every addon
 * because the loader refuses an addon of another version.`,
	],
	["scripts/trailcam/pack-natives.ts", 'export const UPSTREAM_PACKAGE = "@thesiclab/trailcam-natives";\n', ""],
	[
		"scripts/trailcam/pack-natives.ts",
		"leaves.map(({ tag }) => [`${UPSTREAM_PACKAGE}-${tag}`, `npm:${NATIVES_PACKAGE}-${tag}@${version}`])",
		"leaves.map(({ tag }) => [`${NATIVES_PACKAGE}-${tag}`, version])",
	],
	[
		"scripts/trailcam/test/pack-natives.test.ts",
		"LEAF_TARGETS.map(({ tag }) => [`@thesiclab/trailcam-natives-${tag}`, `npm:${NATIVES_PACKAGE}-${tag}@${version}`])",
		"LEAF_TARGETS.map(({ tag }) => [`${NATIVES_PACKAGE}-${tag}`, version])",
	],
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const names = Object.keys(NAMES).sort((a, b) => b.length - a.length);
// The separator may be escaped (`\/`, `\\`, `%2f`) or split over two path arguments (`", "`).
const NAMED = new RegExp(`${OLD_SCOPE}(/|\\\\/|\\\\\\\\|%2f|", ")(${names.map(escape).join("|")})(?![a-z0-9])`, "g");
const SCOPE = new RegExp(`${OLD_SCOPE}(?![a-z0-9-])`, "g");

/** Swap every old package name in `text`. */
export function renameText(text: string): string {
	return text
		.replace(NAMED, (_, separator: string, name: string) => `${NEW_SCOPE}${separator}${NAMES[name]}`)
		.replace(SCOPE, NEW_SCOPE);
}

/** The files `bun run fmt:tools` covers. */
const FORMATTED = [
	"packages/*/src/**/*.{ts,tsx}",
	"packages/*/{test,bench,examples,scripts}/**/*.ts",
	"packages/*/*.ts",
	"scripts/**/*.ts",
].map(pattern => new Bun.Glob(pattern));

async function main(root: string): Promise<void> {
	const changed = new Map<string, string>();
	const read = async (file: string) => changed.get(file) ?? (await fs.readFile(path.join(root, file), "utf8"));

	const found = await $`git grep -lIz ${OLD_SCOPE}`.cwd(root).quiet().nothrow();
	// 1 means no match; anything above is an error.
	if (found.exitCode > 1) throw new Error(found.stderr.toString());
	for (const file of found.stdout.toString().split("\0").filter(Boolean)) {
		if (KEEP.some(glob => glob.match(file))) continue;
		const text = await read(file);
		const renamed = renameText(text);
		if (renamed !== text) changed.set(file, renamed);
	}
	for (const [file, find, replace] of EDITS) {
		if (!(await Bun.file(path.join(root, file)).exists())) continue;
		const text = await read(file);
		if (text.includes(find))
			changed.set(
				file,
				text.replace(find, () => replace),
			);
		else if (!text.includes(replace)) throw new Error(`${file} changed; update its entry in EDITS:\n${find}`);
	}

	const oxfmt = path.join(root, "node_modules/.bin/oxfmt");
	const formatted = [...changed.keys()].filter(file => FORMATTED.some(glob => glob.match(file)));
	const unformatted = new Set<string>();
	for (let start = 0; start < formatted.length; start += 500) {
		const batch = formatted.slice(start, start + 500);
		const result = await $`${oxfmt} --list-different --no-error-on-unmatched-pattern ${batch}`
			.cwd(root)
			.quiet()
			.nothrow();
		// 1 means some files differ; anything above is an error.
		if (result.exitCode > 1) throw new Error(`oxfmt failed: ${result.stderr.toString()}`);
		for (const line of result.stdout.toString().split("\n")) if (line) unformatted.add(line.trim());
	}
	for (const [file, text] of changed) await fs.writeFile(path.join(root, file), text);
	const format = formatted.filter(file => !unformatted.has(file));
	for (let start = 0; start < format.length; start += 500) {
		await $`${oxfmt} --no-error-on-unmatched-pattern ${format.slice(start, start + 500)}`.cwd(root).quiet();
	}
	console.log(`Renamed packages in ${changed.size} files.`);
}

if (import.meta.main) await main(path.resolve(import.meta.dir, "../.."));
