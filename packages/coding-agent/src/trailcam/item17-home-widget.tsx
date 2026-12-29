/** @jsxImportSource @thesiclab/trailcam-tui */
/** The Item 17 pages as a component, and their mount above the input. They take no focus: the chat keeps working. */
import { homedir } from "node:os";
import { type Accessor, type JSXNode, onCleanup, type Signal, signal } from "@thesiclab/trailcam-tui";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import type { InteractiveModeContext } from "../modes/types";
import { item17DoorsRows } from "./item17-doors-page";
import { ITEM17_ASK, ITEM17_STATE, type Item17Home, item17HomeRows, type Item17State } from "./item17-home";
import { checkItem17Host } from "./item17-install";
import { item17JobsRows } from "./item17-jobs-page";

const KEY = "item17";
const PAGES = { home: item17HomeRows, doors: item17DoorsRows, jobs: item17JobsRows };

export type Item17PageName = keyof typeof PAGES;

export const isItem17Page = (name: string): name is Item17PageName => Object.hasOwn(PAGES, name);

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

/** One live page. Its container gives the width when it paints, and the height. */
export function Item17Page(props: {
	readonly page: Item17PageName;
	readonly ctx: Item17Context;
	readonly height: Accessor<number>;
}): JSXNode {
	const { ctx } = props;
	const home = signal<Item17Home>({ host: "checking" });
	// The extension of this same process validates what it reads before it sends it.
	const stop = ctx.eventBus?.on(ITEM17_STATE, data => home.set({ state: data as Item17State }));
	const stopAsking = askItem17(ctx, home);
	onCleanup(() => {
		stop?.();
		stopAsking();
	});
	return <canvas paint={width => PAGES[props.page](home(), width, props.height(), currentTheme())} />;
}

/** Show `page`. Without one: close the page that is open, or open Home. */
export function showItem17Page(
	ctx: Item17Context & Pick<InteractiveModeContext, "hud" | "shell">,
	page?: Item17PageName,
): void {
	const { widgets } = ctx.hud;
	if (!page && widgets.above().some(widget => widget.key === KEY)) return widgets.set(KEY, undefined);
	widgets.set(KEY, () => (
		<col>
			<canvas paint={width => [currentTheme().fg("borderMuted", "─".repeat(width))]} />
			<Item17Page page={page ?? "home"} ctx={ctx} height={() => Math.floor(ctx.shell.size().rows / 2) - 1} />
		</col>
	));
}
