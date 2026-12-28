import type { RichTextPart } from "@thesiclab/trailcam-wire";
import type { OperatorCommand } from "./domain";

// IDs are safe to type, display and embed in host-generated handoff records.
export const projectManagerId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const pmPrefix = /^(\/pm(?=[:\s]|$)[:\s]*|@pm(?=\s|$)\s*)/i;
// Dedicated mode catches prose, not local composer commands. `$HOME` is still prose.
const localPrefix = /^(?:[/@!?]|->|=>|\${1,2}(?=[ \t\n\r]|$))/;

export type ProjectManagerInput = { kind: "command" | "message"; text: string } | { kind: "invalid" };

/** Use the original local composer draft, never one synthesized by input hooks, relays or a model. */
export function projectManagerInput(
	text: string,
	rich: readonly RichTextPart[] | undefined,
	hasMedia: boolean,
	dedicated: boolean,
): ProjectManagerInput | undefined {
	const input = text.trim();
	const prefix = pmPrefix.exec(input)?.[0];
	if (!prefix && (!dedicated || localPrefix.test(input) || !input)) return undefined;
	if (hasMedia || rich?.some(part => typeof part !== "string" && part.type !== "md")) return { kind: "invalid" };
	return { kind: prefix?.startsWith("/") ? "command" : "message", text: input.slice(prefix?.length ?? 0) };
}

export function parseProjectManagerOperator(input: string): OperatorCommand[] | undefined {
	const [command, ...rest] = input.trim().split(/\s+/);
	const [requestId, arg] = rest;
	const tail = (count: number) => input.trim().split(/\s+/).slice(count).join(" ");
	const id = (value: string | undefined): value is string => value !== undefined && projectManagerId.test(value);
	const invalid = () => {
		throw new Error(`Invalid /pm ${command} syntax. Use /pm help.`);
	};
	switch (command) {
		case "grant":
		case "revoke":
			if (!id(requestId) || rest.length < 2 || !rest.slice(1).every(id)) return invalid();
			return rest.slice(1).map(stepId => ({ type: command, requestId, stepId }));
		case "hold":
			if (!id(requestId)) return invalid();
			return [{ type: "hold", requestId, reason: tail(2) || "Held by operator" }];
		case "resume":
			if (!id(requestId) || rest.length !== 1) return invalid();
			return [{ type: "hold", requestId }];
		case "only":
			if (!rest.length || !rest.every(id)) return invalid();
			return [{ type: "focus", requestIds: rest }];
		case "all":
			if (rest.length) return invalid();
			return [{ type: "focus" }];
		case "priority":
			if (!id(requestId) || rest.length > 2 || (arg !== undefined && !id(arg))) return invalid();
			return [{ type: "prioritize", requestId, before: arg }];
		case "answer":
			if (!id(requestId) || !id(arg) || !tail(3)) return invalid();
			return [{ type: "answer", requestId, questionId: arg, answer: tail(3) }];
		case "cancel":
			if (!id(requestId) || !tail(2)) return invalid();
			return [{ type: "cancel", requestId, reason: tail(2) }];
		case "work-board": {
			if (
				!id(requestId) ||
				rest.length > 3 ||
				(rest[2] !== undefined && !["linear", "github", "activity"].includes(rest[2]))
			)
				return invalid();
			const feed = rest[2] as "linear" | "github" | "activity" | undefined;
			return [{ type: "board", requestId, workBoard: arg === "off" ? undefined : { ticket: arg, feed } }];
		}
	}
}
