import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { EssenceClient, EssenceError, type Operation } from "./client";

export const kinds = {
	portrait: "Portrait",
	landscape: "Landscapes",
	stroke: "Strokes",
	brush: "Brushes",
	month: "Monthly sketches",
} as const;
export type Kind = keyof typeof kinds;
export type ContentOperation =
	| "browse.list"
	| "browse.read"
	| "browse.edit"
	| "browse.triggers"
	| "sketch.append"
	| "context.select";
export type LoadEvent = "start" | "resume" | "switch" | "compact" | "input";
export type Item = { id: string; title: string; triggers?: string[] };
export const budget = 16_384;
export function invalid(): never {
	throw new EssenceError("transport");
}
function obj(v: unknown): Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
	return v as Record<string, unknown>;
}
export function kindOf(id: string): Kind | undefined {
	if (id === "portrait") return "portrait";
	return /^(landscape|stroke|brush|month):[\w.-]{1,160}$/u.exec(id)?.[1] as Kind | undefined;
}
function identifier(v: unknown): string {
	return typeof v === "string" && kindOf(v) ? v : invalid();
}
function next(v: unknown, at: number) {
	return v === null || (typeof v === "number" && Number.isSafeInteger(v) && v > at) ? v : invalid();
}
function digest(v: unknown) {
	return typeof v === "string" && /^[a-f0-9]{64}$/.test(v) ? v : invalid();
}
export function display(s: string) {
	return s.replace(/\r\n/g, "\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => (c === "\n" || c === "\t" ? c : "�"));
}
export class Content {
	constructor(
		private client: EssenceClient,
		private path: string,
		private lockFile: string | undefined,
		private check: (write: boolean) => void,
	) {}
	private async call(op: Operation, args: Record<string, unknown>, write = false) {
		const invoke = async () => {
			this.check(write);
			const value = await this.client.request(op, { ...args, path: this.path });
			this.check(false);
			return obj(value);
		};
		return write && this.lockFile ? withFileLock(this.lockFile, invoke) : invoke();
	}
	async list(kind: Kind, cursor: number) {
		const res = await this.call("browse.list", { kind, cursor });
		if (!Array.isArray(res.items)) invalid();
		const items: Item[] = res.items.map(v => {
			const { id, title, triggers } = obj(v);
			if (
				kindOf(identifier(id)) !== kind ||
				typeof title !== "string" ||
				(triggers !== undefined && !(Array.isArray(triggers) && triggers.every(t => typeof t === "string")))
			)
				invalid();
			return {
				id: identifier(id),
				title,
				triggers: triggers as string[] | undefined,
			};
		});
		return { items, next: next(res.nextCursor, cursor) };
	}
	async read(id: string, cursor: number, query?: string) {
		const res = await this.call("browse.read", {
			id,
			cursor,
			...(query && { query }),
		});
		if (res.id !== id || typeof res.text !== "string") invalid();
		const links = res.links ?? [];
		if (!Array.isArray(links)) invalid();
		const triggers = res.triggers;
		if (triggers !== undefined && !(Array.isArray(triggers) && triggers.every(t => typeof t === "string"))) invalid();
		return {
			text: display(res.text),
			hash: digest(res.baseHash),
			next: next(res.nextCursor, cursor),
			links: links.map(identifier),
			triggers: triggers as string[] | undefined,
		};
	}
	async triggers(id: string, baseHash: string, triggers: string[]) {
		const res = await this.call("browse.triggers", { id, baseHash, triggers }, true);
		if (res.id !== id) invalid();
		digest(res.baseHash);
	}
	async append(text: string) {
		const res = await this.call("sketch.append", { text }, true);
		const id = identifier(res.id);
		return kindOf(id) === "month" ? id : invalid();
	}
	/** `sketchBytes` reserves part of `bytes` for the newest sketchbook lines (companion `recentSketches` v1). */
	async select(event: LoadEvent, bytes: number, actionLandscape?: string, query?: string, sketchBytes = 0) {
		const res = await this.call("context.select", {
			event,
			budgetBytes: bytes,
			...(actionLandscape && { actionLandscape }),
			...(query && { query }),
			...(sketchBytes && { sketchBytes }),
		});
		if (!Array.isArray(res.items) || !Array.isArray(res.omittedIds)) invalid();
		const omitted = new Set(res.omittedIds.map(identifier));
		const documents = new Map<string, string>();
		let sketch = false;
		for (const v of res.items) {
			const { id: key, text, omitted: partial } = obj(v);
			const id = identifier(key);
			const month = event !== "input" && kindOf(id) === "month";
			if (
				typeof text !== "string" ||
				typeof partial !== "boolean" ||
				documents.has(id) ||
				(month
					? sketch || Buffer.byteLength(text) > sketchBytes
					: event === "input"
						? kindOf(id) !== "landscape"
						: id !== "portrait" && id !== actionLandscape)
			)
				invalid();
			sketch ||= month;
			bytes -= Buffer.byteLength(text);
			if (bytes < 0) invalid();
			documents.set(id, text);
			// Older sketch lines are left out by design, not a truncation to report.
			if (partial && !month) omitted.add(id);
		}
		return { documents, omitted };
	}
	/**
	 * Record one append through the learned-changes journal, so review and undo cover it.
	 * `approve` applies it at once, like automatic synthesis; otherwise it waits in Changes.
	 */
	async propose(
		source: Record<string, string | number>,
		model: { provider: string; id: string },
		targetAddress: string | { documentId: string; heading?: string },
		append: string,
		reason: string,
		approve: boolean,
	) {
		const portrait = typeof targetAddress === "string";
		const address = portrait
			? { documentId: "portrait", sectionId: targetAddress }
			: { documentId: targetAddress.documentId };
		const heading = portrait ? undefined : targetAddress.heading;
		const targets = [address];
		const grammar = portrait ? {} : { schemaVersion: 2 };
		const prepared = await this.call("proposal.prepare", {
			source,
			model,
			targets,
			messages: [{ role: "assistant", text: `${append}\n\nReason: ${reason}` }],
			...grammar,
			...(!portrait && { includeTargetText: false }),
		});
		if (typeof prepared.snapshotId !== "string" || typeof prepared.prompt !== "string") invalid();
		let prompt: Record<string, unknown>;
		try {
			prompt = obj(JSON.parse(prepared.prompt));
		} catch {
			invalid();
		}
		const target = Array.isArray(prompt.targets)
			? prompt.targets.map(obj).find(t => t.documentId === address.documentId && t.sectionId === address.sectionId)
			: undefined;
		if (typeof prompt.requestHash !== "string" || typeof target?.baseHash !== "string") invalid();
		const output = JSON.stringify({
			schemaVersion: portrait ? 1 : 2,
			requestHash: prompt.requestHash,
			edits: [{ ...address, ...(heading !== undefined && { heading }), baseHash: target.baseHash, append, reason }],
		});
		const recorded = await this.call(
			"proposal.record",
			{ source, model, targets, snapshotId: prepared.snapshotId, output, ...grammar },
			true,
		);
		if (typeof recorded.proposalId !== "string" || typeof recorded.status !== "string") invalid();
		if (!approve || recorded.status !== "pending") return recorded.status;
		const approved = await this.call("proposal.approve", { proposalId: recorded.proposalId }, true);
		return typeof approved.status === "string" ? approved.status : invalid();
	}
	/** Read a single exact portrait revision, even when the companion paginates it. */
	async readPortrait() {
		let raw = "",
			hash: string | undefined,
			cursor = 0;
		for (;;) {
			const page = await this.call("browse.read", { id: "portrait", cursor });
			if (page.id !== "portrait" || typeof page.text !== "string") invalid();
			const pageHash = digest(page.baseHash);
			if (hash !== undefined && pageHash !== hash) throw new EssenceError("conflict");
			hash = pageHash;
			raw += page.text;
			const following = next(page.nextCursor, cursor);
			if (following === null) break;
			cursor = following;
		}
		return { raw, hash: hash! };
	}
	async editPortrait(baseHash: string, text: string) {
		const res = await this.call("browse.edit", { id: "portrait", baseHash, text }, true);
		if (res.id !== "portrait") invalid();
		digest(res.baseHash);
	}
	/** Open an Identity edit before asking the user, never rebase a confirmed draft over newer text. */
	async identityEdit() {
		const { raw, hash } = await this.readPortrait();
		const heads = [...raw.matchAll(/^### (\d+)\. [^\r\n]*(\r?\n|$)/gm)];
		const one = heads.find(h => h[1] === "1");
		const two = heads.find(h => h[1] === "2");
		if (!one || !two || two.index < one.index) throw new Error("The portrait's section headings are out of order.");
		const nl = one[2] || "\n";
		return {
			body: raw.slice(one.index + one[0].length, two.index),
			save: (identity: string) => {
				const body = identity.trim().replace(/\r?\n/g, nl);
				const text = `${raw.slice(0, one.index + one[0].length)}${nl}${body}${nl}${nl}${raw.slice(two.index)}`;
				return this.editPortrait(hash, text);
			},
		};
	}
}
