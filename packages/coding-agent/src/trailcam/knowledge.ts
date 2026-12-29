/**
 * Trailcam's built-in product knowledge: the `trailcam://` docs corpus.
 *
 * The corpus is the repo's own docs (README, `docs/trailcam/`, the Item 17
 * extension README), embedded at build time exactly like the `manual://` harness
 * docs (see `internal-urls/docs-index.ts`), so the agent answers questions
 * about Trailcam, Item 17, Essence and The SiC Lab without searching the disk.
 */
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@thesiclab/trailcam-utils";
import { createDocsCorpus, indexFromBodies } from "../internal-urls/docs-index";

/** Repo root of a source checkout. */
const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

/** Generated dependency table: large, and already served at `manual://trailcam/licenses.md`. */
const SKIPPED = "licenses.md";

export interface TrailcamDocSource {
	/** Name under `trailcam://`. */
	readonly name: string;
	/** Absolute path of the source file. */
	readonly file: string;
}

/**
 * Every `trailcam://` doc and the repo file it comes from, sorted by name.
 * Throws ENOENT when `repoRoot` holds no `docs/trailcam/` (an installed package).
 */
export function trailcamDocSources(repoRoot: string = REPO_ROOT): TrailcamDocSource[] {
	const docsDir = path.join(repoRoot, "docs", "trailcam");
	const sources: TrailcamDocSource[] = [
		{ name: "readme.md", file: path.join(repoRoot, "README.md") },
		{ name: "item17-extension.md", file: path.join(repoRoot, "extensions", "item17", "README.md") },
	];
	for (const entry of readdirSync(docsDir)) {
		if (entry.endsWith(".md") && entry !== SKIPPED) sources.push({ name: entry, file: path.join(docsDir, entry) });
	}
	return sources.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export const trailcamDocs = createDocsCorpus({
	scheme: "trailcam",
	embed: process.env.TRAILCAM_DOCS_EMBED ?? "",
	shippedFile: "trailcam-docs.generated.txt",
	readDisk: () => {
		let sources: TrailcamDocSource[];
		try {
			sources = trailcamDocSources();
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
		const bodies: Record<string, string> = {};
		for (const source of sources) bodies[source.name] = readFileSync(source.file, "utf8");
		return {
			index: indexFromBodies(
				sources.map(source => source.name),
				bodies,
			),
			root: null,
		};
	},
});
