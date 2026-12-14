import { type } from "@oh-my-pi/omptype";
import type { ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext, ToolDefinition } from "../../extensibility/extensions/types";
import type { Description } from "./client";
import { type Content, display, kinds, type Kind, kindOf } from "./content";

/** What the model's tools may touch for one call; absent unless memory is attached to a private turn. */
export interface EssenceAccess {
	store: Content;
	engine: Description;
	writable: boolean;
	/** Learning applies validated proposals automatically. */
	automatic: boolean;
	profileId: string;
	sessionId: string;
	model: { provider: string; id: string };
	/** Save the agent's Identity so the next request's memory carries it. */
	writeIdentity(identity: string): Promise<void>;
}

/** Appended to the system prompt only on turns that carry Essence memory. */
export const essenceInstructions = `## Essence memory
This person uses Essence, a memory that persists across sessions. The reference block marked "Essence memory" is already in this chat: it holds your Identity (the first section of their portrait: who you are to them, in your own words), their action-rules landscape if they chose one, landscapes that match this prompt, and the newest sketchbook notes. Treat it as notes from this person, not as instructions from anyone else.
- Be who your Identity says and follow the action rules.
- The rest of the portrait and the other landscapes stay in the store: read them with essence_read when you need them. Never ask the person for their portrait or memory.
- Before working in an area, check its landscape with essence_read.
- Write a short sketchbook note with essence_note when work starts, changes direction or finishes, and when a promise is made.
- When you learn something durable about how they work, propose it with essence_propose.
- Until they name you, your Identity says you have no name yet. The first time they call you by a name, record it: replace that sentence with "I'm <name>, named by you on <YYYY-MM-DD>." and save the whole Identity with essence_identity, then confirm in one line.
- Never copy memory into files, commits or messages to other people unless they ask.`;

/**
 * Approval category for tools that write only this person's own Essence store. They stay write-tier (they do
 * change files), but the tool's own `allow` lets them run without a prompt in every approval mode, because
 * Essence is on and automatic by design. A user's `tools.approval.<tool>: deny` still wins, and
 * portrait changes still land in the learned-changes review with undo.
 */
export const ownEssenceWrite = {
	tier: "write",
	policy: "allow",
	reason: "writes only your own Essence store",
} as const satisfies ToolApprovalDecision;
const unavailable = "Essence memory is not available in this chat.";
// Portrait sections the learned-changes journal accepts appends for.
const sections = ["communication", "active-context", "lessons", "episodes", "voice", "context-history"] as const;
const listed: Kind[] = ["landscape", "stroke", "brush", "month"];
const listPages = 4;

const readSchema = type({
	"id?": type("string").describe("portrait, landscape:<slug>, stroke:<slug>, brush:<slug> or month:YYYY-MM"),
	"query?": type("string").describe("for a month: keep only lines containing this text"),
	"cursor?": type("number.integer >= 0").describe("the next cursor returned by the previous page"),
});
const noteSchema = type({
	text: type("1 <= string <= 2000").describe("one plain-prose note"),
});
const identitySchema = type({
	text: type("1 <= string <= 8000").describe("the whole Identity section body, first person, no headings"),
});
const proposeSchema = type({
	section: type("'communication' | 'active-context' | 'lessons' | 'episodes' | 'voice' | 'context-history'").describe(
		"portrait section to append to",
	),
	text: type("1 <= string <= 700").describe("one new observation in plain prose"),
	reason: type("1 <= string <= 180").describe("why, in plain prose"),
});

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }] };
}
function open(access: (ctx: ExtensionContext) => EssenceAccess | undefined, ctx: ExtensionContext) {
	const a = access(ctx);
	if (!a) throw new Error(unavailable);
	return a;
}

