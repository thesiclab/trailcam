import { AsyncLocalStorage } from "node:async_hooks";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import type { ExtensionContext, ToolCallEvent } from "../../extensibility/extensions/types";
import { clip } from "../small-model";
import { line } from "./change-reason";

/** A call with a shorter reason, such as "Writing the file", goes back once for a better one. */
const minReasonWords = 8;
/** A longer reason is cut, so that what the popup asks about stays on its first page. */
const maxReason = 300;
/** What the agent reads when its call goes back for a reason. */
export const giveReason = `Blocked for now: the person decides about this change, and you did not tell them why you want it. Send the same call again, with one or two plain sentences in \`i\`, at least ${minReasonWords} words, written for the person: what the change is for.`;

/** The agent's reason for a call, on one line so that it cannot pass for another line of the popup. */
export function reasonOf({ intent, toolName, input }: ToolCallEvent): string {
	// eval has no `i`: the title of the cell says what it is for.
	const title = toolName === "eval" ? (input as Record<string, unknown>).title : undefined;
	const reason = clip(line(sanitizeText(intent ?? (typeof title === "string" ? title : ""))), maxReason);
	// The agent loop drops the last period of an intent.
	return !reason || /\p{P}$/u.test(reason) ? reason : `${reason}.`;
}

type InSession = { sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId"> };
const keys = new WeakMap<ToolCallEvent, number | bigint>();

/** The same for a call that the agent sends again: its session, tool and input, as they were before any hook. */
export function callKey(event: ToolCallEvent, ctx: InSession): number | bigint {
	let key = keys.get(event);
	if (key === undefined) {
		key = Bun.hash(JSON.stringify([ctx.sessionManager.getSessionId(), event.toolName, event.input]));
		keys.set(event, key);
	}
	return key;
}

const isShort = (event: ToolCallEvent) =>
	event.intent !== undefined && reasonOf(event).split(" ").length < minReasonWords;

/** The calls that went back for a reason, by {@link callKey}: each goes back once. */
const sentBack = new Set<number | bigint>();
function goesBack(key: number | bigint): boolean {
	if (sentBack.has(key)) return false;
	sentBack.add(key);
	return true;
}

/** Whether a call must go back with {@link giveReason}: its reason is too short, and it did not go back before. */
export const lacksReason = (event: ToolCallEvent, ctx: InSession): boolean =>
	isShort(event) && goesBack(callKey(event, ctx));

interface Call {
	id: string;
	toolName: string;
	reason: string;
	/** Set when the reason is too short. */
	short?: number | bigint;
}

/** The latest calls of the agent loop, by session and ID, for the popups that open while they run. */
const calls = new Map<string, Call>();
const maxCalls = 512;
const callOf = (sessionId: string, id: string | null | undefined) =>
	id ? calls.get(`${sessionId}\0${id}`) : undefined;

/** Remember why the agent makes a call. Before any hook sees it. */
export function noteCall(event: ToolCallEvent, ctx: InSession): void {
	if (calls.size >= maxCalls) calls.delete(calls.keys().next().value!);
	const { toolCallId: id, toolName } = event;
	calls.set(`${ctx.sessionManager.getSessionId()}\0${id}`, {
		id,
		toolName,
		reason: reasonOf(event),
		short: isShort(event) ? callKey(event, ctx) : undefined,
	});
}

const popupLine = (reason: string | undefined) => `Why: ${reason || "the agent gave no reason"}`;

/** {@link reasonOf} a call, or of the call it runs inside, such as an eval cell. */
export const reasonFor = (event: ToolCallEvent, ctx: InSession): string =>
	reasonOf(event) || (callOf(ctx.sessionManager.getSessionId(), event.parentToolCallId)?.reason ?? "");

/** The popup's line with the agent's reason. */
export const whyLine = (event: ToolCallEvent, ctx: InSession) => popupLine(reasonFor(event, ctx));

/** The agent's call behind work that goes on after it. Null for work that no agent's call is behind. */
export const causedBy = new AsyncLocalStorage<string | null | undefined>();

/**
 * {@link whyLine} for a popup that opens while the call runs. Undefined when no agent's call is behind it.
 *
 * @throws {Error} with {@link giveReason} when the agent must first say why.
 */
export function whyFor(
	sessionId: string,
	{ toolCallId, toolName, parentToolCallId }: { toolCallId?: string; toolName: string; parentToolCallId?: string },
): string | undefined {
	const cause = causedBy.getStore();
	const call = callOf(sessionId, toolCallId) ?? callOf(sessionId, parentToolCallId) ?? callOf(sessionId, cause);
	if (!call && cause === null) return undefined;
	// What runs inside another call cannot go back: that call is already under way.
	if (call?.short !== undefined && call.id === toolCallId && call.toolName === toolName && goesBack(call.short))
		throw new Error(giveReason);
	return popupLine(call?.reason);
}
