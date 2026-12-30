import { AsyncLocalStorage } from "node:async_hooks";

/** Local to one main-chat request, including its retries. The observer returns only a publication callback. */
type DispatchObserver = ((body: unknown, privateReference: boolean) => () => void) & { receiveOnly?: () => void };
export const dispatchReceipts = new AsyncLocalStorage<DispatchObserver>();
export const preparedReceipt = Symbol("assembled request receipt");
export type ReceiptInit = RequestInit & { [preparedReceipt]?: () => void };

/** Prepare before signing/compression; publish only when the transport actually dispatches. Never passed a private body. */
export function prepareReceipt(body: unknown, privateReference = false): (() => void) | undefined {
	const observer = dispatchReceipts.getStore();
	if (!observer) return;
	try {
		// Attestation turns JSON into UTF-8 bytes; don't decode compressed or binary payloads.
		if (ArrayBuffer.isView(body)) {
			const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
			if (bytes[0] !== 0x7b) return;
			body = new TextDecoder().decode(bytes);
		}
		const value = typeof body === "string" ? JSON.parse(body) : body;
		if (
			!value ||
			typeof value !== "object" ||
			!("messages" in value || "input" in value || "contents" in value || "inferenceConfig" in value)
		)
			return;
		const publish = observer(value, privateReference);
		return () => {
			try {
				publish();
			} catch {
				/* Receipt delivery cannot fail the request. */
			}
		};
	} catch {
		// Diagnostics do not change whether a valid provider request can be sent.
		return;
	}
}
