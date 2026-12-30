/** The memory pages for the Memory tab. Only from the store this profile is bound to. */
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { launchHome } from "../trust-store";
import { EssenceClient } from "./client";
import { EssenceProfile, storeIdentity } from "./consent";
import { display, isEditablePage } from "./content";
import { boundContent } from "./memory";

/** The kinds that stand on the tab; the others are in `/essence`. */
const SHOWN = ["portrait", "landscape", "stroke", "month"] as const;

export interface MemoryPageEntry {
	readonly id: string;
	readonly kind: (typeof SHOWN)[number];
	readonly title: string;
}

export type UndoMemoryEdit = (signal: AbortSignal) => Promise<void>;
export interface MemoryEditor {
	open(id: string, signal: AbortSignal): Promise<{ text: string; save(text: string): Promise<UndoMemoryEdit> }>;
}

export interface MemoryPages {
	/** The Identity, every landscape and stroke, and the sketchbook of this month. */
	list(): Promise<MemoryPageEntry[]>;
	read(id: string): Promise<string>;
	editing?(): Promise<MemoryEditor | string>;
}

/** The bound store's pages; undefined while Essence is off. */
export function memoryPages(
	cwd: string,
	client = new EssenceClient(),
	home = launchHome,
	active: () => boolean = () => true,
): MemoryPages | undefined {
	const name = getActiveProfile();
	const profile = new EssenceProfile(home, name, cwd);
	const bound = profile.read();
	if (!bound || bound.mode === "off") return undefined;
	const identity = storeIdentity(bound.path);
	const store = (write: boolean, signal?: AbortSignal) =>
		boundContent(
			profile,
			bound,
			client,
			write,
			identity,
			() => !signal?.aborted && (!write || (getActiveProfile() === name && active())),
		);
	const content = store(false);
	return {
		async editing() {
			if (bound.mode !== "fresh") return "This memory is read-only.";
			if (!active()) return "Browsing only: editing requires an unshared host session.";
			const engine = await client.describe();
			if (engine.capabilities.browse !== 1 || engine.capabilities.humanEdit !== 1)
				return "Browsing only: this companion does not support undoable page edits.";
			const info = await store(true).inspect();
			if (
				!info.writable ||
				info.kind !== "native" ||
				info.migrationRequired ||
				!engine.storeFormats.read.includes(info.format) ||
				!engine.storeFormats.write.includes(info.format)
			)
				return "This memory is read-only.";
			return {
				async open(id, signal) {
					if (!isEditablePage(id)) throw new Error("Use /essence → Edit Identity for the Identity.");
					const source = store(true, signal);
					const { raw, hash } = await source.readWhole(id, true);
					const text = raw.replaceAll("\r\n", "\n");
					const crlf = raw.includes("\r\n");
					if (text !== display(raw) || (crlf && text.replaceAll("\n", "\r\n") !== raw))
						throw new Error(
							"This page has control characters or mixed line endings that the editor cannot preserve.",
						);
					return {
						text,
						save: async draft => {
							if (display(draft) !== draft) throw new Error("Remove control characters before saving.");
							const saved = await source.editPage(
								id,
								hash,
								crlf ? draft.replaceAll("\n", "\r\n") : draft,
								signal,
							);
							return async signal => {
								await store(true, signal).editPage(id, saved, raw, signal);
							};
						},
					};
				},
			};
		},
		async list() {
			const today = new Date();
			const month = `month:${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
			const out: MemoryPageEntry[] = [];
			let current: MemoryPageEntry | undefined;
			for (const kind of SHOWN) {
				for (let cursor: number | null = 0; cursor !== null;) {
					const page = await content.list(kind, cursor);
					for (const { id, title } of page.items) {
						const entry = { id, kind, title: display(title).replace(/\s+/gu, " ") };
						if (kind !== "month") out.push(entry);
						else if (
							page.activeMonth !== undefined
								? id === page.activeMonth
								: (id === month || id.startsWith(month + "-")) && (!current || current.id < id)
						)
							current = entry;
					}
					cursor = page.next;
				}
			}
			if (current) out.push(current);
			return out;
		},
		read: async id => display((await content.readWhole(id)).raw),
	};
}
