/**
 * The places of the fullscreen screen: the chat, and pages that stand in the chat's place.
 * A page draws rows; the panel gives it its size, its focus and its keys, scrolls it, and puts
 * what it names on the photo.
 */
import {
	type Accessor,
	computed,
	type KeyEvent,
	type Signal,
	signal,
	type UiNode,
	untrack,
} from "@thesiclab/trailcam-tui";
import type { FullscreenSidePane, SidePaneAction, TextColumns } from "@thesiclab/trailcam-tui/term/backend";
import type { Block } from "@thesiclab/trailcam-tui/term/paint";
import { truncate } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { Thing } from "./horizon";
import { labTheme } from "./lab";

/** Every place, in tab order. */
export const PLACES = ["home", "chat", "kiosk", "item17", "memory", "helpers"] as const;
export type Place = (typeof PLACES)[number];

export function hasTabOnlyFooter(place: Place): boolean {
	return place === "kiosk" || place === "item17";
}

/** Keys that step through the chats in the forest. */
export const CHAT_STEPS: Readonly<Record<string, -1 | 1>> = {
	"alt+left": -1,
	"alt+right": 1,
	"shift+f7": -1,
	"shift+f8": 1,
};
/** Keys that step through the tabs. */
export const TAB_STEPS: Readonly<Record<string, -1 | 1>> = {
	"ctrl+left": -1,
	"ctrl+right": 1,
	"shift+f2": -1,
	f2: 1,
};

/** The steps that are also editing keys: a text field or a picker may want them. */
export const ARROW_STEPS: Readonly<Record<string, true>> = {
	"alt+left": true,
	"alt+right": true,
	"ctrl+left": true,
	"ctrl+right": true,
};

/** Widest line of text: longer ones are hard to read. */
const MEASURE = 100;
/** From this many columns the chat and the tool calls stand side by side; below, one takes the other's place. */
export const SPLIT_MIN = 140;
/** Columns between the two sides, the line in their middle included. */
const SPLIT_GAP = 5;

/** Where the text stands on a screen of `columns`: in the middle, in one column or, `split`, in two. */
export function textColumns(columns: number, split: boolean): TextColumns {
	const width = Math.max(1, Math.min(split ? 2 * MEASURE + SPLIT_GAP : MEASURE, columns - 4));
	return {
		left: Math.max(0, Math.floor((columns - width) / 2)),
		width,
		chat: split ? Math.max(1, Math.floor((width - SPLIT_GAP) / 2)) : width,
	};
}

/** One thing on the photo, with the two lines under it. */
export interface StandView extends Thing {
	readonly name: string;
	readonly fact: string;
}

/** What stands on the photo, left to right. */
export interface Stand {
	/** How many things stand there. */
	readonly count: Accessor<number>;
	/** The picked one, -1 without one. */
	readonly picked: Accessor<number>;
	/** The one the sasquatch stands by; she is out of sight without one. */
	readonly current?: Accessor<number>;
	view(index: number): StandView;
	pick(index: number): void;
}

/** What the panel gives a page for one drawing. */
export interface PageView {
	/** Columns the page may use. */
	readonly width: number;
	/** Rows on screen. A page may return more: the panel scrolls it. */
	readonly height: number;
	/** The page has the keys: no dialog or overlay took them. */
	readonly focused: boolean;
	readonly theme: Theme;
	paint(node: UiNode, width: number): Block;
}

export interface PageBody {
	/** Rows of at most `width` cells; the panel cuts longer ones, so wrap what must be read whole. */
	readonly rows: readonly string[];
	/** Clickable cells, by index into `rows`. */
	readonly actions?: readonly SidePaneAction[];
	/** Rows to keep in view (the chosen entry): first, and one past the last. */
	readonly reveal?: readonly [from: number, to: number];
}

/** A page of the panel. */
export interface ScenePage {
	readonly stand: Stand;
	/** A page whose scope differs from the active conversation can supply its own status strip. */
	stamp?(): { left: string[]; right: string[]; attention?: boolean };
	body(view: PageView): PageBody;
	/** A key while the page is focused, before the panel's own; true when used. */
	key?(key: KeyEvent): boolean;
	/** A windowed list may scroll its own rows instead of the whole page. */
	scroll?(by: number): boolean;
	/** The page came on screen; the returned function runs when it leaves. */
	open?(): (() => void) | undefined;
	/** The dock’s dialog covered by this page. The dock keeps the control and draws no rows for it. */
	readonly holds?: Accessor<UiNode | undefined>;
	/** After the name on its tab: a count, or `!` when it needs the user. */
	flag?(): string;
}

/** Which place is open, and the pages. */
export class Places {
	readonly #place: Signal<Place>;
	readonly #scroll = signal(0);
	#kioskPosition = { top: 0, follow: true };
	/** Keep the page's `reveal` rows in view until the user scrolls. */
	#follow = true;
	#max = 0;
	#close: (() => void) | undefined;
	readonly place: Accessor<Place> = () => this.#place();
	readonly page: Accessor<ScenePage | undefined> = computed(() => {
		const place = this.#place();
		return place === "chat" ? undefined : this.pages[place];
	});

	constructor(
		readonly pages: Readonly<Record<Exclude<Place, "chat">, ScenePage>>,
		/** Whether the open page has the keys. */
		private readonly focused: Accessor<boolean>,
		first: Place = "chat",
		private readonly conversations?: Stand,
	) {
		this.#place = signal(first);
	}

