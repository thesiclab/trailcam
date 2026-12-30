import type { Model, StreamOptions } from "@thesiclab/trailcam-ai";
import { resolveDirectAnthropicBaseUrl } from "@thesiclab/trailcam-ai/providers/anthropic-state";
import { CODEX_BASE_URL } from "@thesiclab/trailcam-catalog/wire/codex";
import type { ReadonlySessionManager } from "./session-manager";
import type { WorkingSource } from "./working-memory";

/** Exact native projection evidence for the host's dispatch observer, never part of source metadata. */
export type IncludePrivateSource = (
	source: WorkingSource,
	detail?: { name: string; text: string; frame: string },
) => boolean;

interface PrivateChatReference {
	model: string;
	/** Without an explicit alias grant only the selected catalog ID may go on the wire. */
	wireModel?: string;
	endpoint: string;
	read(include?: IncludePrivateSource): string | undefined;
}

type Session = Pick<ReadonlySessionManager, "getSessionId">;
const sources = new WeakMap<Session, { sessionId: string; source: PrivateChatReference }>();

export function setPrivateChatReference(session: Session, source: PrivateChatReference | undefined): void {
	if (source) sources.set(session, { sessionId: session.getSessionId(), source });
	else sources.delete(session);
}

export function getPrivateChatReference(session: Session): PrivateChatReference | undefined {
	const entry = sources.get(session);
	return entry?.sessionId === session.getSessionId() ? entry.source : undefined;
}

export function privateChatBaseUrl(model: Model): string | undefined {
	if (model.transport === "pi-native") return undefined;
	if (model.provider === "anthropic" && model.api === "anthropic-messages")
		return resolveDirectAnthropicBaseUrl(model);
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses")
		return model.baseUrl || CODEX_BASE_URL;
	// The ollama provider's address is the user's own: OLLAMA_HOST / OLLAMA_BASE_URL, the models.yml
	// `ollama` provider (written by /login), or the local default.
	if (model.provider === "ollama" && (model.api === "openai-responses" || model.api === "openai-completions"))
		return model.baseUrl || undefined;
	return undefined;
}

export function bindPrivateChatReference(
	session: Session,
	model: Model,
	notify: (message: string) => void,
	include?: IncludePrivateSource,
): StreamOptions["privateChat"] {
	const source = getPrivateChatReference(session);
	if (!source) return undefined;
	let notified = false;
	const omit = (reason: string) => {
		if (!notified) notify(`Private memory omitted: ${reason}.`);
		notified = true;
	};
	if (source.model !== `${model.provider}/${model.id}`) {
		omit("this is not the approved chat model");
		return undefined;
	}
	if (!privateChatBaseUrl(model)) {
		omit("the transport destination cannot be verified");
		return undefined;
	}
	const wireModel = source.wireModel ?? model.id;
	return {
		omit,
		read(provider, id, baseUrl, outboundWireModel) {
			if (
				source.model !== `${provider}/${id}` ||
				outboundWireModel !== wireModel ||
				source.endpoint !== new Bun.CryptoHasher("sha256").update(baseUrl).digest("hex")
			) {
				omit("the outbound destination differs from the approved destination");
				return undefined;
			}
			if (source !== getPrivateChatReference(session)) return undefined;
			return source.read(include);
		},
	};
}
