import { decodeKey } from "@thesiclab/trailcam-tui/driver/input/keys";
import { isRecord } from "@thesiclab/trailcam-utils";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import * as path from "node:path";
import type { ExtensionUIContext } from "../../extensibility/extensions/types";
import type { SessionEntry } from "../../session/session-entries";
import { findSessionFiles } from "../../session/session-listing";
import { loadEntriesFromFile } from "../../session/session-loader";
import { wrapTextWithAnsi } from "../../utils/text-width";
import { EssenceError, type Description, type EssenceClient, type Operation } from "./client";
import { storeIdentity, type Consent, type EssenceProfile } from "./consent";
import { visibleMessage } from "./learning-slice";

export type Bound = Exclude<Consent, { mode: "off" }>;
export const line = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�");
export function requireWire(ok: unknown): asserts ok {
	if (!ok) throw new EssenceError("transport");
}
/** Keep the selected store and scope pinned across a dialog, including the final write. */
export function boundCall(
	profile: EssenceProfile,
	saved: Bound,
	client: EssenceClient,
	op: Operation,
	args: Record<string, unknown>,
	stillAuthorized?: () => boolean,
) {
	return withFileLock(profile.file, async () => {
		const now = profile.read();
		if (
			!now ||
			(stillAuthorized && !stillAuthorized()) ||
			now.mode !== saved.mode ||
			now.path !== saved.path ||
			now.scope !== saved.scope ||
			(op === "check.evaluate" && JSON.stringify(now.checks) !== JSON.stringify(saved.checks)) ||
			JSON.stringify(now.learning) !== JSON.stringify(saved.learning)
		)
			throw new Error("Profile changed. Reopen /essence.");
		return client.request(op, { ...args, path: saved.path });
	});
}
/** Only a confirmed, currently bound profile-owned store may roll back its journal. */
export async function recoverOwnedChange(
	ui: Pick<ExtensionUIContext, "confirm">,
	profile: EssenceProfile,
	saved: Bound,
	client: EssenceClient,
	engine: Description,
	active: () => boolean,
) {
	if (
		saved.mode !== "fresh" ||
		saved.path !== profile.freshPath ||
		engine.capabilities.proposal !== 1 ||
		!engine.storeFormats.write.includes(1)
	)
		return false;
	const identity = storeIdentity(saved.path);
	if (
		!(await ui.confirm(
			"Recover interrupted change?",
			`Recover the unfinished transaction in this profile’s own store?\n${line(saved.path)}\nConflicting edits will not be overwritten.`,
		))
	)
		return false;
	const result = await boundCall(
		profile,
		saved,
		client,
		"proposal.recover",
		{},
		() => active() && storeIdentity(saved.path) === identity,
	);
	requireWire(isRecord(result) && typeof result.recovered === "boolean");
	return true;
}
/** Where a learned change came from: `length` entries on one branch, from `firstId` through `lastId`. */
export interface LearnedSource {
	sessionId: string;
	branchId: string;
	firstId: string;
	lastId: string;
	length: number;
}
function summary(item: unknown, profileId: string) {
	requireWire(
		isRecord(item) &&
			typeof item.proposalId === "string" &&
			["pending", "approved", "rejected"].includes(String(item.status)),
	);
	const s = item.source,
		m = item.model;
	requireWire(
		isRecord(s) &&
			s.profileId === profileId &&
			typeof s.sessionId === "string" &&
			typeof s.branchId === "string" &&
			typeof s.firstId === "string" &&
			typeof s.lastId === "string" &&
			Number.isSafeInteger(s.start) &&
			Number.isSafeInteger(s.end) &&
			isRecord(m) &&
			typeof m.provider === "string" &&
			typeof m.id === "string",
	);
	// Essence 3.11.0: each learned fact's label (change, correction or ambiguous).
	const labels = Array.isArray(item.labels) ? item.labels.filter(l => typeof l === "string").map(line) : [];
	return {
		id: item.proposalId,
		status: String(item.status),
		labels: labels.length ? ` · ${labels.join(", ")}` : "",
		source: `${line(s.sessionId)} / ${line(s.branchId)}`,
		range: `${s.start}–${s.end} (${line(s.firstId)} → ${line(s.lastId)})`,
		model: `${line(m.provider)}/${line(m.id)}`,
		origin: {
			sessionId: s.sessionId,
			branchId: s.branchId,
			firstId: s.firstId,
			lastId: s.lastId,
			length: Number(s.end) - Number(s.start) + 1,
		} satisfies LearnedSource,
	};
}
const outcomes: Record<string, string> = { approved: "saved", pending: "proposed", rejected: "refused" };
const SHOWN_CHARS = 2000;
/**
 * The conversation a change was learned from, read locally from its session file while that file still holds
 * the exact range (the entries from `firstId` up to `lastId` on one branch). Never sent anywhere.
 */
