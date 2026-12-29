/**
 * The question behind the composer's next-message guess: a short system text and the last few messages,
 * sent to a small model of the chat model's own company, or to the model the user set as `modelRoles.tiny`.
 */
import { isExcludedFromContext } from "@thesiclab/trailcam-agent-core";
import type { AssistantMessage, Model } from "@thesiclab/trailcam-ai";
import { withCredentialRedaction } from "@thesiclab/trailcam-ai/providers/transform-messages";
import { prompt } from "@thesiclab/trailcam-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { normalizeModelPatternList, resolveModelOverride } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import systemPrompt from "../prompts/system/next-message-system.md" with { type: "text" };
import questionPrompt from "../prompts/system/next-message-user.md" with { type: "text" };
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { typedText } from "../trailcam/essence/learning-slice";
import { finalText } from "../trailcam/essence/transcript";
import { clip, masker, ollamaCloud, ownSmallModel, sameCompany, verifiedAddress } from "../trailcam/small-model";
import type { AgentSession } from "./agent-session";
import { withoutPrivateTurnHistory } from "./collab-private-turn";
import { COMPOSER_PREDICTION_SKIP_REPLY, MAX_PREDICTION_CHOICES } from "./composer-prediction";
import { completeSideRequest } from "./side-request";

/** The person's own messages that are sent, newest last, each with the last reply before it. */
const TYPED_MESSAGES = 6;
/** The most characters kept of one typed message, of the reply being answered, and of an earlier reply. */
const TYPED_CHARS = 500;
const LAST_REPLY_CHARS = 2_500;
const EARLIER_REPLY_CHARS = 300;
/** Leaves room for a model that thinks although it is asked not to. */
const MAX_TOKENS = 1_024;

/**
 * The model that guesses: the user's `modelRoles.tiny`, else a small model of the chat model's own company, else the
 * chat model. Only an exact `provider/model-id` in the user's own settings counts: a project, a role alias or a loose
 * name must not send messages to a company the user never named. With `models.offline`, never Ollama's cloud.
 */
export function predictionModel(
	session: Pick<AgentSession, "model" | "modelRegistry" | "settings">,
): Model | undefined {
	const { model: chat, modelRegistry, settings } = session;
	if (!chat) return;
	const { model } = resolveModelOverride(
		normalizeModelPatternList(settings.grantAuthority().getModelRole("tiny")),
		{ getAvailable: () => roleCandidatePool("tiny", settings, modelRegistry) },
		settings,
		{ exactOnly: true },
	);
	const offline = cfgOffline.get(settings);
	if (model && (!offline || sameCompany(model, chat, settings))) return model;
	if (verifiedAddress(chat)) return ownSmallModel({ model: chat, modelRegistry }, settings);
	return offline && ollamaCloud(chat) ? undefined : chat;
}

/**
 * The last few messages as one question, masked before they are cut; undefined when there is no typed message
 * or no reply to answer. Tool calls and results, attachments, pastes, commands and hidden notes are left out, and
 * private turns while a collab guest is connected.
 */
export function predictionQuestion(
	session: Pick<AgentSession, "messages" | "obfuscator" | "sessionManager">,
): string | undefined {
	const { obfuscator } = session;
	const mask = masker({
		redactJobLabel: text => obfuscator?.withOutputRedaction(() => obfuscator.obfuscate(text)) ?? text,
	});
	const messages = withoutPrivateTurnHistory(session.sessionManager, session.messages);
	// With the reply itself hidden, a guess would answer an older one.
	const isReply = (message: { role: string }) => message.role === "assistant";
	if (messages.findLast(isReply) !== session.messages.findLast(isReply)) return;
	const turns: { who: "person" | "assistant"; text: string }[] = [];
	let typed = 0;
	let replies = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (isExcludedFromContext(message)) continue;
		if (message.role === "user") {
			if (typed === TYPED_MESSAGES) break;
			// Without a document it did not come from the composer: a loop's repeat, a built-in command's prompt, an extension.
			const text = message.richText && typedText(message);
			if (!text) continue;
			turns.push({ who: "person", text: clip(mask(text), TYPED_CHARS) });
			typed++;
		} else if (message.role === "assistant" && turns.at(-1)?.who !== "assistant") {
			const text = finalText(message);
			if (!text.trim()) continue;
			turns.push({ who: "assistant", text: clip(mask(text), replies ? EARLIER_REPLY_CHARS : LAST_REPLY_CHARS) });
			replies++;
		}
	}
	if (!typed || !replies) return;
	return prompt.render(questionPrompt, { turns: turns.reverse() });
}

/** Ask `model` once; `onUsage` receives the answer, a failed one included. Throws when it failed or was stopped. */
export function requestPrediction(
	session: AgentSession,
	model: Model,
	question: string,
	alternatives: boolean,
	signal: AbortSignal,
	onUsage: (message: AssistantMessage) => void,
): Promise<AssistantMessage | undefined> {
	const { settings, sessionId } = session;
	return withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
		completeSideRequest(
			{
				settings,
				modelRegistry: session.modelRegistry,
				sessionId: () => sessionId,
				telemetry: () => session.agent.telemetry,
				costGate: () => session.costGate,
				prepareStreamOptions: (options, provider) => session.prepareSimpleStreamOptions(options, provider),
				onUsage,
			},
			{
				role: model,
				systemPrompt: prompt.render(systemPrompt, {
					skip: COMPOSER_PREDICTION_SKIP_REPLY,
					choices: alternatives ? MAX_PREDICTION_CHOICES : undefined,
				}),
				prompt: question,
				maxTokens: MAX_TOKENS,
				routingSessionId: `${sessionId}-composer-prediction`,
				oneshotKind: "composer_prediction",
			},
			signal,
		),
	);
}