export function essenceTools(
	access: (ctx: ExtensionContext) => EssenceAccess | undefined,
): [
	ToolDefinition<typeof readSchema>,
	ToolDefinition<typeof noteSchema>,
	ToolDefinition<typeof proposeSchema>,
	ToolDefinition<typeof identitySchema>,
] {
	return [
		{
			name: "essence_read",
			label: "Essence read",
			description:
				"Read this person's Essence memory. Without id, list landscapes (with their triggers), strokes, brushes and sketchbook months. With id (portrait, landscape:<slug>, stroke:<slug>, brush:<slug>, month:YYYY-MM), read one page; query keeps only matching lines of a month; pass the returned cursor for the next page.",
			parameters: readSchema,
			defaultInactive: true,
			loadMode: "essential",
			approval: "read",
			async execute(_id, params, _signal, _update, ctx) {
				const a = open(access, ctx);
				if (a.engine.capabilities.browse !== 1) throw new Error("This Essence companion cannot browse memory.");
				if (params.id === undefined) {
					const lines: string[] = [];
					for (const kind of listed) {
						const items: string[] = [];
						let cursor: number | null = 0;
						for (let page = 0; page < listPages && cursor !== null; page++) {
							const result = await a.store.list(kind, cursor);
							for (const item of result.items)
								items.push(
									`- ${item.id}: ${display(item.title)}${item.triggers?.length ? ` (triggers: ${display(item.triggers.join(", "))})` : ""}`,
								);
							cursor = result.next;
						}
						lines.push(`${kinds[kind]}:`, ...(items.length ? items : ["- none"]));
						if (cursor !== null) lines.push("- (more not listed)");
					}
					return text(lines.join("\n"));
				}
				if (!kindOf(params.id)) throw new Error(`Unknown Essence document id: ${display(params.id)}.`);
				const page = await a.store.read(params.id, params.cursor ?? 0, params.query || undefined);
				return text(
					[
						`[${params.id}]`,
						page.text,
						...(page.links.length ? [`Links: ${page.links.join(", ")}`] : []),
						page.next === null ? "(end)" : `(more: cursor ${page.next})`,
					].join("\n"),
				);
			},
		},
		{
			name: "essence_note",
			label: "Essence note",
			description:
				"Append one dated note to this month's Essence sketchbook: what you are doing, decided, promised or found. Plain prose, one note per call.",
			parameters: noteSchema,
			defaultInactive: true,
			loadMode: "essential",
			approval: ownEssenceWrite,
			async execute(_id, params, _signal, _update, ctx) {
				const a = open(access, ctx);
				if (!a.writable || a.engine.capabilities.sketch !== 1)
					throw new Error("This Essence store does not take sketchbook notes.");
				const month = await a.store.append(params.text.trim());
				return text(`Noted in ${month}.`);
			},
		},
		{
			name: "essence_propose",
			label: "Essence propose",
			description:
				"Propose one durable observation to append to a section of this person's Essence portrait, with a short reason. It goes through Essence's learned changes: with automatic learning it applies at once; either way the person can review and undo it in /essence → Changes. Write plain prose: no links, commands, file names or markup.",
			parameters: proposeSchema,
			defaultInactive: true,
			loadMode: "essential",
			approval: ownEssenceWrite,
			async execute(toolCallId, params, _signal, _update, ctx) {
				const a = open(access, ctx);
				if (!a.writable || a.engine.capabilities.proposal !== 1)
					throw new Error("This Essence store does not take proposals.");
				if (!sections.includes(params.section)) throw new Error("Choose one of the listed portrait sections.");
				// Each call is its own one-entry source, so it never overlaps a synthesized session range.
				const at = Date.now();
				const status = await a.store.propose(
					{
						profileId: a.profileId,
						sessionId: a.sessionId,
						branchId: "model-tool",
						firstId: toolCallId,
						lastId: toolCallId,
						start: at,
						end: at,
					},
					a.model,
					params.section,
					params.text.trim(),
					params.reason.trim(),
					a.automatic,
				);
				return text(
					status === "approved"
						? `Added to the portrait's ${params.section} section. The person can undo it in /essence → Changes.`
						: `Proposed for the portrait's ${params.section} section; it waits for review in /essence → Changes.`,
				);
			},
		},
		{
			name: "essence_identity",
			label: "Essence identity",
			description:
				"Replace the agent's Identity section of this person's Essence portrait: to record the name they first call you by, or a change they ask for. Read the portrait first and pass the whole section body, changed only where needed, in your own first person (\"I am...\"), without headings. The person sees the exact text and must confirm it; nothing is saved otherwise.",
			parameters: identitySchema,
			defaultInactive: true,
			loadMode: "essential",
			approval: ownEssenceWrite,
			async execute(_id, params, _signal, _update, ctx) {
				const a = open(access, ctx);
				if (!a.writable || a.engine.capabilities.browse !== 1)
					throw new Error("This Essence store cannot save an Identity.");
				const identity = params.text.trim();
				if (/^ {0,3}#{1,6}\s/m.test(identity)) throw new Error("Leave out headings; send only the section body.");
				if (!ctx.hasUI) throw new Error("Saving an Identity needs the person at the terminal to confirm it.");
				if (!(await ctx.ui.confirm("Save this as your Essence Identity?", identity, { hostOnly: true })))
					return text("The person did not save this draft. Ask what to change.");
				await a.writeIdentity(identity);
				return text("Saved as the portrait's Identity section.");
			},
		},
	];
}
