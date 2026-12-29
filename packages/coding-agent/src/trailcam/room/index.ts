import type { RichTextPart } from "@thesiclab/trailcam-wire";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { wrapTextWithAnsi } from "../../utils/text-width";
import { loadRoomConfig, RoomConfigError, roomConfigPath, setupRoomConfig } from "./config";
import { ROOM_TEXT_LIMIT, RoomConversation } from "./conversation";
import { answerRoom } from "./local";
import { listenPeer } from "./transport";

const messageType = "trailcam-room";
const usage = "/room setup | on | off | status | cancel | reset — see trailcam://room.md";
const rooms = new WeakMap<ExtensionContext["sessionManager"], RoomConversation>();
const addressPattern = /^@([a-z][a-z0-9_-]{0,31})(?=\s|$)\s*/i;

/** Only called from the main terminal composer, before generic input hooks or native agent mentions. */
export function routeRoomDraft(
	session: ExtensionContext["sessionManager"],
	text: string,
	richText: readonly RichTextPart[] | undefined,
	hasMedia: boolean,
	notify: (message: string) => void,
): "local" | "shared" | "both" | "rejected" | undefined {
	const room = rooms.get(session);
	if (!room) return undefined;
	const lead = richText?.find(part =>
		typeof part === "string" ? part.trim() : part.type !== "md" || part.data.trim(),
	);
	// The composer already projects unwrapped paste text. Use it only to recognize
	// a room address; the chip still fails the text-only gate below.
	const leadingPaste = typeof lead === "object" && lead.type === "paste" && !lead.wrapped;
	if (lead !== undefined && typeof lead !== "string" && lead.type !== "md" && !leadingPaste) return undefined;
	const addressText = typeof lead === "string" ? lead : lead?.type === "md" ? lead.data : text;
	const alias = addressPattern.exec(addressText.trimStart())?.[1]?.toLowerCase();
	if (alias === room.config.localAlias) return leadingPaste ? undefined : "local";
	if (alias !== "both" && alias !== room.config.peerAlias) return undefined;

	// Room sharing takes literal text only. Never expand a file path, media, a secret chip or a paste chip here.
	if (hasMedia || richText?.some(part => typeof part !== "string" && part.type !== "md")) {
		notify("Room messages are text-only. Remove attachments or chips, or send this to the local agent instead.");
		return "rejected";
	}
	const body = text.trimStart().replace(addressPattern, "").trim();
	if (!body) notify(`Type a message after @${alias}.`);
	else if (Buffer.byteLength(body) > ROOM_TEXT_LIMIT)
		notify("Room text exceeds 12,000 bytes. Send a shorter message.");
	else if (room.busy) notify("Room is busy. Wait for the exchange or use /room cancel.");
	else {
		void room.send(alias === "both" ? "both" : "peer", body).catch(() => {
			// The conversation reports cancellation, timeout and peer/model failures with attribution.
		});
		return alias === "both" ? "both" : "shared";
	}
	return "rejected";
}

export function cancelRoomDraftExchange(session: ExtensionContext["sessionManager"]): boolean {
	return rooms.get(session)?.cancel() ?? false;
}

export function room(pi: ExtensionAPI): void {
	let revision = 0;
	let connection: { ctx: ExtensionContext; listener: { url: string; stop(): void } } | undefined;

	function stop(): void {
		revision++;
		if (!connection) return;
		const { ctx, listener } = connection;
		connection = undefined;
		rooms.get(ctx.sessionManager)?.close();
		rooms.delete(ctx.sessionManager);
		listener.stop();
	}

	pi.registerMessageRenderer(messageType, (message, _options, theme) => {
		if (typeof message.content !== "string") return undefined;
		const [heading = "Room", ...body] = message.content.split("\n");
		return {
			render(width) {
				return [
					...wrapTextWithAnsi(theme.bold(heading), width),
					...(width > 3 ? body.flatMap(line => wrapTextWithAnsi(line, width - 2).map(row => `  ${row}`)) : []),
				];
			},
		};
	});
	pi.on("session_before_switch", stop);
	pi.on("session_before_branch", stop);
	pi.on("session_before_tree", stop);
	pi.on("session_clear", stop);
	pi.on("session_shutdown", stop);

	pi.registerCommand("room", {
		description: "Pair this terminal with your personal Hermes agent: /room setup, on, off, status, cancel, reset",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (ctx.agent.kind !== "main" || ctx.mode !== "tui" || !ctx.hasUI) return;
			const file = roomConfigPath();
			const current = rooms.get(ctx.sessionManager);
			switch (args.trim()) {
				case "":
				case "status":
					ctx.ui.notify(
						connection && current
							? `Room on${current.busy ? " (exchange running)" : ""}: @${current.config.localAlias}, @${current.config.peerAlias}, @both. A2A: ${connection.listener.url}`
							: `Room off. ${usage}`,
						"info",
					);
					return;
				case "setup":
					try {
						const created = await setupRoomConfig(file);
						ctx.ui.notify(
							`${created ? "Created" : "Pairing file already exists:"} ${file}. Edit it privately; setup: trailcam://room.md.`,
							"info",
						);
					} catch {
						ctx.ui.notify(
							"Could not create your private room.json. Check your Trailcam agent directory.",
							"error",
						);
					}
					return;
				case "off":
					stop();
					ctx.ui.notify("Room off.", "info");
					return;
				case "cancel":
					if (!current?.cancel()) ctx.ui.notify("No room exchange to cancel.", "info");
					return;
				case "reset":
					if (!current) return ctx.ui.notify("Room off. Use /room on to start.", "info");
					current.reset();
					ctx.ui.notify("Room dialogue reset. The visible transcript is unchanged.", "info");
					return;
				case "on":
					if (current) return ctx.ui.notify("Room already on. Use /room off before changing the pairing.", "info");
					break;
				default:
					return ctx.ui.notify(usage, "warning");
			}

			const attempt = ++revision;
			const sessionId = ctx.sessionManager.getSessionId();
			try {
				const config = await loadRoomConfig(file);
				if (revision !== attempt || ctx.sessionManager.getSessionId() !== sessionId) return;
				const conversation = new RoomConversation(
					config,
					(heading, text) => {
						if (rooms.get(ctx.sessionManager) !== conversation || ctx.sessionManager.getSessionId() !== sessionId)
							return;
						pi.sendMessage({
							customType: messageType,
							content: `Room · ${heading}${text ? `\n${text}` : ""}`,
							display: true,
							excludeFromContext: true,
						});
					},
					(input, signal) =>
						answerRoom(
							{ model: ctx.models.current(), modelRegistry: ctx.modelRegistry },
							config.localAlias,
							input,
							signal,
						),
				);
				const listener = listenPeer({
					hostname: "127.0.0.1",
					port: config.listenPort,
					tokenSha256: config.inboundTokenSha256,
					name: config.localAlias,
					isBusy: () => conversation.busy,
					receive: (text, contextId, signal) => conversation.receive(text, contextId, signal),
				});
				rooms.set(ctx.sessionManager, conversation);
				connection = { ctx, listener };
				ctx.ui.notify(`Room on: @${config.localAlias}, @${config.peerAlias}, @both. A2A: ${listener.url}`, "info");
			} catch (error) {
				if (revision !== attempt) return;
				ctx.ui.notify(
					error instanceof RoomConfigError
						? error.message
						: "Cannot open the room's loopback listener. Check listenPort in room.json and whether another room is on.",
					"error",
				);
			}
		},
	});
}
