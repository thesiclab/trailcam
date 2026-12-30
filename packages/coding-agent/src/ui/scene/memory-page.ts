/** Memory: the pages of Essence, read when the tab opens. Undo is available only while this tab is open. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { wrap } from "@thesiclab/trailcam-tui/text/width";
import type { MemoryEditor, MemoryPageEntry, MemoryPages, UndoMemoryEdit } from "../../trailcam/essence/pages";
import type { Shape } from "./horizon";
import type { PageBody, ScenePage } from "./page";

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
	/** The text of the pages opened so far, or why one could not be read. */
	readonly #texts = signal<ReadonlyMap<string, string | Error>>(new Map());
	readonly #reading = new Set<string>();
	#generation = 0;
	readonly #action = signal<AbortController | undefined>(undefined);
	readonly #note = signal("");
	readonly #undos = new Map<string, UndoMemoryEdit>();

	constructor(
		private readonly pages: () => MemoryPages | undefined,
		/** Ids of the pages this chat read or wrote. */
		private readonly used: Accessor<ReadonlySet<string>> = () => new Set(),
		private readonly edit?: (title: string, text: string, signal: AbortSignal) => Promise<string | undefined>,
	) {}

	readonly #entries = (): readonly MemoryPageEntry[] => {
		const state = this.#state();
		return state.kind === "ready" ? state.entries : [];
	};

	readonly stand = {
		count: () => this.#entries().length,
		picked: () => Math.min(this.#pick(), this.#entries().length - 1),
		view: (index: number) => {
			const entry = this.#entries()[index]!;
			const [shape, kind] = LOOKS[entry.kind];
			const lit = this.used().has(entry.id);
			const fact = lit ? "in use" : kind;
			return { name: nameOf(entry), fact, shape, status: "done" as const, size: 0.6, grown: 1, lit };
		},
		pick: (index: number) => {
			if (this.#action.peek()) return;
			this.#note.set("");
			this.#pick.set(index);
			void this.#read();
		},
	};

	open(): () => void {
		const generation = ++this.#generation;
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
		const entry = this.#entries()[this.stand.picked()];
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
		const entry = this.#entries()[this.stand.picked()];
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
			this.#pick.set(
				Math.max(
					0,
					entries.findIndex(entry => entry.id === id),
				),
			);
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

	key: ScenePage["key"] = key => {
		const entry = this.#entries()[this.stand.picked()];
		return !!entry && (key.id === "enter" || key.id === "alt+u") && this.#run(entry.id, key.id === "alt+u");
	};

	body: ScenePage["body"] = ({ width, theme }) => {
		const quiet = (text: string): string => theme.fg("muted", text);
		const say = (text: string): { rows: string[] } => ({ rows: wrap(quiet(text), width) });
		const state = this.#state();
		if (state.kind === "loading") return say("Opening the memory…");
		if (state.kind === "off") return say("Essence is off in this profile. /essence shows why and turns it on.");
		if (state.kind === "failed") return say(`The memory could not be read: ${state.why}. /essence shows more.`);
		const entry = this.#entries()[this.stand.picked()];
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
		if (this.used().has(entry.id)) rows.push("", quiet("In use in this chat."));
		return { rows, actions };
	};
}
