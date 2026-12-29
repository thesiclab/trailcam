/** Item 17 Home as a page of the fullscreen panel (`ui/scene/page.ts`). */
import { computed, signal } from "@thesiclab/trailcam-tui";
import type { ScenePage, StandView } from "../ui/scene/page";
import { clock, ITEM17_ASK, ITEM17_STATE, type Item17Home, item17HomeRows, type Item17State } from "./item17-home";
import { askItem17, type Item17Context } from "./item17-home-widget";

/** One built thing: a light burns in it while it is on or open. */
const thing = (name: string, shape: StandView["shape"], lit: boolean, fact: string): StandView => ({
	name,
	shape,
	fact,
	lit,
	status: lit ? "done" : "cancelled",
	size: 0.6,
	grown: 1,
});

/** What stands on the photo. A value that is unknown has no thing: a dark one would say closed or off. */
function things({ approvals, sas, doors }: Item17State, now = Date.now()): StandView[] {
	const out: StandView[] = [];
	if (approvals) {
		const until = approvals.windowUntil ?? 0;
		out.push(thing("Window", "lantern", until > now, until > now ? `until ${clock(until)}` : "closed"));
	}
	if (sas && (!sas.on || sas.until > now))
		out.push(thing("Sas Mode", "tower", sas.on, sas.on ? `until ${clock(sas.until)}` : "off"));
	if (doors !== undefined) out.push(thing("Doors", "gate", doors > 0, String(doors)));
	return out;
}

/**
 * Home for the panel. It listens to the extension from its creation until the session ends, so its tab can say that
 * something waits while another page is open. The extension clears its values itself when the session switches.
 */
export function item17ScenePage(ctx: Item17Context): ScenePage {
	const home = signal<Item17Home>({ host: "checking" });
	const stop = ctx.eventBus?.on(ITEM17_STATE, data => home.set({ state: data as Item17State }));
	let stopAsking: (() => void) | undefined;
	ctx.session.addDisposer(() => {
		stop?.();
		stopAsking?.();
		home.set({ host: "checking" });
	});
	ctx.eventBus?.emit(ITEM17_ASK, undefined);
	const standing = computed(() => things(home().state ?? {}));
	const count = (): number => standing().length;
	const at = signal(0);
	// A computed value: the tabs are drawn again when this changes, not at every reading.
	const flag = computed(() => (home().state?.approvals?.waiting.length ? "!" : ""));
	return {
		stand: {
			count,
			// Things come and go with what is known.
			picked: () => Math.min(at(), count() - 1),
			view: index => standing()[index]!,
			pick: index => at.set(index),
		},
		// The panel scrolls, so every waiting request is listed.
		body: ({ width, theme }) => ({ rows: item17HomeRows(home(), width, Infinity, theme, Date.now(), "") }),
		open: () => (stopAsking = askItem17(ctx, home)),
		flag,
	};
}
