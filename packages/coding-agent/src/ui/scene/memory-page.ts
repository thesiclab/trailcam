/** Memory: the pages of Essence, read when the tab opens. Changing them stays with `/essence`. */
import { signal } from "@thesiclab/trailcam-tui";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { kinds, type ListedKind } from "../../trailcam/essence/content";
import type { MemoryPageEntry, MemoryPages } from "../../trailcam/essence/pages";
import type { Shape } from "./horizon";
import type { ScenePage } from "./page";

const SHAPES: Readonly<Record<ListedKind, Shape>> = {
	portrait: "cabin",
	stories: "birch",
	landscape: "hill",
	stroke: "sign",
	brush: "pine",
	month: "stump",
};

type State =
	| { readonly kind: "loading" | "off" }
	| { readonly kind: "failed"; readonly why: string }
	| { readonly kind: "ready"; readonly pages: MemoryPages; readonly entries: readonly MemoryPageEntry[] };

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class MemoryPage implements ScenePage {
	readonly #state = signal<State>({ kind: "loading" });
	readonly #pick = signal(0);
	/** The text of the pages opened so far, or why one could not be read. */
	readonly #texts = signal<ReadonlyMap<string, string | Error>>(new Map());
	#generation = 0;

	constructor(private readonly pages: () => MemoryPages | undefined) {}

	readonly #entries = (): readonly MemoryPageEntry[] => {
		const state = this.#state();
		return state.kind === "ready" ? state.entries : [];
	};

	readonly stand = {
		count: () => this.#entries().length,
		picked: () => Math.min(this.#pick(), this.#entries().length - 1),
		view: (index: number) => {
			const { kind, title } = this.#entries()[index]!;
			const fact = kind === "portrait" ? "who I am" : kind === "month" ? "sketchbook" : kind;
			return { name: title, fact, shape: SHAPES[kind], status: "done" as const, size: 0.6, grown: 1, lit: false };
		},
		pick: (index: number) => {
			this.#pick.set(index);
			void this.#read();
		},
	};

	open(): () => void {
		const generation = ++this.#generation;
		this.#texts.set(new Map());
		this.#state.set({ kind: "loading" });
		void (async () => {
			let state: State;
			try {
				const pages = this.pages();
				state = pages ? { kind: "ready", pages, entries: await pages.list() } : { kind: "off" };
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
			this.#state.set({ kind: "loading" });
			this.#texts.set(new Map());
		};
	}

	async #read(): Promise<void> {
		const generation = this.#generation;
		const state = this.#state.peek();
		const entry = this.#entries()[this.stand.picked()];
		if (state.kind !== "ready" || !entry || this.#texts.peek().has(entry.id)) return;
		const text = await state.pages.read(entry.id).catch((error: unknown) => new Error(why(error)));
		if (generation === this.#generation) this.#texts.update(texts => new Map(texts).set(entry.id, text));
	}

	body: ScenePage["body"] = ({ width, theme }) => {
		const quiet = (text: string): string => theme.fg("muted", text);
		const say = (text: string): { rows: string[] } => ({ rows: wrap(quiet(text), width) });
		const state = this.#state();
		if (state.kind === "loading") return say("Opening the memory…");
		if (state.kind === "off") return say("Essence is off in this profile. /essence turns it on.");
		if (state.kind === "failed") return say(`The memory could not be read: ${state.why}`);
		const entry = this.#entries()[this.stand.picked()];
		if (!entry) return say("The memory has no pages yet.");
		const text = this.#texts().get(entry.id);
		return {
			rows: [
				theme.style("strong", truncate(entry.title, width)),
				...wrap(
					quiet(
						`${kinds[entry.kind]}, page ${this.stand.picked() + 1} of ${this.#entries().length} · F7/F8 previous or next page · /essence changes it`,
					),
					width,
				),
				"",
				...(text === undefined
					? [quiet("Reading…")]
					: text instanceof Error
						? wrap(theme.fg("error", `This page could not be read: ${text.message}`), width)
						: renderMarkdownFrame(text, width, { theme, paddingX: 0 }).rows),
			],
		};
	};
}
