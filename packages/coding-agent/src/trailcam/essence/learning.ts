import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import type { ModelRegistry } from "../../config/model-registry";
import { type Description, EssenceError, type EssenceClient } from "./client";
import { type Consent, type EssenceProfile, storeIdentity } from "./consent";
import { display } from "./content";
import { JournalLimitError, learningSession, readLearningRange, SessionFloor } from "./learning-journal";
import { type CaptureEvent, type LearningGrant, LearningOwners } from "./learning-owners";
import {
	fitsContext,
	type LearningPayload,
	runSynthesis,
	supportsSynthesisModel,
	synthesisRejection,
	SynthesisError,
	type SynthesisRoute,
	unencryptedLan,
} from "./learning-provider";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { type FailureStage, LearningQueue, validLearningId, type Work } from "./learning-queue";
import {
	type LearningInterval,
	type LearningMessage,
	type LearningSlice,
	learningSlices,
	visibleMessage,
} from "./learning-slice";
import type { SessionEntry } from "../../session/session-entries";
import { signalLearningFailed } from "../needs-you";
import { recordedOutcome, showOutcome } from "./outcome";

/** Portrait sections a grammar 2 run may edit (never section 1), and the fallbacks when targets do not fit. */
const SECTIONS = [
	"communication",
	"trust",
	"active-context",
	"lessons",
	"edges",
	"episodes",
	"voice",
	"decisions",
	"context-history",
	"landscapes",
];
const SMALLER = [
	["communication", "active-context", "lessons", "landscapes"],
	["communication", "lessons"],
];
const MAX_LANDSCAPES = 6;
/** With cards, learning files lessons in the landscapes; only these portrait sections still grow. */
const CARD_SECTIONS = ["episodes", "voice"];
/** Only a quick check: the companion decides with the same rule (Essence essence_facts.REMEMBER). */
const REMEMBER = /^remember this(?:[ \t]*:|[ \t]*\r?\n)/i;
type Target = { documentId: string; sectionId?: string };
/** Failed or refused ranges in a row before `/notify` gets one learning-failed note (once per streak). */
const STREAK = 2;
const FAILURES = new Set([
	"refused",
	"invalid_output",
	"provider_failure",
	"unavailable",
	"conflict",
	"invalid_source",
]);

function available(engine: Description) {
	return (
		engine.storeFormats.write.includes(1) &&
		(engine.capabilities.synthesis ?? 0) >= 1 &&
		["proposal", "history"].every(k => engine.capabilities[k] === 1)
	);
}
/** Grammar 2 keeps landscapes current; older companions get grammar 1 (portrait appends). */
function grammarOf(engine: Description): 1 | 2 {
	return (engine.capabilities.synthesis ?? 0) >= 2 ? 2 : 1;
}
const portrait = (ids: readonly string[]): Target[] => ids.map(sectionId => ({ documentId: "portrait", sectionId }));
/** Target sets to try in order: every section with the matched landscapes, then fewer, until one fits. */
export function targetPlans(landscapes: readonly string[]): Target[][] {
	const all = landscapes.slice(0, MAX_LANDSCAPES).map(documentId => ({ documentId }));
	const plans: Target[][] = [];
	for (let n = all.length; n >= 0; n--)
		plans.push([...portrait(SECTIONS), ...all.slice(0, n), { documentId: "landscape:new" }]);
	plans.push([...portrait(SMALLER[0]), { documentId: "landscape:new" }], portrait(SMALLER[1]));
	return plans;
}
/** Landscapes whose triggers appear in the range, most matched first. */
export function matchLandscapes(items: readonly unknown[], messages: readonly LearningMessage[]): string[] {
	const text = messages
		.map(m => m.text)
		.join("\n")
		.toLowerCase();
	const hits: { id: string; score: number }[] = [];
	for (const item of items) {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id.startsWith("landscape:")) continue;
		const triggers = Array.isArray(item.triggers) ? item.triggers : [];
		const score = triggers.filter(
			t => typeof t === "string" && t.trim() && text.includes(t.trim().toLowerCase()),
		).length;
		if (score) hits.push({ id: item.id, score });
	}
	return hits
		.sort((x, y) => y.score - x.score)
		.slice(0, MAX_LANDSCAPES)
		.map(h => h.id);
}
/** With cards: the matched landscapes and the action-rules landscape, fewer until the prompt fits. */
export function cardPlans(landscapes: readonly string[], action: string | undefined): Target[][] {
	const always = [...(action ? [{ documentId: action }] : []), { documentId: "landscape:new" }];
	const matched = landscapes
		.filter(id => id !== action)
		.slice(0, MAX_LANDSCAPES - (action ? 1 : 0))
		.map(documentId => ({ documentId }));
	const plans: Target[][] = [];
	for (let n = matched.length; n >= 0; n--)
		plans.push([...portrait(CARD_SECTIONS), ...matched.slice(0, n), ...always]);
	return [...plans, portrait(CARD_SECTIONS)];
}
function bodySource(work: Work, interval: LearningInterval) {
	const { profileId, sessionId, branchId } = work;
	const { firstId, lastId, start, end } = interval;
	return { profileId, sessionId, branchId, firstId, lastId, start, end };
}
function intervalMatches(a: LearningInterval, b: LearningInterval) {
	return a.start === b.start && a.end === b.end && a.firstId === b.firstId && a.lastId === b.lastId;
}
function sameGrant(value: Consent | undefined, store: string, g: LearningGrant) {
	return (
		value?.mode === "fresh" &&
		value.path === store &&
		value.scope === g.scope &&
		value.learning !== false &&
		value.learning.revision === g.revision &&
		JSON.stringify(value.learning) === JSON.stringify(g) &&
		storeIdentity(store) === g.storeId
	);
}
const journalLimitText: Record<JournalLimitError["code"], string> = {
	journal_bytes: "the session journal exceeds the byte limit for learning",
	record_bytes: "a session journal record exceeds the size limit for learning",
};
/** A key from a command: resolved like a chat request's, fingerprinted by place rather than value. */
function commandKey(registry: ModelRegistry, provider: string): boolean {
	return (
		registry.hasCommandBackedApiKey(provider) ||
		registry.authStorage.credentials
			.list(provider)
			.some(({ credential }) => credential.type === "api_key" && credential.key.startsWith("!"))
	);
}
const lanNote = (baseUrl: string) =>
	unencryptedLan(baseUrl) ? " This address uses plain http: the slice travels unencrypted on your LAN." : "";
