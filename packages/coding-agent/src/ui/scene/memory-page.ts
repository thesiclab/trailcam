/** Memory: the pages of Essence, read when the tab opens. Changing them stays with `/essence`. */
import { type Accessor, signal } from "@thesiclab/trailcam-tui";
import { renderMarkdownFrame } from "@thesiclab/trailcam-tui/text/markdown/index";
import { wrap } from "@thesiclab/trailcam-tui/text/width";
import type { MemoryPageEntry, MemoryPages } from "../../trailcam/essence/pages";
import type { Shape } from "./horizon";
import type { ScenePage } from "./page";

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

	constructor(
		private readonly pages: () => MemoryPages | undefined,
		/** Ids of the pages this chat read or wrote. */
		private readonly used: Accessor<ReadonlySet<string>> = () => new Set(),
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
		const { about, body } = split(entry, text);
		if (about) rows.push(...wrap(quiet(about), width));
		rows.push("", ...renderMarkdownFrame(body.trim(), width, { theme, paddingX: 0, colorful: false }).rows);
		if (this.used().has(entry.id)) rows.push("", quiet("In use in this chat."));
		return { rows };
	};
}
