import type { FetchImpl, Model, StreamOptions } from "../types";
import { getProxyForUrl } from "./proxy";
import { prepareReceipt, preparedReceipt, type ReceiptInit } from "./dispatch-receipt";
import { privateChatBody, usesDefaultTransport } from "./transport-fetch";

/** Installed only on the main Messages/Responses/Chat Completions HTTP call, above signing and compression. */
export function privateChatFetch(
	base: FetchImpl,
	grant: StreamOptions["privateChat"],
	model: Model,
	baseUrl: string,
	target: string,
	transport: FetchImpl | undefined,
): FetchImpl {
	if (!grant) return base;
	if (!usesDefaultTransport(transport)) {
		grant.omit("the custom HTTP transport destination cannot be verified");
		return base;
	}
	return (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url !== target && !(model.api === "anthropic-messages" && url === `${target}?beta=true`))
			return base(input, init);
		try {
			if (init?.method === "POST" && typeof init.body === "string") {
				const destination = new URL(url);
				const host = new Headers(init.headers).get("host");
				// Plain http only to loopback, or to the ollama address the user entered themselves.
				const trustedHttp =
					model.provider === "ollama" ||
					destination.hostname === "localhost" ||
					destination.hostname === "[::1]" ||
					/^127(?:\.\d{1,3}){3}$/.test(destination.hostname);
				if (
					(destination.protocol !== "https:" && !(destination.protocol === "http:" && trustedHttp)) ||
					(host !== null && host.toLowerCase() !== destination.host)
				) {
					grant.omit("the transport authority cannot be verified");
					return base(input, init);
				}
				if (
					("unix" in init && init.unix) ||
					(url.startsWith("http:") &&
						(("proxy" in init && init.proxy) || getProxyForUrl(model.provider, new URL(url))))
				) {
					grant.omit("the proxy destination cannot be verified");
					return base(input, init);
				}
				const body = JSON.parse(init.body);
				const field =
					model.api === "anthropic-messages" || model.api === "openai-completions" ? "messages" : "input";
				if (
					body.model !== (model.requestModelId ?? model.id) ||
					!Array.isArray(body[field]) ||
					body.fallbacks?.length ||
					body.previous_response_id ||
					body.compaction
				) {
					grant.omit("this request permits a fallback or an unverified destination");
				} else {
					const text = grant.read(model.provider, model.id, baseUrl, body.model);
					if (text) {
						// Add a user turn after any leading system/developer prompt. Native compaction
						// stays first, and its immediately following tool results stay ahead of the reference.
						const messages: { role?: unknown; content?: string | { type?: unknown }[] }[] = body[field];
						let at = messages.findIndex(item => item?.role !== "system" && item?.role !== "developer");
						const first = at < 0 ? undefined : messages[at]?.content;
						if (Array.isArray(first) && first[0]?.type === "compaction") {
							at++;
							const next = messages[at];
							if (
								next?.role === "user" &&
								Array.isArray(next.content) &&
								next.content[0]?.type === "tool_result"
							) {
								at++;
							}
						}
						const receipt = prepareReceipt(body, true);
						messages.splice(at < 0 ? messages.length : at, 0, { role: "user", content: text });
						const bound: ReceiptInit & { [privateChatBody]: true } = {
							...init,
							...(receipt && { [preparedReceipt]: receipt }),
							redirect: "manual",
							body: JSON.stringify(body),
							[privateChatBody]: true,
						};
						return base(input, bound).then(response => {
							if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has("location"))
								return response;
							grant.omit("the chat endpoint redirected");
							void response.body?.cancel();
							// Retry the original, reference-free request; the transport keeps its normal redirect and credential policy.
							return base(input, init);
						});
					}
				}
			}
		} catch {
			grant.omit("the private reference could not be prepared");
		}
		return base(input, init);
	};
}
