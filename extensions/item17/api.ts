import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export type Tier = "free" | "window" | "touch";
export interface TierChange {
	v: 2;
	row: string;
	from: Tier;
	to: Tier;
}

export const requestIdPattern = /^q[0-9]{14}-[0-9a-f]{8}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What the terminal may ask the approval service: read state, begin a request, turn Sas Mode on or renew it
 * with the desk YubiKey, or turn it off. It never finishes a ceremony itself.
 */
export type Operation =
	| "reviews"
	| "window/begin"
	| "tiers"
	| "sas/keys"
	| "sas/off"
	| { status: string }
	| { sas: "on" | "renew"; credential: string; minutes?: number }
	| TierChange;

export async function operatorApi(
	origin: string,
	operation: Operation,
	signal: AbortSignal,
	address?: string,
): Promise<unknown> {
	const url = new URL(origin);
	if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Invalid approval origin");
	let route: string;
	let body: string | undefined = "{}";
	let wait = 5000;
	if (typeof operation === "string") {
		if (!["reviews", "window/begin", "tiers", "sas/keys", "sas/off"].includes(operation))
			throw new Error("Unsupported approval operation");
		route = operation;
		if (operation === "tiers") body = undefined;
	} else if ("status" in operation) {
		if (!requestIdPattern.test(operation.status)) throw new Error("Unsupported approval operation");
		route = `status/${operation.status}`;
		body = undefined;
	} else if ("sas" in operation) {
		if (!/^[A-Za-z0-9_-]{16,1023}$/.test(operation.credential)) throw new Error("Unsupported approval operation");
		route = operation.sas === "renew" ? "sas/renew" : "sas/desk";
		body = JSON.stringify({ credential_id: operation.credential, minutes: operation.minutes });
		wait = 60000; // the service waits for the touch
	} else {
		route = "tier/begin";
		body = JSON.stringify({ v: 2, row: operation.row, from: operation.from, to: operation.to });
	}
	const get = body === undefined;
	const received = Promise.withResolvers<IncomingMessage>();
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(wait)]);
	deadline.throwIfAborted();
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const req = httpsRequest(
		url,
		{
			hostname: address ?? hostname,
			servername: address ? hostname : undefined,
			rejectUnauthorized: true,
			path: `/api/${route}`,
			method: get ? "GET" : "POST",
			headers: {
				Host: url.host,
				...(body === undefined
					? {}
					: {
							Origin: origin,
							"Content-Type": "application/json",
							"Content-Length": Buffer.byteLength(body),
						}),
			},
			signal: deadline,
		},
		received.resolve,
	);
	req.on("error", received.reject);
	req.end(body);
	let res: IncomingMessage | undefined;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const maxBytes = 512 * 1024;
	let size = 0;
	let json = "";
	try {
		res = await received.promise;
		// Only Sas endpoints expose structured HTTP errors. Redirects and non-Sas errors still fail closed.
		const sasError =
			route.startsWith("sas/") && res.statusCode !== undefined && res.statusCode >= 400 && res.statusCode < 600;
		if (res.statusCode !== 200 && !sasError) throw new Error("Approval service unavailable");
		if (Number(res.headers["content-length"]) > maxBytes) throw new Error("Oversize approval response");
		for await (const chunk of res) {
			size += chunk.byteLength;
			if (size > maxBytes) throw new Error("Oversize approval response");
			json += decoder.decode(chunk, { stream: true });
		}
		deadline.throwIfAborted();
		const data: unknown = JSON.parse(json + decoder.decode());
		if (sasError && (!isRecord(data) || data.v !== 1 || typeof data.error !== "string" || data.ok === true))
			throw new Error("Approval service unavailable");
		return data;
	} catch (error) {
		deadline.throwIfAborted();
		throw error;
	} finally {
		res?.destroy();
	}
}
