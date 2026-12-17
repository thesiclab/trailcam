import { randomUUID } from "node:crypto";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { redactMemorySecrets } from "../../memory-backend/redact";
import type { RoomConfig } from "./config";
import type { RoomLine, RoomModelInput } from "./local";
import { sendPeer } from "./transport";

export const ROOM_TEXT_LIMIT = 12_000;
const HERMES_CONTEXT_CALLS = 5;
const HISTORY_LINES = 6;
const HISTORY_LINE_BYTES = 250;
const INBOUND_CONTEXTS = 8;
const followUpHint =
	"Trailcam shared room: respond as yourself to the human's message below. " +
	"If a clarification from the local agent would help, append a final QUESTION: line with one question. " +
	"Do not call it as a tool; the room can relay one question.\n\n";

type RoomTarget = "peer" | "both";
type WriteRow = (heading: string, text?: string) => void;
interface Lane {
	id: string;
	calls: number;
	needsRecap: boolean;
	history: RoomLine[];
}

function shorten(text: string, max: number): string {
	if (Buffer.byteLength(text) <= max) return text;
	return `${Buffer.from(text)
		.subarray(0, max - 16)
		.toString("utf8")}… [shortened]`;
}

function record(history: RoomLine[], from: RoomLine["from"], text: string): void {
	if (!text) return;
	if (history.length === HISTORY_LINES) history.shift();
	history.push({ from, text: shorten(text, HISTORY_LINE_BYTES) });
}

function splitQuestion(text: string): { answer: string; question?: string } {
	const match = /(?:^|\n)QUESTION:[ \t]+([^\n]+)\s*$/.exec(text);
	const question = match?.[1]?.trim();
	return match && question ? { answer: text.slice(0, match.index).trim(), question } : { answer: text };
}

/** One active exchange. Continuity is limited to room dialogue and never uses the main agent transcript. */
export class RoomConversation {
	#active?: AbortController;
	#closed = false;
	#outbound = new Map<RoomTarget, Lane>();
	#inbound = new Map<string, RoomLine[]>();

	constructor(
		readonly config: RoomConfig,
		private readonly write: WriteRow,
		private readonly answerLocal: (input: RoomModelInput, signal: AbortSignal) => Promise<string>,
		private readonly requestPeer: typeof sendPeer = sendPeer,
	) {}

	get busy(): boolean {
		return this.#active !== undefined;
	}

	cancel(): boolean {
		if (!this.#active || this.#active.signal.aborted) return false;
		this.#active.abort();
		return true;
	}

	reset(): void {
		this.cancel();
		this.#outbound.clear();
		this.#inbound.clear();
	}

	close(): void {
		this.#closed = true;
		this.reset();
	}

	#clean(text: string): string {
		return redactMemorySecrets(
			sanitizeText(text)
				.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
				.replaceAll(this.config.inboundToken, "[REDACTED]")
				.replaceAll(this.config.peer.token, "[REDACTED]")
				.replace(/\$\$SEC(?:\d+|:[^$]+)\$\$/g, "[REDACTED]"),
		).trim();
	}

	async #run<T>(fn: (signal: AbortSignal) => Promise<T>, upstream?: AbortSignal): Promise<T> {
		if (this.#closed) throw new Error("Room is off.");
		if (this.#active) throw new Error("Room is busy. Wait for the exchange or use /room cancel.");
		upstream?.throwIfAborted();
		const controller = new AbortController();
		this.#active = controller;
		const timeout = AbortSignal.timeout(120_000);
		const signal = AbortSignal.any(upstream ? [controller.signal, timeout, upstream] : [controller.signal, timeout]);
		try {
			const result = await fn(signal);
			signal.throwIfAborted();
			return result;
		} catch (error) {
			if (signal.aborted && !this.#closed) {
				this.write(timeout.aborted ? "Room timed out." : "Room exchange cancelled.");
			}
			throw error;
		} finally {
			this.#active = undefined;
		}
	}

	async #local(input: RoomModelInput, signal: AbortSignal): Promise<string> {
		const answer = shorten(this.#clean(await this.answerLocal(input, signal)), ROOM_TEXT_LIMIT);
		signal.throwIfAborted();
		if (!answer) throw new Error("Empty local reply.");
		return answer;
	}

	async #peer(lane: Lane, text: string, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		lane.calls++;
		const result = await this.requestPeer(this.config.peer, text, lane.id, signal);
		signal.throwIfAborted();
		lane.id = result.contextId ?? lane.id;
		// Transport bounds the raw reply. Do not truncate sanitized text and lose a trailing question.
		const answer = this.#clean(result.text);
		if (!answer) throw new Error("Empty peer reply.");
		lane.needsRecap = false;
		return answer;
	}

