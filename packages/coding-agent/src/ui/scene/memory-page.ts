/** The selected live chat’s host-only request receipt and pending source controls. */
import { type Accessor, createRoot, signal, structuralEffect } from "@thesiclab/trailcam-tui";
import { visibleWidth, wrap, wrapChars } from "@thesiclab/trailcam-tui/text/width";
import { workingDetail, type WorkingReceipt, type WorkingSource } from "../../session/working-memory";
import type { PageBody, PageView, ScenePage, Stand } from "./page";

interface WorkingView {
	readonly chat?: string;
	readonly last?: WorkingReceipt;
	readonly closed: ReadonlyMap<string, { source: WorkingSource; actor: "user" | "agent" }>;
	change(id: string, action: "open" | "close"): { ok: boolean; message: string };
}

const GROUPS = ["Automatic", "Manual", "Conversation", "Fixed"] as const;
const FORM: Record<WorkingSource["form"], string> = {
	full: "Full text",
	reference: "Reference",
	excerpt: "Excerpt",
	summary: "Summary",
	file: "File as supplied",
	document: "Document as supplied",
	tool: "Tool result as supplied",
	attachment: "Attachment as supplied",
	protected: "Protected",
};

/** Never let a source control the terminal or the display order of a name. */
const unsafe =
	/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u;
function detailOf(source: WorkingSource) {
	if (source.group === "Fixed" || source.form === "protected") return;
	const detail = workingDetail(source) ?? (source.publicExcerpt && { name: source.label, text: source.publicExcerpt });
	if (detail && !unsafe.test(detail.name) && !/[\r\n\t]/.test(detail.name) && !unsafe.test(detail.text)) return detail;
}

function sourceLink(
	rows: string[],
	actions: NonNullable<PageBody["actions"]>[number][],
	width: number,
	label: string,
	run: () => void,
) {
	const start = rows.length;
	rows.push(...wrap(label, width));
	for (let row = start; row < rows.length; row++) actions.push({ row, col: 0, width: visibleWidth(rows[row]!), run });
}

export class MemoryPage implements ScenePage {
	readonly #preview = signal<{ receipt: WeakRef<WorkingReceipt>; at: number } | undefined>(undefined);
	readonly #selected = signal<{ id: string; action: "close" | "open" } | undefined>(undefined);
	readonly #note = signal("");
	#generation = 0;

	constructor(
		readonly stand: Stand,
		private readonly working: Accessor<WorkingView | undefined>,
		readonly holds?: ScenePage["holds"],
	) {}

