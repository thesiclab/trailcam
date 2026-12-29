/** @jsxImportSource @thesiclab/trailcam-tui */
/** The Item 17 pages as a component, and their mount above the input. They take no focus: the chat keeps working. */
import { homedir } from "node:os";
import { type Accessor, type JSXNode, onCleanup, signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { InteractiveModeContext } from "../modes/types";
import type { EventBus } from "../utils/event-bus";
import { item17DoorsRows } from "./item17-doors-page";
import { ITEM17_ASK, ITEM17_STATE, type Item17Home, item17HomeRows, type Item17State } from "./item17-home";
import { findItem17Host } from "./item17-install";

const KEY = "item17";
const PAGES = { home: item17HomeRows, doors: item17DoorsRows };

export type Item17PageName = keyof typeof PAGES;

/** One live page. Its container gives the width when it paints, and the height. */
export function Item17Page(props: {
	readonly page: Item17PageName;
	readonly bus: EventBus | undefined;
	/** What to say while no Item 17 extension answers. */
	readonly host: Extract<Item17Home, { state?: undefined }>["host"];
	readonly height: Accessor<number>;
}): JSXNode {
	const { bus } = props;
	const state = signal<Item17State | undefined>(undefined);
	// The extension of this same process validates what it reads before it sends it.
	const stop = bus?.on(ITEM17_STATE, data => state.set(data as Item17State));
	onCleanup(() => stop?.());
	bus?.emit(ITEM17_ASK, undefined);
	return (
		<canvas
			paint={width => {
				const reading = state();
				return PAGES[props.page](
					reading ? { state: reading } : { host: props.host },
					width,
					props.height(),
					currentTheme(),
				);
			}}
		/>
	);
}

/** Show `page`. Without one: close the page that is open, or open Home. */
export function showItem17Page(
	ctx: Pick<InteractiveModeContext, "eventBus" | "hud" | "session" | "shell">,
	page?: Item17PageName,
): void {
	const { eventBus: bus, shell } = ctx;
	const { widgets } = ctx.hud;
	if (!page && widgets.above().some(widget => widget.key === KEY)) return widgets.set(KEY, undefined);
	// An extension copy from before this page has its commands but does not answer.
	const host = bus?.hasListeners(ITEM17_ASK)
		? undefined
		: ctx.session.extensionRunner?.getCommand("approvals")
			? "outdated"
			: findItem17Host(homedir(), process.env)?.state;
	widgets.set(KEY, () => (
		<col>
			<canvas paint={width => [currentTheme().fg("borderMuted", "─".repeat(width))]} />
			<Item17Page page={page ?? "home"} bus={bus} host={host} height={() => Math.floor(shell.size().rows / 2) - 1} />
		</col>
	));
}