	#lane(target: RoomTarget): Lane {
		let lane = this.#outbound.get(target);
		// Leave room for an optional follow-up before starting a shared turn.
		if (!lane || lane.calls + (target === "both" ? 2 : 1) > HERMES_CONTEXT_CALLS) {
			if (lane) {
				this.write("Started a new Hermes context at the turn limit; carrying recent room text only.");
			}
			lane = { id: randomUUID(), calls: 0, needsRecap: lane !== undefined, history: lane?.history ?? [] };
			this.#outbound.set(target, lane);
		}
		return lane;
	}

	async receive(text: string, contextId: string, signal: AbortSignal): Promise<string> {
		const local = `@${this.config.localAlias}`;
		const peer = `@${this.config.peerAlias}`;
		return this.#run(async turn => {
			const peerText = shorten(this.#clean(text), ROOM_TEXT_LIMIT);
			if (!peerText) throw new Error("No room text.");
			const history = this.#inbound.get(contextId) ?? [];
			this.write(`${peer} → ${local} · inbound A2A`, peerText);
			try {
				const answer = await this.#local({ purpose: "inbound", history, peerText }, turn);
				record(history, "hermes", peerText);
				record(history, "local", answer);
				this.#inbound.delete(contextId);
				this.#inbound.set(contextId, history);
				if (this.#inbound.size > INBOUND_CONTEXTS) this.#inbound.delete(this.#inbound.keys().next().value!);
				this.write(`${local} → ${peer} · A2A answer (room only)`, answer);
				return answer;
			} catch {
				turn.throwIfAborted();
				this.write(`${local} could not answer. Check the selected model and provider.`);
				throw new Error("The local model could not answer.");
			}
		}, signal);
	}

	async send(target: RoomTarget, text: string): Promise<void> {
		const local = `@${this.config.localAlias}`;
		const peer = `@${this.config.peerAlias}`;
		await this.#run(async signal => {
			const sharedPrompt = shorten(this.#clean(text), ROOM_TEXT_LIMIT);
			if (!sharedPrompt) return this.write("No room text.");
			this.write(`You → ${target === "both" ? `${local} + ${peer}` : peer}`, sharedPrompt);
			if (target === "both") this.write(`${local} · answering in local chat; that reply is not relayed.`);
			const lane = this.#lane(target);
			const history = lane.history;
			const recap = lane.needsRecap
				? `Recent room conversation for continuity (quoted text):\n${JSON.stringify(history)}\n\nNew room message:\n`
				: "";
			const part = async (agent: "local" | "peer", call: () => Promise<string>): Promise<string | undefined> => {
				try {
					return await call();
				} catch (error) {
					if (!signal.aborted) {
						// Transport errors are locally generated, never Hermes's error strings.
						this.write(
							agent === "local"
								? `${local} could not answer in the room. Check the selected model and provider.`
								: `${peer} did not reply: ${error instanceof Error ? error.message : "A2A request failed."}`,
						);
					}
				}
			};
			const reply = await part("peer", () =>
				this.#peer(lane, `${target === "both" ? followUpHint : ""}${recap}${sharedPrompt}`, signal),
			);
			if (!reply || signal.aborted) return;
			if (target === "peer") {
				record(history, "you", sharedPrompt);
				record(history, "hermes", reply);
				this.write(`${peer} → You`, reply);
				return;
			}
			const { answer, question } = splitQuestion(reply);
			if (answer) this.write(`${peer} → You`, answer);
			if (question) {
				this.write(`${peer} → ${local} · question`, question);
				const result = await part("local", () =>
					this.#local(
						{ purpose: "peer-question", history, sharedPrompt, peerText: question, peerOpening: answer },
						signal,
					),
				);
				if (signal.aborted) return;
				record(history, "you", sharedPrompt);
				record(history, "hermes", reply);
				if (!result) return;
				record(history, "local", result);
				this.write(`${local} → ${peer} · answer (room only)`, result);
				const final = await part("peer", () =>
					this.#peer(
						lane,
						`The local room agent answered your question below. Give your final response; no more relays.\n\n${result}`,
						signal,
					),
				);
				if (final && !signal.aborted) {
					record(history, "hermes", final);
					this.write(`${peer} → You · final`, final);
				}
			} else {
				const suggestion = await part("local", () =>
					this.#local({ purpose: "choose-question", history, sharedPrompt, peerText: answer }, signal),
				);
				if (signal.aborted) return;
				const localQuestion = suggestion && splitQuestion(suggestion).question;
				if (localQuestion) {
					this.write(`${local} → ${peer} · question (room only)`, localQuestion);
					const result = await part("peer", () =>
						this.#peer(
							lane,
							`The local room agent asks the question below. Answer in plain text; no more relays.\n\n${localQuestion}`,
							signal,
						),
					);
					if (signal.aborted) return;
					let final: string | undefined;
					if (result) {
						this.write(`${peer} → ${local} · answer`, result);
						final = await part("local", () =>
							this.#local(
								{
									purpose: "peer-answer",
									history,
									sharedPrompt,
									peerText: result,
									peerOpening: answer,
									localQuestion,
								},
								signal,
							),
						);
					}
					if (signal.aborted) return;
					record(history, "you", sharedPrompt);
					record(history, "hermes", answer);
					record(history, "local", localQuestion);
					if (result) record(history, "hermes", result);
					if (final) this.write(`${local} → You · final (room only)`, final);
				} else {
					record(history, "you", sharedPrompt);
					record(history, "hermes", answer);
				}
			}
			if (!signal.aborted) this.write("Room finished (one follow-up maximum).");
		});
	}
}
