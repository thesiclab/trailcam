/** What the current chat sent, alongside a separate local browser for stored Essence pages. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { wrap, wrapChars } from "@thesiclab/trailcam-tui/text/width";
import { publicDocExcerpt } from "../../session/public-doc-excerpt";
import { fileSource, type WorkingReceipt, type WorkingSource } from "../../session/working-memory";
import type { MemoryEditor, MemoryPageEntry, MemoryPages, UndoMemoryEdit } from "../../trailcam/essence/pages";
import type { Shape } from "./horizon";
import type { PageBody, PageView, ScenePage, Stand } from "./page";

interface WorkingView {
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

const THEME_NOTES_ID = fileSource(publicDocExcerpt.url).id;

/** Never interpret terminal escapes or bidi controls in a literal receipt preview. */
function hasPublicExcerpt(source: WorkingSource): source is WorkingSource & { publicExcerpt: string } {
	return (
		source.id === THEME_NOTES_ID &&
		source.form !== "protected" &&
		!!source.publicExcerpt &&
		!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u.test(
			source.publicExcerpt,
		)
	);
}

function excerptButton(
	rows: string[],
	actions: NonNullable<PageBody["actions"]>[number][],
	width: number,
	label: string,
	run: () => void,
) {
	const start = rows.length;
	rows.push(...wrap(label, width));
	for (let row = start; row < rows.length; row++) actions.push({ row, col: 0, width, run });
}

const LOOKS: Readonly<Record<MemoryPageEntry["kind"], readonly [Shape, fact: string, title: string]>> = {
	portrait: ["cabin", "who I am", "Identity"],
	landscape: ["hill", "landscape", "Landscape"],
	stroke: ["sign", "stroke", "Stroke"],
	month: ["stump", "sketchbook", "Sketchbook"],
};

/** Its name on the photo: a month by its own name, the portrait as the Identity it holds. */
function nameOf({ id, kind, title }: MemoryPageEntry, year = false): string {
	if (kind === "portrait") return "Identity";
	const [, y, m] = /^month:(\d{4})-(\d{2})/.exec(id) ?? [];
	if (!y) return title;
	const at = new Date(Number(y), Number(m) - 1);
	return at.toLocaleDateString("en", { month: "long", ...(year ? { year: "numeric" } : {}) });
}

const DAY = 86_400_000;

