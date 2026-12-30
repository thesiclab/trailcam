import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { Model, StreamOptions } from "@thesiclab/trailcam-ai";
import { CONTEXT_NOTES_ENTRY_TYPE } from "./context-notes";
import { isUserWrittenPrompt } from "./messages";
import {
	bindPrivateChatReference,
	getPrivateChatReference,
	type IncludePrivateSource,
	privateChatBaseUrl,
} from "./private-chat-reference";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

type Session = Pick<SessionManager, "getSessionId">;
const rooms = new WeakMap<Session, () => boolean>();
const turns = new WeakMap<Session, { sessionId: string; privateId?: string; notified: boolean }>();

export function observeCollabGuests(session: Session, connected: () => boolean): () => void {
	rooms.set(session, connected);
	return () => {
		if (rooms.get(session) === connected) rooms.delete(session);
	};
}

/**
 * Decide before even the prompt is emitted. A public run can never acquire a grant halfway through.
 * A turn that can see private memory or private history is itself private unless a guest is connected.
 */
export function beginCollabTurn(session: Pick<SessionManager, "getSessionId" | "getEntriesView">): void {
	if (!getPrivateChatReference(session) && !session.getEntriesView().some(entry => entry.privateTurn)) {
		turns.delete(session);
		return;
	}
	turns.set(session, {
		sessionId: session.getSessionId(),
		privateId: rooms.get(session)?.() ? undefined : crypto.randomUUID(),
		notified: false,
	});
}

export function endCollabTurn(session: Session): void {
	turns.delete(session);
}

export function privateTurnId(session: Session): string | undefined {
	const turn = turns.get(session);
	return turn && turn.sessionId === session.getSessionId() ? turn.privateId : undefined;
}

/** Even a room with no guests is not the owner's standalone session. */
export function collabRoomOpen(session: Session): boolean {
	return rooms.has(session);
}

/** Whether a collab guest is connected now. Private turns stay out of anything a guest can see. */
export function collabGuestConnected(session: Session): boolean {
	return !!rooms.get(session)?.();
}

/** A run that started shared remains shared even after the last guest leaves. */
export function shouldHidePrivateTurnHistory(session: Session): boolean {
	const turn = turns.get(session);
	return (!!turn && turn.sessionId === session.getSessionId() && !turn.privateId) || collabGuestConnected(session);
}

export function bindCollabSafeReference(
	session: Session,
	model: Model,
	notify: (message: string) => void,
	include?: IncludePrivateSource,
): StreamOptions["privateChat"] {
	const turn = turns.get(session);
	if (!turn || turn.sessionId !== session.getSessionId()) return undefined;
	const allowed = () => {
		if (turns.get(session) !== turn) return false;
		if (turn.privateId && !rooms.get(session)?.()) return true;
		if (!turn.notified) {
			turn.notified = true;
			notify("Private memory omitted: a collab guest is connected.");
		}
		return false;
	};
	if (!allowed()) return undefined;
	const grant = bindPrivateChatReference(session, model, notify, include);
	return grant && { ...grant, read: (...args) => (allowed() ? grant.read(...args) : undefined) };
}

// SessionManager owns this append-only view; load, rewrite, rollback and fork replace the array.
// Index only private message timestamps (including custom rows rebuilt with their original timestamp).
const history = new WeakMap<readonly SessionEntry[], { scanned: number; times?: Map<string, string | null> }>();

function messageKey(role: AgentMessage["role"], timestamp: number): string {
	return `${role === "hookMessage" ? "custom" : role}:${timestamp}`;
}

/**
 * While a collab guest is connected, or during a run that started public, a shared turn, side request or later chat
 * must not let the model quote an earlier private answer. Otherwise the owner sees their whole history, summaries
 * included.
 */
export function withoutPrivateTurnHistory(
	session: SessionManager,
	messages: AgentMessage[],
	keepTurn?: string,
	keepPromptOnly = false,
): AgentMessage[] {
	if (!shouldHidePrivateTurnHistory(session)) return messages;
	const entries = session.getEntriesView();
	let index = history.get(entries);
	if (!index) history.set(entries, (index = { scanned: 0 }));
	for (; index.scanned < entries.length; index.scanned++) {
		const entry = entries[index.scanned];
		if (!entry.privateTurn) continue;
		// Saved context notes come back as a custom message with their entry's timestamp.
		const notes = entry.type === "custom" && entry.customType === CONTEXT_NOTES_ENTRY_TYPE;
		if (entry.type !== "message" && entry.type !== "custom_message" && !notes) continue;
		const key =
			entry.type === "message"
				? messageKey(entry.message.role, entry.message.timestamp)
				: messageKey("custom", Date.parse(entry.timestamp));
		const times = (index.times ??= new Map());
		const previous = times.get(key);
		// Two distinct turns can share a millisecond. Ambiguous ownership never grants replay.
		times.set(key, previous === undefined || previous === entry.privateTurn ? entry.privateTurn : null);
	}
	const times = index.times;
	if (!times) return messages;
	let filtered: AgentMessage[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		let message = messages[i];
		const owner = times.get(messageKey(message.role, message.timestamp));
		if (
			message.role === "compactionSummary" ||
			message.role === "branchSummary" ||
			(owner !== undefined && (owner !== keepTurn || (keepPromptOnly && !isUserWrittenPrompt(message))))
		) {
			filtered ??= messages.slice(0, i);
			continue;
		}
		if (message.role === "user" && message.replyTo && session.getEntry(message.replyTo.id)?.privateTurn) {
			filtered ??= messages.slice(0, i);
			const { replyTo: _replyTo, reaction: _reaction, ...plain } = message;
			message = plain;
		}
		filtered?.push(message);
	}
	return filtered ?? messages;
}

/**
 * The branch as the current turn may read it: when {@link shouldHidePrivateTurnHistory}, without private turns and
 * without the summaries and titles that can quote them.
 */
export function collabSafeBranch(
	session: Pick<SessionManager, "getBranch" | "getEntries"> & Partial<Session>,
): SessionEntry[] {
	const branch = session.getBranch();
	if (!shouldHidePrivateTurnHistory(session as Session)) return branch;
	if (!session.getEntries().some(entry => entry.privateTurn)) return branch;
	return branch.filter(
		entry =>
			!entry.privateTurn &&
			entry.type !== "compaction" &&
			entry.type !== "branch_summary" &&
			entry.type !== "title_change",
	);
}

export function collabSafeContext(
	session: SessionManager,
	messages: AgentMessage[],
	model: Model | undefined,
): AgentMessage[] {
	const turn = privateTurnId(session);
	if (!turn) return withoutPrivateTurnHistory(session, messages);
	const source = getPrivateChatReference(session);
	const baseUrl = model && privateChatBaseUrl(model);
	const approved =
		baseUrl &&
		source?.model === `${model.provider}/${model.id}` &&
		source.endpoint === new Bun.CryptoHasher("sha256").update(baseUrl).digest("hex");
	return withoutPrivateTurnHistory(session, messages, turn, !approved || !!rooms.get(session)?.());
}