	/** What the open tab puts on the photo. */
	readonly stand: Accessor<Stand | undefined> = () => this.page()?.stand ?? this.conversations;

	/** The place it starts on is on screen. */
	begin(): void {
		const page = untrack(this.page);
		if (!this.#close) this.#close = page?.open?.();
	}

	readonly go = (place: Place): void => {
		if (place === this.#place.peek()) return;
		if (this.#place.peek() === "kiosk") this.#kioskPosition = { top: this.#scroll.peek(), follow: this.#follow };
		this.#close?.();
		this.#place.set(place);
		this.#top();
		if (place === "kiosk") {
			this.#follow = this.#kioskPosition.follow;
			this.#scroll.set(this.#kioskPosition.top);
		}
		this.#close = place === "chat" ? undefined : this.pages[place].open?.();
	};

	#top(): void {
		this.#follow = true;
		this.#scroll.set(0);
	}

	/** The keys that move between places, from anywhere. */
	navigate(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const chatStep = CHAT_STEPS[key.id];
		const tabStep = TAB_STEPS[key.id];
		if (chatStep && ["chat", "memory"].includes(this.#place.peek())) {
			const stand = this.conversations;
			if (!stand) return false;
			const next = stand.picked() + chatStep;
			if (next >= 0 && next < stand.count()) stand.pick(next);
			return true;
		}
		if (key.id === "f4") this.go(this.#place.peek() === "home" ? "chat" : "home");
		else if (tabStep) {
			const at = PLACES.indexOf(this.#place.peek()) + tabStep + PLACES.length;
			this.go(PLACES[at % PLACES.length]!);
		} else return false;
		return true;
	}

	/** Keys of the open page. */
	key(key: KeyEvent, focused = this.focused()): boolean {
		const page = untrack(this.page);
		if (!page || key.kind === "release") return false;
		if (focused && page.key?.(key)) {
			this.#follow = true;
			return true;
		}
		const { stand } = page;
		const id = key.id;
		switch (id) {
			case "f7":
			case "f8":
			case "shift+f7":
			case "shift+f8":
			case "alt+left":
			case "alt+right": {
				if (page === this.pages.memory) return false;
				const by = CHAT_STEPS[id] ?? (id === "f7" ? -1 : 1);
				const count = stand.count();
				const next = stand.picked() + by;
				if (count > 0) stand.pick(Math.max(0, Math.min(count - 1, next)));
				this.#top();
				return true;
			}
			case "pageUp":
			case "pageDown":
				// They scroll the details of the request that has the keys.
				if (!focused && page.holds?.()) return false;
				this.scroll(key.id === "pageUp" ? -8 : 8);
				return true;
			case "up":
			case "down":
				if (!focused) return false;
				this.scroll(key.id === "up" ? -1 : 1);
				return true;
			default:
				return false;
		}
	}

	/** A click on the photo. */
	pick(index: number): void {
		untrack(this.stand)?.pick(index);
		this.#top();
	}

	readonly scroll = (by: number): void => {
		if (this.page()?.scroll?.(by)) return;
		this.#follow = false;
		this.#scroll.update(row => Math.max(0, Math.min(this.#max, Math.min(row, this.#max) + by)));
	};

	/** The open page in the chat's place; undefined in the chat. */
	pane(columns: number): FullscreenSidePane | undefined {
		if (!this.page()) return undefined;
		return {
			width: columns,
			preserveTranscriptAnchor: hasTabOnlyFooter(this.place()),
			scroll: this.scroll,
			rows: this.#rows,
		};
	}

	readonly #rows: FullscreenSidePane["rows"] = (columns, rows, paint, theme = labTheme(currentTheme())) => {
		const page = this.page();
		// A blank row under the bar, where there is room for it.
		const lead = rows > 6 ? 1 : 0;
		const height = rows - lead;
		if (!page || height <= 0) return { rows: [] };
		const { width, left: inset } = textColumns(columns, false);
		const body = page.body({ width, height, focused: this.focused(), theme, paint });
		this.#max = Math.max(0, body.rows.length - height);
		let top = Math.min(this.#scroll(), this.#max);
		if (this.#follow && body.reveal) {
			const [from, to] = body.reveal;
			top = Math.max(0, Math.min(this.#max, Math.min(from, Math.max(top, to - height))));
			if (top !== this.#scroll.peek()) queueMicrotask(() => this.#follow && this.#scroll.set(top));
		}
		const margin = " ".repeat(inset);
		const shown = body.rows.slice(top, top + height).map(row => `${margin}${truncate(row, width)}`);
		// What is out of view is said, in the last cell row there is room for.
		const under = body.rows.length - top - height;
		if (under > 0 && shown.length > 1)
			shown[shown.length - 1] = `${margin}${theme.fg("dim", `↓ ${under + 1} more rows · PgDn`)}`;
		return {
			rows: [...Array.from({ length: lead }, () => ""), ...shown],
			actions: body.actions?.flatMap(action =>
				action.row >= top && action.row < top + height - (under > 0 ? 1 : 0)
					? [
							{
								...action,
								row: action.row - top + lead,
								col: action.col + inset,
								// What a click opens or reports comes into view, also after scrolling.
								run:
									page === this.pages.memory || page === this.pages.kiosk
										? () => {
												this.#follow = true;
												action.run();
											}
										: action.run,
							},
						]
					: [],
			),
		};
	};

	dispose(): void {
		this.#close?.();
		this.#close = undefined;
	}
}
