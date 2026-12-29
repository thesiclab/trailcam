/** The memory pages for the Memory tab. Read only, and only from the store this profile is bound to. */
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { launchHome } from "../trust-store";
import { EssenceClient, EssenceError } from "./client";
import { EssenceProfile } from "./consent";
import { Content, display } from "./content";

/** The kinds that stand on the tab; the others are in `/essence`. */
const SHOWN = ["portrait", "landscape", "stroke", "month"] as const;

export interface MemoryPageEntry {
	readonly id: string;
	readonly kind: (typeof SHOWN)[number];
	readonly title: string;
}

export interface MemoryPages {
	/** The Identity, every landscape and stroke, and the sketchbook of this month. */
	list(): Promise<MemoryPageEntry[]>;
	read(id: string): Promise<string>;
}

/** The bound store's pages; undefined while Essence is off. */
export function memoryPages(cwd: string, client = new EssenceClient(), home = launchHome): MemoryPages | undefined {
	const profile = new EssenceProfile(home, getActiveProfile(), cwd);
	const bound = profile.read();
	if (!bound || bound.mode === "off") return undefined;
	const { path } = bound;
	const content = new Content(client, path, undefined, () => {
		const now = profile.read();
		if (!now || now.mode === "off" || now.path !== path) throw new EssenceError("conflict");
	});
	return {
		async list() {
			const today = new Date();
			const month = `month:${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
			const out: MemoryPageEntry[] = [];
			for (const kind of SHOWN) {
				for (let cursor: number | null = 0; cursor !== null;) {
					const page = await content.list(kind, cursor);
					for (const { id, title } of page.items)
						if (kind !== "month" || id === month)
							out.push({ id, kind, title: display(title).replace(/\s+/gu, " ") });
					cursor = page.next;
				}
			}
			return out;
		},
		read: async id => display((await content.readWhole(id)).raw),
	};
}