type Active = {
	store: string;
	grammar: 1 | 2;
	/** Companion facts: 1 (Essence 3.11.0): quoted facts with labels, remember this, no learning from echoed memory. */
	facts: boolean;
	/** Companion cards: 1: lessons become cards of the landscape they are about. */
	cards: boolean;
	grant: LearningGrant;
	queue: LearningQueue;
	floor: SessionFloor;
	sessionId: string;
	ctx: ExtensionContext;
	abort: AbortController;
};
/** What the agent must take up with the person: unclear lessons, and "remember this" messages that were not saved. */
export type LearningNote = {
	ask?: { documentId: string; text: string }[];
	unsaved?: { text: string; refused: boolean }[];
};
export class LearningRuntime {
	#active?: Active;
	#draining?: Promise<void>;
	#epoch = 0;
	#previews = new Map<string, { snapshot: string; payload: LearningPayload }>();
	#streak = 0;
	constructor(
		readonly profile: EssenceProfile,
		readonly client: EssenceClient,
		readonly owners: LearningOwners,
		/** Hands the agent what it must take up with the person. */
		readonly tell: (note: LearningNote) => void = () => {},
	) {}
	stop(keepEventOwner = false) {
		this.#epoch++;
		const a = this.#active;
		this.#active = undefined;
		if (!keepEventOwner) this.owners.activate();
		this.#previews.clear();
		if (!a) return;
		a.abort.abort();
	}
	// Tree navigation can change the selected leaf without emitting a session switch.
	branchChanged(ctx: ExtensionContext): void {
		const a = this.#active;
		if (!a || a.sessionId !== ctx.sessionManager.getSessionId()) return;
		a.abort.abort();
		a.abort = new AbortController();
		this.#previews.clear();
		try {
			a.floor = new SessionFloor(ctx.sessionManager, a.queue.captureGeneration(a.grant.revision));
		} catch {
			ctx.ui.notify("Essence: capture_failed", "warning");
		}
	}
	async start(ctx: ExtensionContext, saved: Consent | undefined, engine: Description) {
		this.stop();
		if (
			saved?.mode !== "fresh" ||
			!saved.learning ||
			!available(engine) ||
			!ctx.hasUI ||
			ctx.mode !== "tui" ||
			!ctx.sessionManager.getSessionFile() ||
			!learningSession(ctx.sessionManager.getHeader()) ||
			ctx.sessionManager.getEntries().some(e => e.type === "session_init")
		)
			return;
		const grant = saved.learning,
			epoch = this.#epoch;
		if (!grant.route) {
			ctx.ui.notify("Essence: synthesis route not authorized; renew learning consent.", "warning");
			return;
		}
		if (!this.owners.matches(grant)) {
			ctx.ui.notify("Essence: learning hook ownership changed; renew learning consent.", "warning");
			return;
		}
		await withFileLock(this.profile.file, async () => {
			if (epoch !== this.#epoch || !sameGrant(this.profile.read(), saved.path, grant)) return;
			const queue = new LearningQueue(path.dirname(this.profile.file), this.profile.learningKey());
			queue.bind(grant.revision);
			this.owners.activate(grant);
			this.#active = {
				store: saved.path,
				grammar: grammarOf(engine),
				facts: grammarOf(engine) === 2 && engine.capabilities.facts === 1,
				cards: grammarOf(engine) === 2 && engine.capabilities.facts === 1 && engine.capabilities.cards === 1,
				grant,
				queue,
				ctx,
				sessionId: ctx.sessionManager.getSessionId(),
				floor: new SessionFloor(ctx.sessionManager, queue.captureGeneration(grant.revision)),
				abort: new AbortController(),
			};
		});
		this.schedule();
	}
	capture(ctx: ExtensionContext, event: CaptureEvent) {
		const a = this.#active;
		if (
			!a ||
			ctx.mode !== "tui" ||
			!ctx.hasUI ||
			a.sessionId !== ctx.sessionManager.getSessionId() ||
			!ctx.sessionManager.getSessionFile()
		)
			return;
		try {
			if (
				!this.owners.matches(a.grant) ||
				!this.owners.native(event) ||
				!sameGrant(this.profile.read(), a.store, a.grant)
			)
				return;
			a.floor.capture(
				ctx.sessionManager,
				a.queue,
				a.grant.storeId,
				this.profile.name,
				a.grant.revision,
				a.queue.key,
			);
		} catch {
			ctx.ui.notify("Essence: capture_failed", "warning");
		}
	}
	/** Catch manual/bridge compaction without registering a before-compaction policy hook. */
	compacted(ctx: ExtensionContext): void {
		this.capture(ctx, "PreCompact");
		this.schedule();
	}
	schedule() {
		const a = this.#active;
		if (!a) return;
		setImmediate(() => {
			if (this.#active === a) void this.drainIdle();
		});
	}
	drainIdle(): Promise<void> | undefined {
		const a = this.#active;
		if (!a || this.#draining) return this.#draining;
		if (a.abort.signal.aborted || !a.ctx.isIdle() || a.ctx.hasPendingMessages()) return;
		const signal = a.abort.signal;
		this.#draining = this.#drain(a)
			.catch(() => {
				if (a === this.#active) a.ctx.ui.notify("Essence: drain_failed", "warning");
			})
			.finally(() => {
				this.#draining = undefined;
				if (this.#active && (this.#active !== a || a.abort.signal !== signal)) this.schedule();
			});
		return this.#draining;
	}
	async #drain(a: Active) {
		const signal = a.abort.signal;
		while (
			a === this.#active &&
			!signal.aborted &&
			a.ctx.isIdle() &&
			a.queue.active(a.grant.revision) &&
			sameGrant(this.profile.read(), a.store, a.grant)
		) {
			if (!this.owners.matches(a.grant)) {
				this.stop();
				a.ctx.ui.notify("Essence: learning hook ownership changed; renew learning consent.", "warning");
				return;
			}
			if (a.ctx.hasPendingMessages() || (!this.owners.native("PreCompact") && !this.owners.native("SessionEnd")))
				return;
			const w = a.queue.next(a.grant.revision);
			if (!w) return;
			await this.#process(a, w, false);
		}
	}
	/** Settles a possibly sent range without sending it again. False when the range or consent changed first. */
	async #recover(a: Active, w: Work, from: "attempted" | "failed"): Promise<boolean> {
		const { queue: q, grant: g, store, ctx, abort } = a;
		if (!q.current(w, from)) return false;
		if (w.storeId !== g.storeId || w.profileId !== this.profile.name) throw new SynthesisError("consent_changed");
		const state = await this.client.request(
			"proposal.status",
			{ path: store, source: bodySource(w, w) },
			abort.signal,
		);
		if (!isRecord(state)) throw new SynthesisError("unavailable");
		if (state.status === "unseen" || state.status === "overlap") {
			ctx.ui.notify(
				"Essence: no matching recorded proposal; a possibly sent range will not be sent again.",
				"warning",
			);
			return true;
		}
		if (state.status === "pending" && g.policy === "automatic" && state.held !== true) {
			if (!validLearningId(state.proposalId)) throw new SynthesisError("unavailable");
			abort.signal.throwIfAborted();
			if (
				this.#active !== a ||
				!this.owners.matches(g) ||
				!sameGrant(this.profile.read(), store, g) ||
				!q.current(w, from)
			)
				return false;
			await this.client.request("proposal.approve", { path: store, proposalId: state.proposalId }, abort.signal);
		} else if (state.status !== "pending" && state.status !== "approved" && state.status !== "rejected") {
			throw new SynthesisError("unavailable");
		}
		return q.finish(w, from);
	}
	async #process(a: Active, w: Work, preview: boolean): Promise<void> {
		let attempt: Work | undefined;
		let dispatchCheck: { error: unknown } | undefined;
		let stage: FailureStage = "consent";
		const { grant: g, store: path, queue: q, ctx, abort } = a;
		const valid = () =>
			this.#active === a &&
			!abort.signal.aborted &&
			this.owners.matches(g) &&
			sameGrant(this.profile.read(), path, g);
		try {
			if (!valid() || w.storeId !== g.storeId || w.profileId !== this.profile.name)
				throw new SynthesisError("consent_changed");
			stage = "source verification";
			const branch = await readLearningRange(w, q.key, abort.signal);
			stage = "proposal.status";
			const source = bodySource(w, w);
			const state = await this.client.request(
				"proposal.status",
				{
					path,
					source,
				},
				abort.signal,
			);
			if (!isRecord(state)) throw new SynthesisError("unavailable");
			if (["approved", "rejected", "pending"].some(s => s === state.status)) {
				if (!preview)
					await withFileLock(
						this.profile.file,
						async () => {
							if (!valid() || !q.current(w, "ready")) return;
							// A range whose facts all wait (an ambiguous fact) is never approved by itself.
							const held = state.held === true;
							if (state.status === "pending" && g.policy === "automatic" && !held) {
								if (!validLearningId(state.proposalId)) throw new SynthesisError("unavailable");
								stage = "proposal.approve";
								await this.client.request(
									"proposal.approve",
									{ path, proposalId: state.proposalId },
									abort.signal,
								);
							}
							stage = "queue";
							if (!q.finish(w, "ready")) return;
							if (state.status === "rejected") showOutcome(ctx, "refused", "you rejected this range before");
							else if (state.status === "approved" || (g.policy === "automatic" && !held))
								showOutcome(ctx, "saved", "this range was already learned");
							else showOutcome(ctx, "proposed", "this range waits for review in /essence → Changes");
						},
						{ signal: abort.signal },
					);
				return;
			}
			let intervals: [number, number][] = [[w.start, w.end]];
			if (state.status === "overlap") {
				stage = "proposal.cursors";
				const { profileId, sessionId, branchId } = w;
				const rs = await this.client.request(
					"proposal.cursors",
					{
						path,
						profileId,
						sessionId,
						branchId,
					},
					abort.signal,
				);
				if (
					!isRecord(rs) ||
					!Array.isArray(rs.accepted) ||
					!Array.isArray(rs.rejected) ||
					!Array.isArray(rs.pending)
				)
					throw new SynthesisError("conflict");
				const occupied = [...rs.accepted, ...rs.rejected, ...rs.pending];
				if (occupied.length > 4096) throw new SynthesisError("conflict");
				for (const r of occupied) {
					if (
						!isRecord(r) ||
						r.profileId !== profileId ||
						r.sessionId !== sessionId ||
						r.branchId !== branchId ||
						typeof r.start !== "number" ||
						typeof r.end !== "number" ||
						!Number.isSafeInteger(r.start) ||
						!Number.isSafeInteger(r.end) ||
						r.start < 0 ||
						r.end < r.start
					)
						throw new SynthesisError("conflict");
					const start = r.start,
						end = r.end;
					intervals = intervals.flatMap(([x, y]): [number, number][] =>
						y < start || x > end
							? [[x, y]]
							: [
									...(x < start ? [[x, start - 1] as [number, number]] : []),
									...(y > end ? [[end + 1, y] as [number, number]] : []),
								],
					);
				}
				if (intervals.length === 1 && intervals[0][0] === w.start && intervals[0][1] === w.end)
					throw new SynthesisError("conflict");
			} else if (state.status !== "unseen") throw new SynthesisError("unavailable");
			stage = "queue";
			const slices: LearningSlice[] = [];
			for (const [from, to] of intervals) for (const s of learningSlices(branch, from, to)) slices.push(s);
			const s = slices[0];
			if (!preview && (!s || slices.length !== 1 || !intervalMatches(s, w))) {
				q.split(w, slices);
				return;
			}
			if (!s) return;
			if ("reason" in s) {
				if (!preview && q.finish(w, "ready", s.reason))
					showOutcome(ctx, "nothing to learn", "a message was too large to learn from");
				return;
			}
			let remembered = 0;
			if (a.facts && !preview) {
				// "Remember this" saves the person's exact words now, with no model; the model never sees them.
				stage = "learning.remember";
				remembered = await this.#remember(a, w, branch, s);
			}
			stage = "model";
			const model = ctx.modelRegistry.find(g.provider, g.id);
			if (!model || model.id !== g.id || model.provider !== g.provider || !supportsSynthesisModel(model))
				throw new SynthesisError("unavailable");
			stage = "route";
			if (!g.route || model.baseUrl !== g.baseUrl || new URL(model.baseUrl).origin !== g.origin)
				throw new SynthesisError("unavailable");
			stage = "credential";
			const key = await ctx.modelRegistry.peekApiKey(model);
			if (!key) throw new SynthesisError("unavailable");
			if (!valid()) throw new SynthesisError("consent_changed");
			const range = bodySource(w, s);
			let base: Record<string, unknown> = {
				path,
				model: { provider: g.provider, id: g.id },
				source: range,
			};
			let p: unknown;
			if (a.grammar === 2) {
				stage = "browse.list";
				const landscapes = await this.#landscapes(path, abort.signal);
				const matched = matchLandscapes(landscapes, s.messages);
				const filing = this.#filing(a);
				// An action-rules landscape that no longer exists must not stop every run.
				if (!landscapes.some(l => isRecord(l) && l.id === filing.actionLandscape)) delete filing.actionLandscape;
				const plans = a.cards ? cardPlans(matched, filing.actionLandscape) : targetPlans(matched);
				stage = "proposal.prepare";
				for (const [i, targets] of plans.entries()) {
					const next = { ...base, targets, schemaVersion: 2, ...(a.facts && { facts: true }), ...filing };
					try {
						p = await this.client.request("proposal.prepare", { ...next, messages: s.messages }, abort.signal);
						base = next;
					} catch (e) {
						// Too large for the prompt: drop targets and ask again; never send a cut target.
						if (!(e instanceof EssenceError && e.code === "invalid_request") || i === plans.length - 1) throw e;
						continue;
					}
					// The model's context window is the real limit: a local model drops what does not fit.
					if (!isRecord(p) || typeof p.system !== "string" || typeof p.prompt !== "string") break;
					if (fitsContext(model, p.system, p.prompt)) break;
				}
			} else {
				stage = "proposal.prepare";
				p = await this.client.request("proposal.prepare", { ...base, messages: s.messages }, abort.signal);
			}
			if (
				!isRecord(p) ||
				!validLearningId(p.snapshotId) ||
				typeof p.system !== "string" ||
				typeof p.prompt !== "string"
			)
				throw new SynthesisError("unavailable");
			stage = "credential";
			const keyByCommand = commandKey(ctx.modelRegistry, model.provider);
			stage = "wire";
			const token = JSON.stringify(range),
				expected = this.#previews.get(token);
			if (!preview && expected && expected.snapshot !== p.snapshotId) throw new SynthesisError("conflict");
			const result = await runSynthesis(model, key, {
				provider: g.provider,
				model: g.id,
				origin: g.origin,
				system: p.system,
				prompt: p.prompt,
				signal: abort.signal,
				route: g.route,
				expected: preview ? undefined : expected?.payload,
				schemaVersion: a.grammar,
				facts: a.facts,
				commandKey: keyByCommand,
				claim: preview
					? undefined
					: send => {
							const { promise, resolve, reject } = Promise.withResolvers<Response | false>();
							stage = "dispatch claim";
							void withFileLock(
								this.profile.file,
								async () => {
									if (!valid() || !(ctx.isIdle() && !ctx.hasPendingMessages())) {
										resolve(false);
										return;
									}
									try {
										await readLearningRange(w, q.key, abort.signal);
									} catch (err) {
										// The adapter normalizes claim errors. Retain the journal result for the queue.
										dispatchCheck = { error: err };
										return resolve(false);
									}
									if (!ctx.isIdle() || ctx.hasPendingMessages()) return resolve(false);
									if (!valid() || !(attempt = q.attempt(w))) return resolve(false);
									// The durable attempted state precedes the only permitted transmission.
									stage = "provider";
									resolve(send());
								},
								{ signal: abort.signal },
							).catch(reject);
							return promise;
						},
			});
			if (result.kind === "preview") {
				stage = "preview";
				if (!valid()) return;
				this.#previews.clear();
				this.#previews.set(token, {
					snapshot: p.snapshotId,
					payload: result.payload,
				});
				await ctx.ui.editor(
					`Exact outbound JSON • ${result.payload.endpoint} • close without sending`,
					result.payload.body,
				);
				return;
			}
			const owned = attempt;
			if (!owned) throw new SynthesisError("consent_changed");
			stage = "proposal.record";
			await withFileLock(
				this.profile.file,
				async () => {
					if (!valid() || !q.current(owned)) throw new SynthesisError("consent_changed");
					stage = "record re-verification";
					await readLearningRange(owned, q.key, abort.signal);
					stage = "proposal.record";
					if (!valid() || !q.current(owned)) throw new SynthesisError("consent_changed");
					const r = await this.client.request(
						"proposal.record",
						{
							...base,
							snapshotId: p.snapshotId,
							output: result.output,
							// A facts run checks each quote against the very messages it was prepared from.
							...(a.facts && { messages: s.messages }),
						},
						abort.signal,
					);
					if (
						!isRecord(r) ||
						!validLearningId(r.proposalId) ||
						!["pending", "approved", "rejected"].some(s => s === r.status)
					)
						throw new SynthesisError("unavailable");
					let status = r.status;
					// Facts that all wait for review (ambiguous, or contradicting a waiting fact) stay pending.
					if (
						r.status === "pending" &&
						g.policy === "automatic" &&
						r.held !== true &&
						valid() &&
						q.current(owned)
					) {
						stage = "proposal.approve";
						await this.client.request(
							"proposal.approve",
							{
								path,
								proposalId: r.proposalId,
							},
							abort.signal,
						);
						status = "approved";
					}
					stage = "queue";
					q.finish(owned, "attempted");
					const ask = (Array.isArray(r.ask) ? r.ask : []).flatMap(item =>
						isRecord(item) && typeof item.documentId === "string" && typeof item.text === "string"
							? [{ documentId: display(item.documentId), text: display(item.text) }]
							: [],
					);
					if (ask.length) this.tell({ ask });
					showOutcome(ctx, ...recordedOutcome(result.output, r, String(status), remembered));
					this.#previews.delete(token);
					this.#streak = 0;
					const problems = Array.isArray(r.warnings) ? r.warnings.filter(isRecord) : [];
					if (problems.length) {
						const ids = [...new Set(problems.map(p => String(p.documentId).replace(/^landscape:/, "")))];
						ctx.ui.notify(
							`Essence: landscape check: ${problems.length} problem${problems.length === 1 ? "" : "s"} in ${ids.join(", ")}.`.replace(
								/[\p{Cc}\p{Cf}]/gu,
								"�",
							),
							"warning",
						);
					}
				},
				{ signal: abort.signal },
			);
		} catch (err) {
			const e = dispatchCheck ? dispatchCheck.error : err;
			if (dispatchCheck) stage = "dispatch re-verification";
			// Stages set inside the claim and record callbacks are invisible to control-flow narrowing.
			else if (e instanceof SynthesisError && e.stage && (stage as FailureStage) !== "dispatch claim")
				stage = e.stage;
			const sourceCheck =
				!!dispatchCheck || stage === "source verification" || (stage as FailureStage) === "record re-verification";
			const limit = sourceCheck && !abort.signal.aborted && e instanceof JournalLimitError ? e : undefined;
			const reason = abort.signal.aborted
				? "consent_changed"
				: e instanceof SynthesisError
					? e.code
					: e instanceof EssenceError && e.code === "refused"
						? "refused"
						: sourceCheck && !limit
							? "invalid_source"
							: "unavailable";
			const queueReason =
				reason === "invalid_output" && e instanceof SynthesisError ? (e.outputFailure ?? reason) : reason;
			const sent = (attempt ?? w).sent;
			const code = limit?.code ?? (reason !== "consent_changed" && e instanceof EssenceError ? e.code : queueReason);
			const delivery = sent
				? "The request may already have reached the provider and will not be sent again."
				: "No synthesis request was sent.";
			// The companion client retains only fixed, checked refusal messages.
			const detail = limit
				? ` Learning stopped: ${journalLimitText[limit.code]}.`
				: reason === "refused" && e instanceof EssenceError
					? ` ${e.message}`.replace(/[\p{Cc}\p{Cf}]/gu, "�")
					: stage === "context"
						? " The prompt is larger than the model's context window; raise the model's num_ctx or contextWindow."
						: "";
			// Every unsent failure stays retryable from the menu; an invalid source is quarantined instead.
			const retry =
				!sent && !preview && reason !== "consent_changed" && reason !== "invalid_source"
					? " Retry the range from /essence → Learning."
					: "";
			const line = `Essence: ${stage} (${code}).${detail} ${delivery}${retry}`;
			if (preview || q.finish(attempt ?? w, attempt ? "attempted" : "ready", queueReason, stage)) {
				ctx.ui.notify(line, "warning");
				// The same reason@stage the queue records for this range, e.g. unavailable@context.
				if (!preview) showOutcome(ctx, reason === "refused" ? "refused" : "failed", `${queueReason}@${stage}`);
				if (!preview) this.#failed(reason, line);
			}
		}
	}
	/** What a cards run adds to a request: the store's action-rules landscape takes lessons about how the agent acts. */
	#filing(a: Active): { cards?: true; actionLandscape?: string } {
		if (!a.cards) return {};
		const saved = this.profile.read();
		const actionLandscape = saved && saved.mode !== "off" ? saved.context?.landscape : undefined;
		return { cards: true, ...(actionLandscape && { actionLandscape }) };
	}
	/** Save the range's "remember this" messages, each as its own one-entry source, so it is never saved twice. */
	async #remember(a: Active, w: Work, branch: readonly SessionEntry[], s: LearningInterval): Promise<number> {
		const entries = [];
		for (let i = s.start; i <= s.end; i++) {
			const m = visibleMessage(branch[i]);
			if (m?.role === "user" && REMEMBER.test(m.text))
				entries.push({
					source: bodySource(w, { start: i, end: i, firstId: branch[i].id, lastId: branch[i].id }),
					text: m.text,
				});
		}
		if (!entries.length) return 0;
		const r = await this.client.request(
			"learning.remember",
			{ path: a.store, entries, ...this.#filing(a) },
			a.abort.signal,
		);
		if (!isRecord(r) || typeof r.saved !== "number") throw new SynthesisError("unavailable");
		const unsaved = (Array.isArray(r.unsaved) ? r.unsaved : []).flatMap(item =>
			isRecord(item) && typeof item.text === "string"
				? [{ text: display(item.text), refused: item.reason !== "no-landscape" }]
				: [],
		);
		if (unsaved.length) this.tell({ unsaved });
		return r.saved;
	}
	/** Every landscape with its triggers, read through the companion's browse list. */
	async #landscapes(path: string, signal: AbortSignal): Promise<unknown[]> {
		const items: unknown[] = [];
		let cursor = 0;
		for (let page = 0; page < 64; page++) {
			const r = await this.client.request(
				"browse.list",
				{ path, kind: "landscape", ...(cursor ? { cursor } : {}) },
				signal,
			);
			if (!isRecord(r) || !Array.isArray(r.items)) break;
			items.push(...r.items);
			if (typeof r.nextCursor !== "number" || r.nextCursor <= cursor) break;
			cursor = r.nextCursor;
		}
		return items;
	}
	/** After STREAK failed or refused ranges in a row, send one `/notify` note with the latest reason. */
	#failed(reason: string, line: string): void {
		if (!FAILURES.has(reason) || ++this.#streak !== STREAK) return;
		signalLearningFailed(`${line} (${STREAK} learning ranges in a row failed)`);
	}
	/** Unsent work is queued again; a possibly sent range is only checked for a recorded proposal, never resent. */
	async retry(ctx: ExtensionContext, saved: Consent): Promise<void> {
		const epoch = this.#epoch;
		const current = this.#active;
		if (!current || saved.mode !== "fresh" || !saved.learning || !sameGrant(saved, current.store, current.grant)) {
			ctx.ui.notify("No active learning consent for this store. No range was sent.", "info");
			return;
		}
		const { grant, queue, abort } = current;
		const valid = () =>
			epoch === this.#epoch &&
			current === this.#active &&
			!abort.signal.aborted &&
			sameGrant(this.profile.read(), current.store, grant) &&
			this.owners.matches(grant);
		const changed = () =>
			queue.paused(grant.revision)
				? "Learning is paused. Choose /essence → Learning → Resume first. No retry was queued."
				: "The range or consent changed. No retry was queued.";
		const checkUnsent = async (work: Work, state: "failed" | "quarantined"): Promise<string | undefined> => {
			if (
				!valid() ||
				work.storeId !== grant.storeId ||
				work.profileId !== this.profile.name ||
				(!this.owners.native("PreCompact") && !this.owners.native("SessionEnd")) ||
				!queue.current(work, state)
			)
				return changed();
			try {
				await readLearningRange(work, queue.key, abort.signal);
			} catch (error) {
				if (abort.signal.aborted) return changed();
				return error instanceof JournalLimitError
					? `Essence: could not verify the ${state} range: ${journalLimitText[error.code]}. No retry was queued.`
					: `Essence: ${state} range could not be verified. No retry was queued.`;
			}
			if (!valid() || !queue.current(work, state)) return changed();
		};
		const choices = <S extends "failed" | "attempted" | "quarantined">(state: S, rows: Work[]) =>
			rows.map(work => ({
				work,
				state,
				label: `#${work.id} · ${state === "quarantined" ? "check eligibility (quarantined)" : work.sent ? "delivery unconfirmed" : "failed"} · ${work.sessionId} / ${work.branchId} · ${work.start}–${work.end}`.replace(
					/[\p{Cc}\p{Cf}]/gu,
					"�",
				),
			}));
		const candidates = [
			...(["failed", "attempted"] as const).flatMap(state => choices(state, queue.list(grant.revision, state))),
			...choices("quarantined", queue.quarantined(grant.revision, grant.storeId, this.profile.name)),
		];
		if (!candidates.length) return ctx.ui.notify("No ranges to retry or check for eligibility.", "info");
		if (queue.paused(grant.revision)) return ctx.ui.notify(changed(), "warning");
		const selection = await ctx.ui.select("Retry a learning range or check its eligibility", [
			...candidates.map(c => c.label),
			"Back",
		]);
		const chosen = candidates.find(c => c.label === selection);
		if (chosen && (chosen.state === "quarantined" || (chosen.state === "failed" && !chosen.work.sent))) {
			const reason = await checkUnsent(chosen.work, chosen.state);
			if (reason) return ctx.ui.notify(reason, "warning");
		}
		if (
			!chosen ||
			!(await ctx.ui.confirm(
				chosen.state === "quarantined" ? `Retry verified range #${chosen.work.id}?` : `Retry ${chosen.label}?`,
				chosen.work.sent
					? `Destination: ${grant.provider}/${grant.id}. This request may already have reached the provider. Trailcam checks the companion for a recorded proposal and never sends it again.`
					: `Destination: ${grant.provider}/${grant.id}. This range was not sent. It is queued to send once while learning is active.`,
			))
		)
			return;
		const reason = await withFileLock(this.profile.file, async () => {
			if (!valid() || !queue.active(grant.revision)) return changed();
			if (chosen.state === "quarantined" || (chosen.state === "failed" && !chosen.work.sent)) {
				const reason = await checkUnsent(chosen.work, chosen.state);
				if (reason) return reason;
				if (!queue.retry(chosen.work, chosen.state)) return changed();
			} else if (!(await this.#recover(current, chosen.work, chosen.state))) {
				return changed();
			}
		});
		if (reason) return ctx.ui.notify(reason, "warning");
		if (chosen.work.sent) ctx.ui.notify("Range checked with the companion. Nothing was sent again.", "info");
		else ctx.ui.notify("Range queued for retry when learning is active.", "info");
		this.schedule();
	}
	async menu(ctx: ExtensionContext, saved: Consent, engine: Description): Promise<void> {
		const epoch = this.#epoch;
		if (saved.mode !== "fresh" || !available(engine)) {
			ctx.ui.notify("Essence: writable native store and synthesis/proposal/history v1 required.", "warning");
			return;
		}
		const a = this.#active;
		const current = a && a.grant.revision === (saved.learning && saved.learning.revision) ? a : undefined;
		const choices = current
			? [
					"Preview next range",
					current.queue.active(current.grant.revision) ? "Pause" : "Resume",
					"Cancel queued ranges",
					"Retry failed or interrupted range",
					"Change learning consent",
					"Turn learning off",
					"Back",
				]
			: saved.learning
				? ["Change learning consent", "Turn learning off", "Back"]
				: ["Enable learning", "Back"];
		const status = current
			? current.queue
					.counts(current.grant.revision)
					.map(row => `${row.state}${row.reason ? ` (${row.reason})` : ""}: ${row.count}`)
					.join(" · ")
			: "off";
		const paused = current?.queue.paused(current.grant.revision) ? "paused · " : "";
		const action = await ctx.ui.select(`Learning: ${paused}${status || "no queued ranges"}`, choices);
		if (action === "Enable learning" || action === "Change learning consent") {
			const next = await this.enable(ctx, saved, engine);
			if (next && epoch === this.#epoch) {
				await this.start(ctx, next, engine);
				if (this.#active?.queue.paused(this.#active.grant.revision))
					ctx.ui.notify("Learning is still paused. /essence → Learning → Resume turns it on.", "info");
			}
			return;
		}
		if (action === "Turn learning off") {
			await this.profile.save(saved, { ...saved, learning: false });
			this.stop();
			return;
		}
		if (!current || epoch !== this.#epoch || !action || action === "Back") return;
		const { grant, queue } = current;
		if (action === "Preview next range") {
			const w = queue.next(grant.revision);
			if (w) await this.#process(current, w, true);
			return;
		}
		if (action === "Retry failed or interrupted range") return this.retry(ctx, saved);
		await withFileLock(this.profile.file, async () => {
			if (epoch !== this.#epoch || this.#active !== current || !sameGrant(this.profile.read(), current.store, grant))
				return;
			if (action === "Pause" || action === "Resume") queue.pause(grant.revision, action === "Pause");
			else if (action === "Cancel queued ranges") queue.cancel(grant.revision);
		});
		if (action === "Pause" || action === "Cancel queued ranges") {
			this.#previews.clear();
			current.abort.abort();
			current.abort = new AbortController();
		}
		if (action === "Pause" || action === "Resume" || action === "Cancel queued ranges")
			current.floor = new SessionFloor(ctx.sessionManager, queue.captureGeneration(grant.revision));
		this.schedule();
	}
	/** The Enable learning dialog: provider/model, review or automatic, owners, confirm. Saves and returns the consent; undefined when canceled. */
	async enable(ctx: ExtensionContext, saved: Consent, engine: Description): Promise<Consent | undefined> {
		const epoch = this.#epoch;
		if (saved.mode !== "fresh" || !available(engine)) {
			ctx.ui.notify("Essence: writable native store and synthesis/proposal/history v1 required.", "warning");
			return;
		}
		const configured = ctx.modelRegistry.getAvailable();
		const models = configured.filter(supportsSynthesisModel);
		if (!models.length) {
			// Provider names and APIs come from config: no terminal control characters reach the notice.
			const rejected = [...new Set(configured.map(m => `${m.provider} (${synthesisRejection(m)})`))]
				.join(", ")
				.replace(/[\p{Cc}\p{Cf}]/gu, "?");
			ctx.ui.notify(
				`Essence: no provider can receive learning. ${rejected ? `Rejected: ${rejected}.` : "No chat provider is available."} Next: fix a reason above, or add a provider learning accepts, such as a LAN Ollama provider (http://192.168.x.x:11434) or an https provider with an API key, then enable learning again.`,
				"warning",
			);
			return;
		}
		const label = await ctx.ui.select(
			"Which provider and model may receive a session slice and store excerpts?",
			models.map(m => `${m.provider}/${m.id}`),
		);
		const m = models.find(m => `${m.provider}/${m.id}` === label);
		if (!m) return;
		let route;
		try {
			route = await this.#route(ctx, m);
		} catch (e) {
			ctx.ui.notify(`Essence: ${e instanceof Error ? e.message : "unresolved synthesis route"}`, "warning");
			return;
		}
		const policy = await ctx.ui.select("What happens to validated proposals?", [
			"Review first",
			"Apply automatically",
			"Cancel",
		]);
		if (policy !== "Review first" && policy !== "Apply automatically") return;
		const owners = await this.owners.choose(ctx.ui);
		if (!owners) return;
		if (
			!(await ctx.ui.confirm(
				"Enable learning?",
				`New visible conversation text, one short line per tool call (never its output), and selected store excerpts will go to ${label} (wire model ${route.wireModel}) at ${route.endpoint}, using the current credential and routing headers (fingerprint ${route.headerHash.slice(0, 12)}). Past text will not be sent. ${policy}. Turning learning off cannot recall text already sent.${lanNote(m.baseUrl)}`,
			))
		)
			return;
		const next: Consent = {
			...saved,
			learning: this.#grant(saved, m, route, policy === "Review first" ? "review" : "automatic", owners),
		};
		if (epoch !== this.#epoch) return;
		await this.profile.save(saved, next);
		return next;
	}
	/** Learning is on by default: grant the chat model, applying automatically, when it can do synthesis. */
	async enableAutomatic(ctx: ExtensionContext, saved: Consent, engine: Description): Promise<Consent> {
		const m = ctx.model;
		if (saved.mode !== "fresh" || saved.learning || !available(engine) || !m || !supportsSynthesisModel(m))
			return saved;
		let route;
		try {
			route = await this.#route(ctx, m);
		} catch {
			return saved;
		}
		const next: Consent = { ...saved, learning: this.#grant(saved, m, route, "automatic", this.owners.auto()) };
		await this.profile.save(saved, next);
		const note = lanNote(m.baseUrl);
		if (note) ctx.ui.notify(`Essence learning sends to ${m.provider}/${m.id}.${note}`, "info");
		return next;
	}
	/** Resolve the exact wire route without sending anything. */
	async #route(ctx: ExtensionContext, m: Model<Api>): Promise<SynthesisRoute> {
		const key = await ctx.modelRegistry.peekApiKey(m);
		if (!key) throw new Error("no usable local credential for this synthesis route.");
		try {
			const probe = await runSynthesis(m, key, {
				provider: m.provider,
				model: m.id,
				origin: new URL(m.baseUrl).origin,
				system: "",
				prompt: JSON.stringify({ requestHash: "0".repeat(32) }),
				signal: AbortSignal.timeout(5_000),
				commandKey: commandKey(ctx.modelRegistry, m.provider),
			});
			if (probe.kind !== "preview") throw new SynthesisError("unavailable");
			return probe.payload.route;
		} catch {
			throw new Error("unresolved synthesis route; nothing sent.");
		}
	}
	#grant(
		saved: Extract<Consent, { mode: "fresh" }>,
		m: Model<Api>,
		route: SynthesisRoute,
		policy: LearningGrant["policy"],
		owners: LearningGrant["owners"],
	): LearningGrant {
		return {
			revision: crypto.randomUUID(),
			provider: m.provider,
			id: m.id,
			origin: new URL(m.baseUrl).origin,
			baseUrl: m.baseUrl,
			route,
			scope: saved.scope,
			storeId: storeIdentity(saved.path),
			policy,
			owners,
		};
	}
}
