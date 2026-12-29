import type { AudioContent, ImageContent } from "@thesiclab/trailcam-ai";
import { isShareDelete } from "../slash-commands/helpers/parse";
import type { Args } from "./args";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	fileAudios?: AudioContent[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialAudios?: AudioContent[];
	/** Offset where the first positional message begins; preceding text is attachment or stdin data. */
	commandStart?: number;
}

/** `/share delete <link>` typed without quotes arrives as separate words: make the rest of the line one message again. */
function joinShareDelete(messages: string[]): void {
	const start = messages.findIndex(message => /^\/share(?=[\s:]|$)/.test(message));
	if (start === -1 || /[\s:]delete\s+\S/i.test(messages[start]!)) return;
	const joined = messages.slice(start).join(" ");
	if (isShareDelete(joined)) messages.splice(start, Infinity, joined);
}

/**
 * Combine startup prompt sources while retaining where positional text begins. A `/share delete` stays in
 * `parsed.messages`, where both modes run it locally.
 */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	fileAudios,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	joinShareDelete(parsed.messages);
	const hasMedia = (fileImages?.length ?? 0) > 0 || (fileAudios?.length ?? 0) > 0;
	const hasInitialContext = stdinContent !== undefined || fileText !== undefined || hasMedia;
	if (!hasInitialContext) {
		return {
			initialImages: undefined,
			initialAudios: undefined,
		};
	}

	let body = "";
	if (fileText !== undefined) {
		body += fileText;
	}

	const commandText = isShareDelete(parsed.messages[0] ?? "") ? undefined : parsed.messages.shift();
	if (commandText !== undefined) {
		body += commandText;
	}

	const initialMessage =
		stdinContent !== undefined
			? body.length > 0
				? `${stdinContent}\n${body}`
				: stdinContent
			: body.length > 0
				? body
				: hasMedia
					? ""
					: undefined;

	return {
		initialMessage,
		commandStart: (initialMessage?.length ?? 0) - (commandText?.length ?? 0),
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
		initialAudios: fileAudios && fileAudios.length > 0 ? fileAudios : undefined,
	};
}
