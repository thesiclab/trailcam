import { untilAborted } from "@thesiclab/trailcam-utils";
import type { ToolCallEvent, ToolResultEvent } from "../../extensibility/extensions/types";
import { tokenizeShellSegments } from "../../tools/shell-tokenize";
import type { Content } from "./content";

type Event = ToolCallEvent | ToolResultEvent;
type Trigger = "action" | "discovery" | "failure";
interface Cue {
	trigger: Trigger;
	query: string;
}
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
function sample(s: unknown, limit: number) {
	if (typeof s !== "string") return "";
	// Drop split tokens, rather than feeding half a credential to the masker.
	return s.length <= limit
		? s
		: `${s.slice(0, limit / 2).replace(/\S+$/, "")} … ${s.slice(-limit / 2).replace(/^\S+/, "")}`;
}

/** Positive evidence only. Unknown shell commands, inspections and previews do not interrupt a call. */
function action(event: ToolCallEvent, input: Record<string, unknown>) {
	if (["edit", "write", "task"].includes(event.toolName)) return true;
	if (event.toolName !== "bash" || typeof input.command !== "string" || input.command.length > 1024) return false;
	if (/[\n`]|\$\(|<<|(?:^|\s)#/.test(input.command)) return false;
	return tokenizeShellSegments(input.command).some(words => {
		if (words.some(word => /^(?:--(?:dry-run|help|version|list|show-current)(?:=|$)|-[hV]$)/.test(word)))
			return false;
		if (words[0] === "npx" || words[0] === "bunx") words = words.slice(1);
		if (words[0] === "pnpm" && words[1] === "exec") words = words.slice(2);
		const [program, verb, sub] = words;
		if (program === "git" && verb === "push" && words.includes("-n")) return false;
		const change =
			/^(?:apply|create|delete|deploy|edit|patch|publish|push|put|replace|rollback|scale|upgrade|upload)$/;
		if (/^(?:wrangler|kubectl|terraform|helm|docker|npm|pnpm|bun)$/.test(program ?? "")) {
			if (change.test(verb ?? "")) return true;
			return (
				program === "wrangler" &&
				/^(?:secret|deployments|versions|pages)$/.test(verb ?? "") &&
				(change.test(sub ?? "") || sub === "bulk")
			);
		}
		if (program === "git") return /^(?:commit|push|merge|rebase|cherry-pick)$/.test(verb ?? "");
		if (program === "gh")
			return (
				/^(?:pr|issue|release)$/.test(verb ?? "") &&
				/^(?:create|edit|merge|close|reopen|delete|publish)$/.test(sub ?? "")
			);
		return /^(?:rm|mv|cp|mkdir|touch|chmod|chown)$/.test(program ?? "");
	});
}

/** Only bounded text is masked and ranked locally. Never serialize a tool's details, attachment, patch or file body. */
export function recallCue(event: Event, mask: (s: string) => string): Cue | undefined {
	if (event.toolName.startsWith("essence_")) return;
	const input = event.input as Record<string, unknown>;
	const exit =
		event.type === "tool_result" && event.toolName === "bash"
			? (event.details as { exitCode?: unknown } | undefined)?.exitCode
			: undefined;
	const trigger: Trigger =
		event.type !== "tool_result"
			? "action"
			: event.isError || (typeof exit === "number" && exit !== 0)
				? "failure"
				: "discovery";
	if (event.type !== "tool_result" && !action(event, input)) return;
	if (trigger === "discovery" && ["edit", "write"].includes(event.toolName)) return;
	const parts: string[] = [];
	if (trigger !== "discovery") {
		if (trigger === "failure") parts.push(event.toolName);
		parts.push(
			sample(input.command, 768),
			sample(input.path, 384),
			sample(input.pattern, 128),
			sample(input.query, 128),
		);
		if (Array.isArray(input.paths)) parts.push(...input.paths.slice(0, 3).map(path => sample(path, 192)));
		if (event.toolName === "task") {
			for (const task of Array.isArray(input.tasks) ? input.tasks.slice(0, 3) : [input])
				parts.push(sample(task?.task, 256));
		}
		parts.push(sample(event.type === "tool_call" ? (event.intent ?? input.i) : input.i, 192));
	}
	if (event.type === "tool_result") {
		const blocks =
			event.content.length <= 4 ? event.content : [...event.content.slice(0, 2), ...event.content.slice(-2)];
		for (const block of blocks) if (block.type === "text") parts.push(sample(block.text, 1024));
	}
	const query = mask(parts.filter(Boolean).join("\n").toWellFormed()).slice(0, 4096).trim();
	if (
		!/[\p{L}]{3}/u.test(query) ||
		/^(?:success|done|okay|true|false|undefined|no (?:results|matches|changes)(?: found)?|already up to date)[.!]?$/i.test(
			query,
		)
	)
		return;
	return { trigger, query };
}

const procedure =
	/\b(?:before|first|must|never|avoid|always|check|verify|validate|ensure|use|run|retry|restart|back up|require[sd]?)\b|^\d+\.\s/im;
const referenceBytes = 7168;

/** A whole page alone is weak evidence for a pause. A procedure naming the actual command is not. */
function namesCommand(query: string, body: string) {
	const words = query.split("\n", 1)[0].trim().split(/\s+/);
	return (
		words.length >= 2 &&
		words[0].length >= 2 &&
		body.toLowerCase().includes(words.slice(0, 2).join(" ").toLowerCase())
	);
}

/** A single private turn's extra reference. The query cache contains only fingerprints, never tool output. */
export class LiveRecall {
	readonly #asked = { action: new Set<string>(), discovery: new Set<string>(), failure: new Set<string>() };
	readonly #pending = new Map<string, Promise<boolean>>();
	readonly #awaitingProjection = new Set<string>();
	readonly #blocks = new Map<
		string,
		{ id: string; partial: boolean; bytes: number; text: string; pendingAction: boolean; shown: boolean }
	>();
	readonly #seen = new Set<string>();
	#bytes = 0;
	constructor(readonly turn: string) {}
	project(include?: (id: string, partial: boolean, bytes: number) => boolean) {
		this.#awaitingProjection.clear();
		let text = "";
		for (const block of this.#blocks.values()) {
			if (!include || include(block.id, block.partial, block.bytes)) text += block.text;
			block.pendingAction = false;
			block.shown = true;
		}
		return text;
	}
	async match(
		{ trigger, query }: Cue,
		store: Content,
		rankingBytes: number,
		current: () => boolean,
		already: (id: string, text: string) => boolean,
	) {
		const key = digest(`${trigger}\n${query}`);
		const pending = this.#pending.get(key);
		if (pending) return pending;
		if (this.#awaitingProjection.has(key)) return true;
		const asked = this.#asked[trigger];
		if (asked.has(key) || asked.size >= 24 || this.#pending.size >= 4) return false;
		asked.add(key);
		const result = (async () => {
			const signal = AbortSignal.timeout(800);
			const ranked = await untilAborted(signal, () =>
				store.select("input", rankingBytes, undefined, query, 0, true, 0, { signal }),
			);
			if (!current()) return false;
			let added = false;
			for (const [id, body] of ranked.documents) {
				const cards = id.startsWith("cards:");
				if (trigger === "action" && !cards && !namesCommand(query, body)) continue;
				for (const part of cards ? body.split(/(?=^##\s)/m, 6) : [body]) {
					const text = part.trim();
					if (!text || (trigger === "action" && !procedure.test(text)) || already(id, text)) continue;
					const fingerprint = digest(`${id}\n${text}`);
					if (this.#seen.has(fingerprint)) {
						const block = this.#blocks.get(fingerprint);
						if (trigger === "action" && block && !block.shown) added = block.pendingAction = true;
						continue;
					}
					const clipped = Buffer.byteLength(text) > 3072;
					const excerpt = clipped ? Buffer.from(text).subarray(0, 3072).toString("utf8") : text;
					const block = `\n\n[${id}]\n${excerpt}${clipped || ranked.omitted.has(id) ? `\n[Partial; read ${id} for the rest.]` : ""}`;
					const bytes = Buffer.byteLength(block);
					for (const [key, old] of this.#blocks) {
						if (this.#bytes + bytes <= referenceBytes) break;
						if (old.pendingAction) continue;
						this.#blocks.delete(key);
						if (!old.shown) this.#seen.delete(key);
						this.#bytes -= Buffer.byteLength(old.text);
					}
					if (this.#bytes + bytes > referenceBytes) continue;
					this.#bytes += bytes;
					this.#blocks.set(fingerprint, {
						id,
						partial: clipped || ranked.omitted.has(id) || cards,
						bytes: Buffer.byteLength(excerpt),
						text: block,
						pendingAction: trigger === "action",
						shown: false,
					});
					this.#seen.add(fingerprint);
					added = true;
				}
			}
			if (added && trigger === "action") this.#awaitingProjection.add(key);
			return added;
		})().catch(() => false);
		this.#pending.set(key, result);
		try {
			return await result;
		} finally {
			this.#pending.delete(key);
		}
	}
}
