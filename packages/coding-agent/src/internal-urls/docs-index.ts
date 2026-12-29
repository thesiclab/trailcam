/**
 * Harness documentation index for the `manual://` protocol.
 *
 * Compiled binaries and the prepacked npm bundle inline a compressed index of the
 * docs (injected via `process.env.PI_DOCS_EMBED` at build time). The format is two lines:
 *   1. a plain JSON array of the sorted doc file names, and
 *   2. a base64 gzip blob of the index-aligned doc bodies (`string[]`).
 * Listing/completion (`getDocFilenames`) parses only the small first line and
 * never inflates the blob; the bodies are gunzipped off the event loop (via the
 * async `node:zlib` threadpool) lazily, once, on the first actual read. When the
 * placeholder is empty (running from TypeScript source), the index falls back to
 * the embed file shipped in the npm package (`dist/docs-index.generated.txt`,
 * written by `gen:bundle`) — so `@thesiclab/trailcam-coding-agent/*` SDK consumers
 * resolve docs and never probe the consumer's `node_modules/docs` — and then to
 * the repo `docs/` directory on disk for a monorepo checkout.
 *
 * `createDocsCorpus` is the same loader for any embedded corpus; Trailcam's
 * `trailcam://` product docs use it too (see `trailcam/knowledge.ts`).
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type * as Zlib from "node:zlib";
import { isEnoent, logger } from "@thesiclab/trailcam-utils";
import { Glob } from "bun";

const docsEmbed = process.env.PI_DOCS_EMBED ?? "";

/** Repo `docs/` tree backing a monorepo checkout; unreachable from an installed package (see `getIndex`). */
const DOCS_DIR = path.resolve(import.meta.dir, "../../../../docs");

let gunzipFn: ((buf: Zlib.InputType) => Promise<Buffer>) | undefined;
function gunzipAsync(buf: Zlib.InputType): Promise<Buffer> {
	if (!gunzipFn) {
		const zlib = require("node:zlib") as typeof Zlib;
		gunzipFn = promisify(zlib.gunzip);
	}
	return gunzipFn(buf);
}

export interface DocsIndex {
	/** Sorted documentation file names, relative to `docs/`. */
	readonly filenames: readonly string[];
	/** Resolve a doc body by path; inflates the embedded bodies off-thread, lazily, on first call. */
	getBody(relativePath: string): Promise<string | undefined>;
}

/**
 * Decode a populated two-line embed (`<filenames JSON>\n<base64 gzip of bodies>`)
 * into a lazily-inflating index, or `null` when there is no newline separator
 * (the empty placeholder, or a malformed payload — the caller decides which).
 * Reading `filenames` never touches the blob; the bodies are gunzipped off the
 * event loop into a path→content table on the first `getBody` call, and that
 * work is shared across concurrent reads.
 */
export function decodeDocsIndex(embed: string): DocsIndex | null {
	const newline = embed.indexOf("\n");
	if (newline === -1) return null;
	const filenames = JSON.parse(embed.slice(0, newline)) as string[];
	let bodies: Promise<Record<string, string>> | undefined;
	return {
		filenames,
		getBody(relativePath: string): Promise<string | undefined> {
			bodies ??= (async () => {
				const inflated = await gunzipAsync(Buffer.from(embed.slice(newline + 1), "base64"));
				const decoded = JSON.parse(inflated.toString("utf8")) as string[];
				const map: Record<string, string> = {};
				for (let i = 0; i < filenames.length; i++) map[filenames[i]] = decoded[i];
				return map;
			})();
			return bodies.then(map => map[relativePath]);
		},
	};
}

/** Index over bodies already in memory (a source-checkout read). */
export function indexFromBodies(filenames: readonly string[], bodies: Readonly<Record<string, string>>): DocsIndex {
	return { filenames, getBody: relativePath => Promise.resolve(bodies[relativePath]) };
}

/**
 * Dev tree / source checkout: build the index from the repo `docs/` directory.
 * Returns `null` when that directory is absent — for an npm-installed package,
 * four levels up from `src/internal-urls/` is `node_modules/`, not a repo root,
 * so `docs/` is structurally unreachable and the caller falls back to the
 * shipped embed instead.
 */