/** A page's quiet line and its text without the lines that say the same. */
function split({ kind }: MemoryPageEntry, text: string): { readonly about: string; readonly body: string } {
	let body = text.replace(/^\s*# [^\n]*\n?/, "");
	if (kind === "portrait") return { about: "/essence, then Edit Identity, changes this page", body };
	if (kind === "month") return { about: "My running notes", body };
	if (kind === "stroke") return { about: "", body };
	const about: string[] = [];
	// Only the page's own header, above its first section.
	const end = body.search(/^## /m);
	let head = end < 0 ? body : body.slice(0, end);
	const rest = body.slice(head.length);
	head = head.replace(/^About:[ \t]*(.+)\n?/m, (_, what: string) => (about.push(what.trim()), ""));
	head = head.replace(/^Last updated:[ \t]*(\d{4})-(\d{2})-(\d{2}).*\n?/m, (_, y: string, m: string, d: string) => {
		const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(+y, +m - 1, +d).getTime()) / DAY);
		about.push(`Last change ${days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`}`);
		return "";
	});
	body = head + rest;
	return { about: about.join(about[0]?.endsWith(".") ? " " : ". "), body };
}

type State =
	| { readonly kind: "loading" }
	| { readonly kind: "off" }
	| { readonly kind: "failed"; readonly why: string }
	| {
			readonly kind: "ready";
			readonly pages: MemoryPages;
			readonly editor?: MemoryEditor | string;
			readonly entries: readonly MemoryPageEntry[];
	  };

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class MemoryPage implements ScenePage {
	readonly #state = signal<State>({ kind: "loading" });
	readonly #pick = signal(0);
	readonly #preview = signal<{ receipt: WeakRef<WorkingReceipt>; at: number } | undefined>(undefined);
	readonly #selected = signal<{ id: string; action: "close" | "open" } | undefined>(undefined);
	/** The text of the pages opened so far, or why one could not be read. */
	readonly #texts = signal<ReadonlyMap<string, string | Error>>(new Map());
	readonly #reading = new Set<string>();
	#generation = 0;
	readonly #action = signal<AbortController | undefined>(undefined);
	readonly #note = signal("");
	readonly #undos = new Map<string, UndoMemoryEdit>();

	constructor(
		private readonly pages: () => MemoryPages | undefined,
		private readonly working?: Accessor<WorkingView>,
		private readonly edit?: (title: string, text: string, signal: AbortSignal) => Promise<string | undefined>,
	) {}

	readonly #entries = (): readonly MemoryPageEntry[] => {
		const state = this.#state();
		return state.kind === "ready" ? state.entries : [];
	};

	// The first landmark is always the request. The others browse storage, even if Essence is off.
	readonly stand: Stand = {
		count: () => 1 + Math.max(1, this.#entries().length),
		picked: () => Math.min(this.#pick(), this.stand.count() - 1),
		view: (index: number) => {
			const look = { status: "done" as const, size: 0.6, grown: 1, lit: false };
			if (index === 0) return { ...look, name: "Working memory", fact: "this chat", shape: "lantern" };
			const entry = this.#entries()[index - 1];
			if (!entry) return { ...look, name: "Stored pages", fact: "browse", shape: "cabin" };
			const [shape, fact] = LOOKS[entry.kind];
			return { ...look, name: nameOf(entry), fact, shape };
		},
		pick: (index: number) => {
			if (this.#action.peek()) return;
			this.#note.set("");
			this.#pick.set(index);
			this.#preview.set(undefined);
			void this.#read();
		},
	};

	open(): () => void {
		const generation = ++this.#generation;
		this.#pick.set(0);
		this.#selected.set(undefined);
		this.#reading.clear();
		this.#texts.set(new Map());
		this.#state.set({ kind: "loading" });
		void (async () => {
			let state: State;
			try {
				const pages = this.pages();
				if (pages) {
					const entries = await pages.list();
					const editor = this.edit && (await pages.editing?.().catch(error => `Browsing only: ${why(error)}`));
					state = { kind: "ready", pages, entries, editor };
				} else state = { kind: "off" };
			} catch (error) {
				state = { kind: "failed", why: why(error) };
			}
			if (generation !== this.#generation) return;
			this.#state.set(state);
			await this.#read();
		})();
		// Nothing of the memory stays behind on a closed tab.
		return () => {
			this.#generation++;
			this.#preview.set(undefined);
			this.#stop();
			this.#undos.clear();
			this.#reading.clear();
			this.#state.set({ kind: "loading" });
			this.#texts.set(new Map());
		};
	}

	async #read(): Promise<void> {
		const generation = this.#generation;
		const state = this.#state.peek();
		const entry = this.#entries()[this.stand.picked() - 1];
		if (state.kind !== "ready" || !entry || this.#texts.peek().has(entry.id) || this.#reading.has(entry.id)) return;
		this.#reading.add(entry.id);
		const text = await state.pages.read(entry.id).catch((error: unknown) => new Error(why(error)));
		if (generation === this.#generation) {
			this.#reading.delete(entry.id);
			this.#texts.update(texts => new Map(texts).set(entry.id, text));
		}
	}

	#stop() {
		this.#action.peek()?.abort();
		this.#action.set(undefined);
		this.#note.set("");
	}

	#run(id: string, undo: boolean): boolean {
		const state = this.#state.peek();
		const entry = this.#entries()[this.stand.picked() - 1];
		if (
			!this.edit ||
			state.kind !== "ready" ||
			!state.editor ||
			typeof state.editor === "string" ||
			!entry ||
			entry.id !== id ||
			entry.kind === "portrait" ||
			typeof this.#texts.peek().get(id) !== "string" ||
			this.#action.peek()
		)
			return false;
		const takeBack = this.#undos.get(id);
		if (undo && !takeBack) return false;
		const controller = new AbortController();
		this.#action.set(controller);
		this.#note.set("");
		void this.#change(state, state.editor, id, undo ? takeBack : undefined, controller.signal);
		return true;
	}

	async #change(
		state: Extract<State, { kind: "ready" }>,
		editor: MemoryEditor,
		id: string,
		undo: UndoMemoryEdit | undefined,
		signal: AbortSignal,
	) {
		try {
			if (undo) {
				await undo(signal);
				if (signal.aborted) return;
				this.#undos.delete(id);
				this.#note.set("Edit undone.");
			} else await this.#editPage(editor, id, signal);
		} catch (error) {
			if (!signal.aborted) this.#note.set(why(error));
		}
		if (signal.aborted) return;
		// The header (and therefore the title in the picker) can change too.
		try {
			const entries = await state.pages.list();
			if (signal.aborted) return;
			this.#texts.update(texts => {
				const next = new Map(texts);
				next.delete(id);
				return next;
			});
			this.#pick.set(Math.max(0, entries.findIndex(entry => entry.id === id) + 1));
			this.#state.set({ ...state, entries });
			await this.#read();
		} catch (error) {
			if (!signal.aborted) this.#note.update(note => `${note} Reopen Memory to refresh: ${why(error)}`);
		} finally {
			if (!signal.aborted) this.#action.set(undefined);
		}
	}

	async #editPage(editor: MemoryEditor, id: string, signal: AbortSignal) {
		const snapshot = await editor.open(id, signal);
		let draft = snapshot.text,
			title = `Edit ${id}`;
		while (!signal.aborted) {
			const next = await this.edit!(title, draft, signal);
			if (next === undefined || next === snapshot.text || signal.aborted) return;
			try {
				const restore = await snapshot.save(next);
				if (!signal.aborted) {
					this.#undos.set(id, restore);
					this.#note.set("Saved.");
				}
				return;
			} catch (error) {
				// Never rebase a draft. Keep it available to copy, even after a conflict.
				draft = next;
				title = `Save not confirmed for ${id}: ${why(error)} Copy your draft, cancel and reopen to edit the latest page.`;
				if (!signal.aborted) this.#note.set(title);
			}
		}
	}

	#lastSent(): WorkingReceipt | undefined {
		return this.working?.().last;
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
			if (!hasPublicExcerpt(last.sources[at]!)) continue;
			this.#preview.set({ receipt: new WeakRef(last), at });
			return true;
		}
		return false;
	}

	#controls(view?: WorkingView): string[] {
		const ids = new Set(view?.closed.keys());
		for (const group of GROUPS)
			for (const source of view?.last?.sources ?? [])
				if (source.group === group && source.closable && source.form !== "protected") ids.add(source.id);
		return [...ids];
	}

	#workingBody({ width, theme }: PageView): PageBody {
		const view = this.working?.();
		const last = view?.last;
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
				actions.push({ row, col: 0, width, run: () => this.#note.set(view!.change(source.id, action).message) });
			}
		};
		const generation = this.#generation;
		const preview = this.#preview();
		const excerpts = new Map<number, number>();
		for (const [at, source] of last?.sources.entries() ?? [])
			if (hasPublicExcerpt(source)) excerpts.set(at, excerpts.size + 1);
		const shown = last && preview?.receipt.deref() === last ? last.sources[preview.at] : undefined;
		if (last && shown && hasPublicExcerpt(shown)) {
			title(`Last sent · ${publicDocExcerpt.url}`);
			excerptButton(rows, actions, width, theme.fg("accent", "Back to receipt (B)"), () =>
				this.#preview.set(undefined),
			);
			if (excerpts.size > 1)
				line(theme.fg("muted", `Excerpt ${excerpts.get(preview!.at)} of ${excerpts.size} · V: next`));
			rows.push("", ...wrapChars(shown.publicExcerpt.replaceAll("\r\n", "\n"), width));
			return { rows, actions, reveal: [0, 1] };
		}
		title("Working memory · this chat");
		line(theme.fg("muted", "Right: browse stored pages locally."));
		if (this.#controls(view).length) line(theme.fg("muted", "N/P: select a control · Enter: apply"));
		if (this.#note()) line(this.#note());
		rows.push("");
		title("Next request · pending controls");
		if (!view?.closed.size) line("No sources closed.");
		else
			for (const { source, actor } of view.closed.values()) {
				line(`${source.label} · closed by ${actor === "user" ? "you" : "the agent"}`);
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
					line(`${source.label} · ${FORM[source.form]}`);
					if (source.form === "protected") line(theme.fg("muted", "Contents hidden."));
					else {
						const detail = [source.reason, source.bytes === undefined ? undefined : `${source.bytes} text bytes`]
							.filter(Boolean)
							.join(" · ");
						if (detail) line(theme.fg("muted", detail));
						const occurrence = excerpts.get(at);
						if (occurrence !== undefined) {
							excerptButton(
								rows,
								actions,
								width,
								theme.fg(
									"accent",
									`Inspect ${publicDocExcerpt.url}${excerpts.size > 1 ? ` · ${occurrence}/${excerpts.size}` : ""} (V)`,
								),
								() => {
									if (
										this.#generation !== generation ||
										this.stand.picked() !== 0 ||
										this.#lastSent() !== last
									)
										return;
									this.#preview.set({ receipt: new WeakRef(last), at });
								},
							);
						}
						if (source.closable && !view!.closed.has(source.id)) control(source, "close");
					}
				}
			}
		}
		return { rows, actions, reveal };
	}

	key: ScenePage["key"] = key => {
		if (this.stand.picked() === 0 && this.#previewKey(key.id)) return true;
		if (this.stand.picked() === 0) {
			if (!["n", "p", "enter"].includes(key.id)) return false;
			const view = this.working?.();
			if (view?.last && this.#preview.peek()?.receipt.deref() === view.last) return false;
			const ids = this.#controls(view);
			const selected = this.#selected();
			const index = selected ? ids.indexOf(selected.id) : -1;
			if (!ids.length || !view) return false;
			if (key.id === "enter") {
				if (!selected || index === -1 || view.closed.has(selected.id) !== (selected.action === "open"))
					return false;
				this.#note.set(view.change(selected.id, selected.action).message);
				this.#selected.set(undefined);
			} else {
				const by = key.id === "n" ? 1 : -1;
				const from = index < 0 && by < 0 ? 0 : index;
				const id = ids[(from + by + ids.length) % ids.length]!;
				this.#selected.set({ id, action: view.closed.has(id) ? "open" : "close" });
			}
			return true;
		}
		const entry = this.#entries()[this.stand.picked() - 1];
		return !!entry && (key.id === "enter" || key.id === "alt+u") && this.#run(entry.id, key.id === "alt+u");
	};

	body: ScenePage["body"] = view => {
		if (this.stand.picked() === 0) return this.#workingBody(view);
		const { width, theme } = view;
		const quiet = (text: string): string => theme.fg("muted", text);
		const say = (text: string): { rows: string[] } => ({ rows: wrap(quiet(text), width) });
		const state = this.#state();
		if (state.kind === "loading") return say("Opening the memory…");
		if (state.kind === "off") return say("Essence is off in this profile. /essence shows why and turns it on.");
		if (state.kind === "failed") return say(`The memory could not be read: ${state.why}. /essence shows more.`);
		const entry = this.#entries()[this.stand.picked() - 1];
		if (!entry) return say("The memory has no pages yet.");
		const [, , kind] = LOOKS[entry.kind];
		const name = nameOf(entry, true);
		const rows = wrap(theme.style("strong", entry.kind === "portrait" ? name : `${kind}: ${name}`), width);
		const text = this.#texts().get(entry.id);
		if (text === undefined) return { rows: [...rows, "", quiet("Reading…")] };
		if (text instanceof Error)
			return {
				rows: [...rows, "", ...wrap(theme.fg("error", `This page could not be read: ${text.message}`), width)],
			};
		const actions: NonNullable<PageBody["actions"]>[number][] = [];
		if (entry.kind !== "portrait" && state.editor) {
			if (typeof state.editor === "string") rows.push(...wrap(quiet(state.editor), width));
			else if (!this.#action()) {
				const button = (label: string, undo: boolean) => {
					const start = rows.length;
					rows.push(...wrap(theme.fg("accent", label), width));
					for (let row = start; row < rows.length; row++)
						actions.push({
							row,
							col: 0,
							width,
							run: () => {
								this.#run(entry.id, undo);
							},
						});
				};
				button("Edit (Enter)", false);
				if (this.#undos.has(entry.id)) button("Undo edit (Alt+U)", true);
			}
			if (this.#note()) rows.push(...wrap(quiet(this.#note()), width));
		}
		const { about, body } = split(entry, text);
		if (about) rows.push(...wrap(quiet(about), width));
		rows.push("", ...renderMarkdownFrame(body.trim(), width, { theme, paddingX: 0, colorful: false }).rows);
		return { rows, actions };
	};
}
