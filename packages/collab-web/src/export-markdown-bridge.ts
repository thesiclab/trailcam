/** The hosted viewer resolves its canonical Marked import to the preloaded dependency. */
import type { Marked as MarkedConstructor } from "@thesiclab/trailcam-utils/marked";

declare global {
	var ompMarkdown: { Marked: typeof MarkedConstructor };
}

export const Marked = globalThis.ompMarkdown.Marked;
