import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "../../extensibility/extensions/types";
import { handlerScope } from "../../extensibility/extensions/handler-scope";
import type { ThreadId } from "../../thread/identity";
import type { ThreadService } from "../../thread/services";

type Ask = (title: string, options: string[], signal?: AbortSignal) => Promise<string | undefined>;
type Tell = (text: string) => void | Promise<void>;

let screen: ExtensionUIContext | undefined;
/** What {@link tellUserOnce} has said in the session on the screen. */
const told = new Set<string>();

/** The main session's screen. Undefined without one, and in worker threads. */
export function mainScreen(): ExtensionUIContext | undefined {
	return screen;
}

/** Let questions show on this session's screen. For the main session only. */
export function bindMainScreen(pi: ExtensionAPI): void {
	let own: ExtensionUIContext | undefined;
	const bind = (_event: unknown, ctx: ExtensionContext) => {
		// Remote front ends (RPC, ACP) have a UI too, but not the person at this terminal.
		if (!ctx.hasUI || ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
		screen = own = ctx.ui;
		told.clear();
	};
	pi.on("session_start", bind);
	pi.on("session_switch", bind);
	pi.on("session_shutdown", () => {
		if (screen === own) screen = undefined;
	});
}

const askOnScreen: Ask = async (title, options, signal) =>
	screen?.select(title, options, { hostOnly: true, unprompted: true, signal });
const tellOnScreen: Tell = text => {
	if (!screen || told.has(text)) return;
	told.add(text);
	screen.notify(text, "warning");
};
/** A worker thread asks and tells through the main thread. */
let ask = askOnScreen;
let tell = tellOnScreen;

/**
 * Ask the person at the main session's terminal, from a hook in any session. Questions wait for each other, and a
 * tool call's hook does not run out of time meanwhile. Undefined without a screen, or when the person dismisses it.
 */
export async function askUser(title: string, options: string[], signal?: AbortSignal): Promise<string | undefined> {
	const handler = handlerScope.getStore();
	const signals = [signal, handler?.signal].filter(item => item !== undefined);
	handler?.budget?.pause();
	try {
		return await ask(title, options, signals.length > 1 ? AbortSignal.any(signals) : signals[0]);
	} finally {
		handler?.budget?.resume();
	}
}

/** Tell the person at the main session's terminal something, from a hook in any session, once in that main session. */
export async function tellUserOnce(text: string): Promise<void> {
	await tell(text);
}

/**
 * Ask the person at this terminal to approve something. Enter alone does not approve. `always` is the text of a choice
 * that also covers later versions.
 */
export async function askApproval(
	ui: ExtensionUIContext,
	title: string,
	always?: string,
): Promise<"once" | "always" | undefined> {
	const once = always ? "Approve this version" : "Approve";
	const options = [once, ...(always ? [always] : []), "Not now"];
	const answer = await ui.select(title, options, { hostOnly: true, initialIndex: options.length - 1 });
	if (answer === undefined) return undefined;
	return answer === once ? "once" : answer === always ? "always" : undefined;
}

const workers = new Map<ThreadId, AbortController>();

/** Brings the questions and notices of worker threads to the main thread. */
export const questionsThreadService: ThreadService = {
	name: "questions",
	globals({ threadId }): { ask: Ask; tell: Tell } {
		const exited = new AbortController();
		workers.set(threadId, exited);
		return {
			ask: (title, options, signal) =>
				askOnScreen(title, options, signal ? AbortSignal.any([signal, exited.signal]) : exited.signal),
			tell: tellOnScreen,
		};
	},
	onWorkerExit({ threadId }) {
		workers.get(threadId)?.abort();
		workers.delete(threadId);
	},
	boot(globals) {
		({ ask, tell } = globals as { ask: Ask; tell: Tell });
	},
};
