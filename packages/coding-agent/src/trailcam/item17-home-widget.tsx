/** @jsxImportSource @thesiclab/trailcam-tui */
/** The Item 17 Home page as a component, and its mount above the input. It takes no focus: the chat keeps working. */
import { homedir } from "node:os";
import { type Accessor, type JSXNode, onCleanup, signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { InteractiveModeContext } from "../modes/types";
import type { EventBus } from "../utils/event-bus";
import { ITEM17_ASK, ITEM17_STATE, type Item17Home, item17HomeRows, type Item17State } from "./item17-home";
import { findItem17Host } from "./item17-install";

const KEY = "item17-home";

/** The live page. Its container gives the width when it paints, and the height. */
export function Item17HomePage(props: {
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
				return item17HomeRows(
					reading ? { state: reading } : { host: props.host },
					width,
					props.height(),
					currentTheme(),
				);
			}}
		/>
	);
}

/** What to say while no Item 17 extension answers; nothing while one does. */
export function item17Host({
	eventBus,
	session,
}: Pick<InteractiveModeContext, "eventBus" | "session">): Extract<Item17Home, { state?: undefined }>["host"] {
	if (eventBus?.hasListeners(ITEM17_ASK)) return undefined;
	// An extension copy from before this page has its commands but does not answer.
	if (session.extensionRunner?.getCommand("approvals")) return "outdated";
	return findItem17Host(homedir(), process.env)?.state;
}

/** `/item17`: open the page, or close it when it is open. */
export function toggleItem17Home(ctx: Pick<InteractiveModeContext, "eventBus" | "hud" | "session" | "shell">): void {
	const { eventBus: bus, shell } = ctx;
	const { widgets } = ctx.hud;
	if (widgets.above().some(widget => widget.key === KEY)) return widgets.set(KEY, undefined);
	const host = item17Host(ctx);
	widgets.set(KEY, () => (
		<col>
			<canvas paint={width => [currentTheme().fg("borderMuted", "─".repeat(width))]} />
			<Item17HomePage bus={bus} host={host} height={() => Math.floor(shell.size().rows / 2) - 1} />
		</col>
	));
}
