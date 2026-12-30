import { type Content, display, isEditablePage, kindOf } from "./content";

/** One local /essence browse. Undo receipts never leave this browser or enter memory history. */
export class PageEditor {
	readonly #undos = new Map<string, () => Promise<void>>();
	constructor(
		private readonly source: Content,
		readonly signal: AbortSignal,
		readonly active: () => boolean,
	) {}

	async editable(id: string) {
		return (
			!this.signal.aborted &&
			this.active() &&
			isEditablePage(id) &&
			(kindOf(id) !== "month" || (await this.source.list("month", 0)).activeMonth === id)
		);
	}

	async open(id: string) {
		if (!(await this.editable(id)))
			throw new Error(
				id === "portrait" ? "Use /essence → Edit Identity for the Identity." : "This page is not editable here.",
			);
		const { raw, hash } = await this.source.readWhole(id, true);
		const text = raw.replaceAll("\r\n", "\n");
		const crlf = raw.includes("\r\n");
		if (text !== display(raw) || (crlf && text.replaceAll("\n", "\r\n") !== raw))
			throw new Error("This page has control characters or mixed line endings that the editor cannot preserve.");
		return {
			text,
			save: async (draft: string) => {
				if (display(draft) !== draft) throw new Error("Remove control characters before saving.");
				const saved = await this.source.editPage(
					id,
					hash,
					crlf ? draft.replaceAll("\n", "\r\n") : draft,
					this.signal,
				);
				this.#undos.set(id, async () => {
					await this.source.editPage(id, saved, raw, this.signal);
				});
			},
		};
	}

	hasUndo(id: string) {
		return this.#undos.has(id);
	}

	async undo(id: string) {
		const restore = this.#undos.get(id);
		if (!restore) throw new Error("No edit to undo on this page.");
		await restore();
		this.#undos.delete(id);
	}
}