export async function sourceConversation(o: LearnedSource, sessionsRoot?: string): Promise<string[]> {
	if (o.branchId === "model-tool")
		return ["Source conversation: the model proposed this itself with essence_save; there is no range."];
	if (o.branchId === "scrapbook") return ["Source: a scrapbook note of that chat, sorted when a later one started."];
	const missing = ["Source conversation: no longer on disk."];
	const file = (await findSessionFiles(o.sessionId, sessionsRoot)).find(f =>
		path.basename(f).endsWith(`_${o.sessionId}.jsonl`),
	);
	if (!file || o.length < 1) return missing;
	const byId = new Map<string, SessionEntry>();
	for (const entry of await loadEntriesFromFile(file)) if (entry.type !== "session") byId.set(entry.id, entry);
	const range: SessionEntry[] = [];
	for (let e = byId.get(o.lastId); e && range.length < o.length; e = e.parentId ? byId.get(e.parentId) : undefined)
		range.push(e);
	if (range.length !== o.length || range.at(-1)?.id !== o.firstId) return missing;
	const lines = ["Source conversation (read from this computer):"];
	for (const entry of range.reverse()) {
		const m = visibleMessage(entry);
		if (!m) continue;
		const text = m.text.length > SHOWN_CHARS ? `${m.text.slice(0, SHOWN_CHARS)}…` : m.text;
		lines.push(...`${m.role === "user" ? "You" : "Agent"}: ${text}`.split("\n").map(line));
	}
	return lines;
}
function delta(input: unknown, reverse: boolean): string[] {
	requireWire(Array.isArray(input));
	if (!input.length) return ["No edits. Approval marks only this source range as processed."];
	return input.flatMap(c => {
		requireWire(
			isRecord(c) &&
				typeof c.documentId === "string" &&
				(c.sectionId === undefined || typeof c.sectionId === "string") &&
				typeof c.before === "string" &&
				typeof c.after === "string" &&
				typeof c.reason === "string",
		);
		const [before, after] = reverse ? [c.after, c.before] : [c.before, c.after];
		return [
			`Target: ${line(c.documentId)}${c.sectionId === undefined ? "" : ` / ${line(c.sectionId)}`}`,
			`Reason: ${line(c.reason)}`,
			...(before ? before.split("\n").map(s => `− ${line(s)}`) : []),
			...(after ? after.split("\n").map(s => `+ ${line(s)}`) : []),
			...(c.truncated === true ? ["(The text goes on; only its start is shown.)"] : []),
			"",
		];
	});
}
/** One `memory.save` in the undo history: it has no proposal. Undefined for a learned change. */
function savedPage(item: unknown) {
	if (!isRecord(item) || item.proposalId !== undefined) return;
	const { kind, transactionId, id, reason, undone } = item;
	requireWire(
		["create", "replace", "remove"].includes(String(kind)) &&
			typeof transactionId === "string" &&
			typeof id === "string" &&
			typeof reason === "string" &&
			typeof undone === "boolean",
	);
	return {
		transactionId,
		undone,
		label: `${kind} · ${line(id)} · ${line(reason)}${undone ? " · undone" : ""}`,
	};
}
type Choice = "approve" | "reject" | "undo";
type ReviewUI = Pick<ExtensionUIContext, "custom" | "select" | "notify">;
/** A local, scrollable view: never send private diffs to a collab select dialog or chat history. */
async function inspectDiff(ui: ReviewUI, text: string[], mode: "pending" | "preview" | "read") {
	return ui.custom<Choice | undefined>(
		(host, theme, _keys, done) => {
			let width = 0,
				rows: string[] = [],
				top = 0,
				height = 1;
			return {
				render(w) {
					if (width !== w) {
						width = w;
						rows = text.flatMap(s => wrapTextWithAnsi(s, Math.max(1, w)));
					}
					height = Math.max(1, host.size().rows - 5);
					top = Math.min(top, Math.max(0, rows.length - height));
					return [
						theme.bold(mode === "preview" ? "Essence • Undo preview" : "Essence • Learned change"),
						...rows.slice(top, top + height),
						"",
						`${mode === "pending" ? "a Approve  r Reject  " : mode === "preview" ? "u Undo  " : ""}↑/↓ Scroll  Esc Back`,
					];
				},
				handleInput(raw) {
					const event = decodeKey(raw, { kitty: true, backspaceIsCtrl: false });
					if (!event || event.kind === "release") return;
					const key = event.id;
					if (key === "escape" || key === "q") return done(undefined);
					if (mode === "pending" && (key === "a" || key === "r")) return done(key === "a" ? "approve" : "reject");
					if (mode === "preview" && key === "u") return done("undo");
					const distance = (
						{
							up: -1,
							k: -1,
							down: 1,
							j: 1,
							pageUp: -height,
							pageDown: height,
							space: height,
						} as Record<string, number>
					)[key];
					if (distance) {
						top = Math.max(0, Math.min(Math.max(0, rows.length - height), top + distance));
						host.requestRender();
					}
				},
			};
		},
		{ overlay: true, fullscreen: true },
	);
}
export async function reviewChanges(
	ui: ReviewUI,
	profile: EssenceProfile,
	saved: Bound,
	client: EssenceClient,
	engine: Description,
	retry: () => Promise<void>,
) {
	// History operations can perform journal recovery. Never open them on a read-only external store.
	if (saved.mode !== "fresh")
		return ui.notify("Changes requires a writable native store; this binding is read-only.", "info");
	const call = (op: Operation, args: Record<string, unknown>) => boundCall(profile, saved, client, op, args);
	const section = await ui.select("Essence • Changes", [
		"Learned changes",
		"Undo history",
		"Retry failed learning…",
		"Back",
	]);
	if (section === "Retry failed learning…") return retry();
	if (section !== "Learned changes" && section !== "Undo history") return;
	const history = section === "Undo history";
	if (engine.capabilities[history ? "history" : "proposal"] !== 1)
		return ui.notify(`Companion lacks ${history ? "history" : "proposal"} v1.`, "warning");
	const undo = async (transactionId: unknown) => {
		const undone = await call("history.undo", { transactionId });
		requireWire(isRecord(undone) && undone.undoOf === transactionId && typeof undone.transactionId === "string");
	};
	try {
		let offset = 0;
		for (;;) {
			const list = await call(history ? "history.list" : "proposal.list", {
				profileId: profile.name,
				offset,
				limit: 12,
				...(history && engine.capabilities.memorySave === 1 && { saves: true }),
			});
			requireWire(
				isRecord(list) &&
					Array.isArray(list.items) &&
					list.items.length <= 12 &&
					(list.nextOffset === null || list.nextOffset === offset + 12),
			);
			const items = list.items.map((raw: unknown, index: number) => {
				const at = `${offset + index + 1}. `;
				const page = history ? savedPage(raw) : undefined;
				if (page) return { page, label: at + page.label };
				const s = summary(raw, profile.name);
				requireWire(
					isRecord(raw) &&
						(!history ||
							(typeof raw.transactionId === "string" &&
								["approve", "reject", "undo"].includes(String(raw.kind)))),
				);
				return {
					s,
					tx: raw.transactionId,
					kind: raw.kind,
					label: `${at}${history ? raw.kind : s.status}${s.labels} · ${s.source} · ${s.model}`,
				};
			});
			const selected = await ui.select(`Essence • ${section}${items.length ? "" : " — none yet"}`, [
				...items.map(i => i.label),
				...(list.nextOffset !== null ? ["Next page"] : []),
				...(offset ? ["Previous page"] : []),
				"Back",
			]);
			if (selected === "Next page" && typeof list.nextOffset === "number") {
				offset = list.nextOffset;
				continue;
			}
			if (selected === "Previous page" && offset) {
				offset -= 12;
				continue;
			}
			const item = items.find(i => i.label === selected);
			if (!item) return;
			if (item.page) {
				const { transactionId, undone } = item.page;
				if (undone) {
					ui.notify("This save is already undone.", "info");
					continue;
				}
				const r = await call("history.previewUndo", { transactionId });
				requireWire(isRecord(r) && r.transactionId === transactionId);
				if ((await inspectDiff(ui, delta(r.changes, false), "preview")) !== "undo") continue;
				await undo(transactionId);
				ui.notify("Undone.", "info");
				return;
			}
			const preview = history && item.kind === "approve";
			const r = preview
				? await call("history.previewUndo", { transactionId: item.tx })
				: await call("proposal.review", { proposalId: item.s.id });
			requireWire(isRecord(r) && (preview ? r.transactionId === item.tx : r.proposalId === item.s.id));
			const s = preview ? item.s : summary(r, profile.name);
			const action = await inspectDiff(
				ui,
				[
					`Source: ${s.source}`,
					`Range: ${s.range}`,
					`Model: ${s.model}`,
					`Outcome: ${history ? item.kind : `${s.status} (${outcomes[s.status]})`}${item.s.labels}`,
					"",
					"What was learned, and why:",
					...delta(r.changes, history && item.kind === "undo"),
					...(await sourceConversation(s.origin)),
				],
				preview ? "preview" : !history && s.status === "pending" ? "pending" : "read",
			);
			if (!action) continue;
			if (action === "undo") {
				await undo(item.tx);
				ui.notify("Undone. The source range will not be replayed.", "info");
			} else {
				const expected = action === "approve" ? "approved" : "rejected";
				const result = await call(action === "approve" ? "proposal.approve" : "proposal.reject", {
					proposalId: s.id,
				});
				requireWire(isRecord(result) && result.proposalId === s.id && result.status === expected);
				ui.notify(`Change ${expected}.`, "info");
			}
			return;
		}
	} catch (error) {
		if (!(error instanceof EssenceError) || error.code !== "conflict") throw error;
		ui.notify(
			"Conflict: the change no longer matches the store. No files were overwritten. Reopen Changes to inspect it.",
			"warning",
		);
	}
}
