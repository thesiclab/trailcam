import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { Glob } from "bun";
import { trailcamDocSources } from "../src/trailcam/knowledge";

const packageDir = path.resolve(import.meta.dir, "..");
const docsDir = path.resolve(packageDir, "../../docs");

export interface DocsIndexPayload {
	readonly files: readonly string[];
	readonly bodies: readonly string[];
	readonly payload: string;
}

/** Build the exact two-line `manual://` docs embed from the source `docs` Markdown corpus. */
export async function buildDocsIndexPayload(): Promise<DocsIndexPayload> {
	const glob = new Glob("**/*.md");
	const files: string[] = [];
	for await (const relativePath of glob.scan(docsDir)) {
		files.push(relativePath.split(path.sep).join("/"));
	}
	files.sort();

	const bodies = await Promise.all(files.map(file => Bun.file(path.join(docsDir, file)).text()));
	return encodeDocsIndex(files, bodies);
}

/** Build the `trailcam://` product docs embed from the repo's own docs (see `src/trailcam/knowledge.ts`). */
export async function buildTrailcamDocsPayload(): Promise<DocsIndexPayload> {
	const sources = trailcamDocSources();
	const bodies = await Promise.all(sources.map(source => Bun.file(source.file).text()));
	return encodeDocsIndex(
		sources.map(source => source.name),
		bodies,
	);
}

/** The two-line embed: sorted names as JSON, then a base64 gzip of the index-aligned bodies. */
function encodeDocsIndex(files: readonly string[], bodies: readonly string[]): DocsIndexPayload {
	const bodiesB64 = Buffer.from(gzipSync(Buffer.from(JSON.stringify(bodies)), { level: 9 })).toString("base64");
	return {
		files,
		bodies,
		payload: `${JSON.stringify(files)}\n${bodiesB64}`,
	};
}