function readDocsFromDisk(): DocsIndex | null {
	const docsDir = DOCS_DIR;
	const filenames: string[] = [];
	const bodies: Record<string, string> = {};
	try {
		for (const relativePath of new Glob("**/*.md").scanSync(docsDir)) {
			const normalized = relativePath.split(path.sep).join("/");
			filenames.push(normalized);
			bodies[normalized] = readFileSync(path.join(docsDir, relativePath), "utf8");
		}
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
	filenames.sort();
	return indexFromBodies(filenames, bodies);
}

/** Where one embedded Markdown corpus comes from (`manual://` harness docs, `trailcam://` product docs). */
export interface DocsCorpusSource {
	/** URL scheme serving the corpus, for messages. */
	readonly scheme: string;
	/** Build-time embed (`process.env.<NAME>` inlined by the bundler); empty when running from source. */
	readonly embed: string;
	/** File `gen:bundle` writes under the package `dist/` for SDK consumers. */
	readonly shippedFile: string;
	/** Source-checkout fallback; `null` when the source tree is absent (an installed package). */
	readDisk(): { index: DocsIndex; root: string | null } | null;
}

/** A lazily resolved corpus: embed, then the shipped dist file, then the source tree, then empty. */
export interface DocsCorpus {
	/** Sorted documentation file names. */
	filenames(): readonly string[];
	/** Directory the corpus was read from when it came from disk and maps 1:1 to files; otherwise `null`. */
	diskRoot(): string | null;
	/** Resolve a doc body, or `undefined` when not found. */
	getBody(relativePath: string): Promise<string | undefined>;
}

export function createDocsCorpus(source: DocsCorpusSource): DocsCorpus {
	let index: DocsIndex | undefined;
	let root: string | null = null;
	const get = (): DocsIndex => {
		if (index !== undefined) return index;
		// Populated embed in compiled binaries / npm bundle entrypoint. A non-empty
		// payload with no newline is a broken build (truncated/corrupt embed).
		if (source.embed.length > 0) {
			const decoded = decodeDocsIndex(source.embed);
			if (decoded === null) {
				throw new Error(
					`Malformed embedded ${source.scheme}:// docs index: non-empty payload without a newline separator. ` +
						"Rebuild the binary or bundle.",
				);
			}
			index = decoded;
			return index;
		}
		// No build-time embed → running from TypeScript source. Prefer the shipped
		// embed file: it exists only in the packaged npm tarball (or a dev tree that
		// ran `gen:bundle`), so it authoritatively identifies an installed package and
		// avoids probing the consumer's `node_modules/docs`, where a stray `docs`
		// dir/package could shadow the real corpus. Fall back to the source tree for a
		// genuine monorepo checkout, then degrade to an empty index so a missing corpus
		// never propagates ENOENT to callers.
		const shipped = readShippedEmbed(source);
		if (shipped !== null) {
			index = shipped;
			return index;
		}
		const fromDisk = source.readDisk();
		if (fromDisk !== null) {
			index = fromDisk.index;
			root = fromDisk.root;
			return index;
		}
		logger.warn(
			`${source.scheme}:// docs corpus unavailable: no build-time embed, shipped dist embed or source tree found`,
		);
		index = indexFromBodies([], {});
		return index;
	};
	return {
		filenames: () => get().filenames,
		diskRoot: () => {
			get();
			return root;
		},
		getBody: relativePath => get().getBody(relativePath),
	};
}

/**
 * Prepacked npm package: the embed is written to `dist/<shippedFile>` during
 * `gen:bundle` (compiled binaries inline it via the build-time define instead).
 * SDK consumers importing `@thesiclab/trailcam-coding-agent/*` load TypeScript source, where
 * the build-time placeholder is empty, so this shipped file is their only reachable
 * corpus. Returns `null` when the file is absent (dev tree before a bundle build).
 */
function readShippedEmbed(source: DocsCorpusSource): DocsIndex | null {
	const embedPath = path.resolve(import.meta.dir, "../../dist", source.shippedFile);
	let raw: string;
	try {
		raw = readFileSync(embedPath, "utf8");
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
	const decoded = decodeDocsIndex(raw);
	if (decoded === null) {
		throw new Error(
			`Malformed shipped docs index at ${embedPath}: payload without a newline separator. Rebuild the bundle.`,
		);
	}
	return decoded;
}

const manualDocs = createDocsCorpus({
	scheme: "manual",
	embed: docsEmbed,
	shippedFile: "docs-index.generated.txt",
	readDisk: () => {
		const index = readDocsFromDisk();
		return index === null ? null : { index, root: DOCS_DIR };
	},
});

/** Sorted list of available documentation file names (relative to `docs/`). */
export function getDocFilenames(): readonly string[] {
	return manualDocs.filenames();
}

/**
 * Filesystem root backing the corpus when the active index was read from disk
 * (a monorepo checkout), or `null` when it came from an embed, the shipped
 * bundle file, or nowhere. Renderers use this to decide whether a `manual://`
 * URL has a real file to link to: probing `docs/` unconditionally would
 * resolve into the consumer's own tree (their project's `docs/settings.md`,
 * `node_modules/docs`) on installs where the corpus is embedded.
 */
export function getDocsDiskRoot(): string | null {
	return manualDocs.diskRoot();
}

/** Resolve a documentation file's content, or `undefined` when not found. */
export function getEmbeddedDoc(relativePath: string): Promise<string | undefined> {
	return manualDocs.getBody(relativePath);
}
