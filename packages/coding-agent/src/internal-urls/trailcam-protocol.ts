/**
 * Protocol handler for trailcam:// URLs: Trailcam's built-in product docs
 * (Trailcam, Item 17, Essence, The SiC Lab), embedded at build time.
 *
 * URL forms:
 * - trailcam:// - Lists the docs
 * - trailcam://<name>.md - Reads one doc (`.md` may be left off)
 */
import trailcamDoc from "../prompts/internal-urls/trailcam.md" with { type: "text" };
import { trailcamDocs } from "../trailcam/knowledge";
import { publicDocExcerpt } from "../session/public-doc-excerpt";
import type { InternalResource, InternalUrl, ProtocolHandler, SchemeSpec, UrlCompletion } from "./types";

/** Doc name a URL names, or `""` for the listing. */
function docName(url: InternalUrl): string {
	const host = url.rawHost || url.hostname;
	const pathname = url.rawPathname ?? url.pathname;
	return (pathname && pathname !== "/" ? host + pathname : host).replace(/\/+$/, "");
}

function markdown(url: string, content: string): InternalResource {
	return { url, content, contentType: "text/markdown", size: Buffer.byteLength(content, "utf-8") };
}

export class TrailcamProtocolHandler implements ProtocolHandler {
	readonly scheme = "trailcam";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: true };

	promptDoc(): string {
		return trailcamDoc.trim();
	}

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const name = docName(url);
		if (!name) return markdown(url.href, this.#listing());
		const resolved = await this.#read(name);
		const resource = markdown(url.href, resolved.content);
		const canonical = `trailcam://${resolved.name}`;
		if (publicDocExcerpt.supports(canonical)) {
			resource.details = {};
			publicDocExcerpt.attest(resource.details, canonical, resolved.content);
		}
		return resource;
	}

	async enumerate(url: InternalUrl): Promise<Array<{ url: string; content: string }>> {
		const name = docName(url);
		if (name) {
			const resolved = await this.#read(name);
			return [{ url: `trailcam://${resolved.name}`, content: resolved.content }];
		}
		const entries: Array<{ url: string; content: string }> = [];
		for (const file of trailcamDocs.filenames()) {
			const content = await trailcamDocs.getBody(file);
			if (content !== undefined) entries.push({ url: `trailcam://${file}`, content });
		}
		return entries;
	}

	async complete(): Promise<UrlCompletion[]> {
		return trailcamDocs.filenames().map(value => ({ value }));
	}

	#listing(): string {
		const files = trailcamDocs.filenames();
		if (files.length === 0) throw new Error("No Trailcam docs found");
		return `# Trailcam docs\n\n${files.map(file => `- [${file}](trailcam://${file})`).join("\n")}\n`;
	}

	async #read(name: string): Promise<{ name: string; content: string }> {
		for (const candidate of name.endsWith(".md") ? [name] : [name, `${name}.md`]) {
			const content = await trailcamDocs.getBody(candidate);
			if (content !== undefined) return { name: candidate, content };
		}
		throw new Error(`Trailcam doc not found: ${name}\nAvailable: ${trailcamDocs.filenames().join(", ")}`);
	}
}