	#reset() {
		this.#generation++;
		this.#selected.set(undefined);
		this.#preview.set(undefined);
		this.#note.set("");
	}

	open(): () => void {
		return createRoot(dispose => {
			let last: WorkingReceipt | undefined;
			let chat: string | undefined;
			structuralEffect(() => {
				const view = this.working();
				if (!view || view.chat !== chat || view.last !== last) this.#reset();
				chat = view?.chat;
				last = view?.last;
			});
			return () => {
				dispose();
				this.#reset();
			};
		});
	}

	#lastSent(): WorkingReceipt | undefined {
		return this.working()?.last;
	}

	#previewKey(key: string): boolean {
		if (key !== "v" && key !== "b") return false;
		const last = this.#lastSent();
		if (!last) return false;
		const preview = this.#preview.peek();
		const current = preview?.receipt.deref() === last ? preview.at : -1;
		if (key === "b") {
			if (current < 0) return false;
			this.#preview.set(undefined);
			return true;
		}
		// V opens the first available excerpt, then advances in receipt order.
		for (let step = 1; step <= last.sources.length; step++) {
			const at = (current + step) % last.sources.length;
			if (!detailOf(last.sources[at]!)) continue;
			this.#preview.set({ receipt: new WeakRef(last), at });
			return true;
		}
		return false;
	}

	#controls(view: WorkingView): string[] {
		const ids = new Set(view.closed.keys());
		for (const group of GROUPS)
			for (const source of view.last?.sources ?? [])
				if (source.group !== "Fixed" && source.group === group && source.closable && source.form !== "protected")
					ids.add(source.id);
		return [...ids];
	}

	body({ width, theme }: PageView): PageBody {
		const view = this.working();
		if (!view)
			return { rows: wrap("Working memory is private. Use an unshared host chat to inspect its sources.", width) };
		const last = view.last;
		const rows: string[] = [];
		const actions: NonNullable<PageBody["actions"]>[number][] = [];
		let reveal: PageBody["reveal"];
		const line = (text: string) => rows.push(...wrap(text, width));
		const title = (text: string) => line(theme.style("strong", text));
		const selected = this.#selected();
		const drawn = new Set<string>();
		const control = (source: WorkingSource, action: "open" | "close") => {
			if (drawn.has(source.id)) return;
			drawn.add(source.id);
			const start = rows.length;
			const picked = selected?.id === source.id && selected.action === action;
			line(theme.fg("accent", `${picked ? "› " : ""}${action === "open" ? "Reopen" : "Close"} for future requests`));
			if (picked) reveal = [Math.max(0, start - 1), rows.length + 1];
			for (let row = start; row < rows.length; row++) {
				actions.push({
					row,
					col: 0,
					width,
					run: () => {
						const current = this.working();
						if (
							generation === this.#generation &&
							current &&
							current.last === last &&
							current.closed.has(source.id) === (action === "open")
						)
							this.#note.set(current.change(source.id, action).message);
					},
				});
			}
		};
		const generation = this.#generation;
		const preview = this.#preview();
		const shown = last && preview?.receipt.deref() === last ? last.sources[preview.at] : undefined;
		const detail = shown && detailOf(shown);
		if (shown && detail) {
			title(`Last sent · ${detail.name} · ${FORM[shown.form]}`);
			sourceLink(rows, actions, width, theme.fg("accent", "Back to list (B)"), () => this.#preview.set(undefined));
			rows.push("", ...wrapChars(detail.text.replaceAll("\r\n", "\n"), width));
			return { rows, actions, reveal: [0, 1] };
		}
		const picked = this.stand.picked();
		title(`Working memory · ${picked < 0 ? "this chat" : this.stand.view(picked).name}`);
		line(
			theme.fg("muted", "Click a source name or press V to read its supplied text. Stored pages: /essence browse."),
		);
		if (this.#controls(view).length) line(theme.fg("muted", "N/P: select a control · Enter: apply"));
		if (this.#note()) line(this.#note());
		rows.push("");
		title("Next request · pending controls");
		if (!view.closed.size) line("No sources closed.");
		else
			for (const { source, actor } of view.closed.values()) {
				const sent = last?.sources.find(row => row.id === source.id);
				line(
					`${(sent && detailOf(sent)?.name) ?? source.label} · closed by ${actor === "user" ? "you" : "the agent"}`,
				);
				control(source, "open");
			}
		rows.push("");
		title("Last sent");
		if (!last) line("No request captured for this chat.");
		else {
			if (last.exclusion === "present")
				line(theme.fg("warning", "A requested closure was still present in this request."));
			else if (last.exclusion === "unverified")
				line(theme.fg("warning", "Some inputs could not be attributed; exclusion is unverified."));
			if (last.partial) line("Partial record: not every source could be identified.");
			if (!last.sources.length) line("No sources identified in this request.");
			for (const group of GROUPS) {
				let heading = false;
				for (const [at, source] of last.sources.entries()) {
					if (source.group !== group) continue;
					if (!heading) title(group);
					heading = true;
					const detail = detailOf(source);
					if (detail) {
						sourceLink(rows, actions, width, theme.fg("accent", detail.name), () => {
							if (this.#generation !== generation || this.#lastSent() !== last || !detailOf(source)) return;
							this.#preview.set({ receipt: new WeakRef(last), at });
						});
					} else line(source.form === "protected" ? `${source.label} · Protected` : source.label);
					if (
						source.form !== "protected" &&
						source.group !== "Fixed" &&
						source.closable &&
						!view.closed.has(source.id)
					)
						control(source, "close");
				}
			}
		}
		return { rows, actions, reveal };
	}

	key: ScenePage["key"] = key => {
		if (this.#previewKey(key.id)) return true;
		if (!["n", "p", "enter"].includes(key.id)) return false;
		const view = this.working();
		if (!view) return false;
		if (view.last && this.#preview.peek()?.receipt.deref() === view.last) return false;
		const ids = this.#controls(view);
		const selected = this.#selected();
		const index = selected ? ids.indexOf(selected.id) : -1;
		if (!ids.length) return false;
		if (key.id === "enter") {
			if (!selected || index === -1 || view.closed.has(selected.id) !== (selected.action === "open")) return false;
			this.#note.set(view.change(selected.id, selected.action).message);
			this.#selected.set(undefined);
		} else {
			const by = key.id === "n" ? 1 : -1;
			const from = index < 0 && by < 0 ? 0 : index;
			const id = ids[(from + by + ids.length) % ids.length]!;
			this.#selected.set({ id, action: view.closed.has(id) ? "open" : "close" });
		}
		return true;
	};
}
