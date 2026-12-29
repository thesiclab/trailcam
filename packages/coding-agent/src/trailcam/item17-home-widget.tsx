/** @jsxImportSource @thesiclab/trailcam-tui */
/** The Item 17 Home page as a component, and its mount above the input. It takes no focus: the chat keeps working. */
import { homedir } from "node:os";
import { type Accessor, type JSXNode, onCleanup, type Signal, signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { InteractiveModeContext } from "../modes/types";
import { ITEM17_ASK, ITEM17_STATE, type Item17Home, item17HomeRows, type Item17State } from "./item17-home";
import { checkItem17Host } from "./item17-install";

const KEY = "item17-home";

/** What the pages read of the session. */
export type Item17Context = Pick<InteractiveModeContext, "eventBus" | "session">;

/**
 * Ask the Item 17 extension for its state or, without one, look in the background for what this computer says.
 * The result ends that search and drops its answer.
 */
export function askItem17({ eventBus, session }: Item17Context, home: Signal<Item17Home>): () => void {
	const search = new AbortController();
	if (eventBus?.hasListeners(ITEM17_ASK)) eventBus.emit(ITEM17_ASK, undefined);
	// An extension copy from before this page has its commands but does not answer.
	else if (session.extensionRunner?.getCommand("approvals")) home.set({ host: "outdated" });
	else {
		home.set({ host: "checking" });
		void checkItem17Host(homedir(), process.env, search.signal).then(host => {
			// An extension that started meanwhile knows more.
			if (!search.signal.aborted && !home.peek().state) home.set({ host });
		});
	}
	return () => search.abort();
}

/** The live page. Its container gives the width when it paints, and the height. */
export function Item17HomePage(props: { readonly ctx: Item17Context; readonly height: Accessor<number> }): JSXNode {
	const { ctx } = props;
	const home = signal<Item17Home>({ host: "checking" });
	// The extension of this same process validates what it reads before it sends it.
	const stop = ctx.eventBus?.on(ITEM17_STATE, data => home.set({ state: data as Item17State }));
	const stopAsking = askItem17(ctx, home);
	onCleanup(() => {
		stop?.();
		stopAsking();
	});
	return <canvas paint={width => item17HomeRows(home(), width, props.height(), currentTheme())} />;
}

/** `/item17`: open the page, or close it when it is open. */
export function toggleItem17Home(ctx: Item17Context & Pick<InteractiveModeContext, "hud" | "shell">): void {
	const { widgets } = ctx.hud;
	if (widgets.above().some(widget => widget.key === KEY)) return widgets.set(KEY, undefined);
	widgets.set(KEY, () => (
		<col>
			<canvas paint={width => [currentTheme().fg("borderMuted", "─".repeat(width))]} />
			<Item17HomePage ctx={ctx} height={() => Math.floor(ctx.shell.size().rows / 2) - 1} />
		</col>
	));
}
