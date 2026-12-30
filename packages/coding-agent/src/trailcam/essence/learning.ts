import * as path from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import type { ModelRegistry } from "../../config/model-registry";
import { type Description, EssenceError, type EssenceClient } from "./client";
import { type Consent, type EssenceProfile, storeIdentity } from "./consent";
import { Content, display } from "./content";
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
import type { Api, Model } from "@thesiclab/trailcam-ai";
import { type FailureStage, LearningQueue, validLearningId, type Work } from "./learning-queue";
import { type LearningInterval, type LearningMessage, type LearningSlice, learningSlices } from "./learning-slice";
import { readsRule } from "../hooks/notes-guard";
import { signalLearningFailed } from "../needs-you";
import { masker } from "../small-model";
import { recordedOutcome, showOutcome } from "./outcome";
import { separateRecallCorrections } from "./recall-misses";
import { sortScrapbook } from "./scrapbook";

const MAX_LANDSCAPES = 6;
const ROUTE_PROBE = JSON.stringify({ requestHash: "0".repeat(32) });
type Target = { documentId: string };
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

/** Below synthesis 3 a companion's learning writes to the portrait, so learning does not run with it. */
function available(engine: Description) {
	return (
		engine.storeFormats.write.includes(1) &&
		(engine.capabilities.synthesis ?? 0) >= 3 &&
		["proposal", "history"].every(k => engine.capabilities[k] === 1)
	);
}
const unavailableText =
	"Essence: learning does not run. It needs a writable native store and a newer Essence companion (synthesis v3, proposal v1 and history v1).";
/** Target sets to try in order: the matched landscapes and a new one, fewer until the prompt fits. */
function targetPlans(matched: readonly string[]): Target[][] {
	const targets = [...matched, "landscape:new"].map(documentId => ({ documentId }));
	return targets.map((_, dropped) => [...targets.slice(0, matched.length - dropped), ...targets.slice(-1)]);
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
/** The model the person gave learning, while its address is still the one they agreed to. */
function grantedModel(registry: ModelRegistry, g: LearningGrant): Model<Api> {
	const model = registry.find(g.provider, g.id);
	if (!model || model.id !== g.id || model.provider !== g.provider || !supportsSynthesisModel(model))
		throw new SynthesisError("unavailable", "model");
	if (!g.route || model.baseUrl !== g.baseUrl || new URL(model.baseUrl).origin !== g.origin)
		throw new SynthesisError("unavailable", "route");
	return model;
}
const lanNote = (baseUrl: string) =>
	unencryptedLan(baseUrl) ? " This address uses plain http: the slice travels unencrypted on your LAN." : "";
type Active = {
	store: string;
	/** Companion facts: 1 (Essence 3.11.0): quoted facts with labels, no learning from echoed memory. */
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
/** What the agent must take up with the person: unclear lessons. */
export type LearningNote = {
	ask?: { documentId: string; text: string }[];
};
/** Recheck only the reviewed local login; resolving dispatch auth could refresh sibling accounts. */
async function sameCodexLogin(ctx: ExtensionContext, model: Model<Api>, key: string) {
	const local = await ctx.modelRegistry.peekApiKeyWithBinding(model, ctx.sessionManager.getSessionId());
	return !!local?.codexAccountId && local.apiKey === key;
}

export class LearningRuntime {
	#active?: Active;
	#draining?: Promise<void>;
	/** The last sorting of the scrapbook; tests wait for it. */
	sorting: Promise<void> = Promise.resolve();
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
			!ctx.hasUI ||
			ctx.mode !== "tui" ||
			!ctx.sessionManager.getSessionFile() ||
			!learningSession(ctx.sessionManager.getHeader()) ||
			ctx.sessionManager.getEntries().some(e => e.type === "session_init")
		)
			return;
		if (!available(engine)) {
			ctx.ui.notify(unavailableText, "warning");
			return;
		}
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
				facts: engine.capabilities.facts === 1,
				cards: engine.capabilities.facts === 1 && engine.capabilities.cards === 1,
				grant,
				queue,
				ctx,
				sessionId: ctx.sessionManager.getSessionId(),
				floor: new SessionFloor(ctx.sessionManager, queue.captureGeneration(grant.revision)),
				abort: new AbortController(),
			};
		});
		this.schedule();
		const a = this.#active;
		if (
			a &&
			grant.policy === "automatic" &&
			engine.capabilities.scrapbook === 1 &&
			engine.capabilities.memorySave === 1 &&
			!ctx.sessionManager.getEntries().some(e => e.type === "message")
		)
			// After the one a session switch just stopped, which may still hold the notes.
			this.sorting = this.sorting.then(() => this.#sort(a)).catch(() => {});
	}
	/** Sorts the scrapbook notes of finished chats in the background, with the model and the consent of learning. */
	async #sort(a: Active) {
		const { ctx, grant: g, abort } = a;
		const { signal } = abort;
		const valid = () =>
			this.#active === a &&
			!signal.aborted &&
			this.owners.matches(g) &&
			a.queue.active(g.revision) &&
			sameGrant(this.profile.read(), a.store, g);
		if (!valid()) return;
		const model = grantedModel(ctx.modelRegistry, g);
		const { notes, places } = await sortScrapbook({
			profile: this.profile,
			sessionId: a.sessionId,
			store: new Content(this.client, a.store, this.profile.file, write => {
				if (write && !valid()) throw new SynthesisError("consent_changed");
			}),
			valid,
			fits: (system, prompt) => fitsContext(model, system, prompt),
			ask: async (system, prompt) => {
				const key = await ctx.modelRegistry.peekApiKeyWithBinding(model, ctx.sessionManager.getSessionId());
				if (!key) throw new SynthesisError("unavailable");
				const result = await runSynthesis(model, key, {
					provider: g.provider,
					model: g.id,
					origin: g.origin,
					system,
					prompt,
					signal,
					route: g.route,
					claim: async send => {
						let response: Promise<Response> | undefined;
						await withFileLock(
							this.profile.file,
							async () => {
								if (!valid()) return;
								if (model.api === "openai-codex-responses" && !(await sameCodexLogin(ctx, model, key.apiKey)))
									throw new SynthesisError("unavailable", "route");
								if (valid()) response = send();
							},
							{ signal },
						);
						return response ?? false;
					},
				});
				if (result.kind !== "output") throw new SynthesisError("unavailable");
				return result.output;
			},
			isRule: (lines, replace) => readsRule(ctx, lines, replace),
			mask: masker(ctx),
			model: { provider: g.provider, id: g.id },
		});
		if (notes)
			ctx.ui.notify(
				`Essence: kept ${notes} scrapbook note${notes === 1 ? "" : "s"} in ${display(places.join(", "))}.`,
				"info",
			);
	}
	capture(ctx: ExtensionContext, event: CaptureEvent | "Handoff") {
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
				!(event === "Handoff"
					? this.owners.native("SessionEnd") || this.owners.native("PreCompact")
					: this.owners.native(event)) ||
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
			// Abort the locked consent save before it can replace the old capture boundary.
			if (event === "Handoff")
				throw new Error("Could not queue pending text. Learning choice unchanged. Retry in /essence → Learning.");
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
			// Keep journal dates local, outside the synthesis messages and their wire-size bounds.
			const userDays = new Map<LearningMessage, number>();
			for (const [from, to] of intervals) for (const s of learningSlices(branch, from, to, userDays)) slices.push(s);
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
			const { messages, topics } = separateRecallCorrections(s.messages);
			const misses = topics.map(({ source }) => ({ day: userDays.get(source)!, matched: false }));
			if (topics.length && !messages.some(m => m.role === "user")) {
				if (preview) ctx.ui.notify("Only a possible recall correction; no synthesis request to preview.", "info");
				else
					await withFileLock(
						this.profile.file,
						async () => {
							if (!valid() || !q.current(w, "ready")) return;
							stage = "source verification";
							await readLearningRange(w, q.key, abort.signal);
							stage = "queue";
							if (valid()) q.finishCorrections(w, misses);
						},
						{ signal: abort.signal },
					);
				return;
			}
			stage = "model";
			const model = grantedModel(ctx.modelRegistry, g);
			stage = "credential";
			const key = await ctx.modelRegistry.peekApiKeyWithBinding(model, ctx.sessionManager.getSessionId());
			if (!key) throw new SynthesisError("unavailable");
			if (!valid()) throw new SynthesisError("consent_changed");
			const range = bodySource(w, s);
			let base: Record<string, unknown> = {
				path,
				model: { provider: g.provider, id: g.id },
				source: range,
			};
			let p: unknown;
			stage = "browse.list";
			const landscapes = await this.#landscapes(path, abort.signal);
			const plans = targetPlans(matchLandscapes(landscapes, messages));
			// A trigger in nearby typed context is a topic match, not proof the fact was stored.
			for (const [i, { text }] of topics.entries())
				misses[i].matched = !!text && matchLandscapes(landscapes, [{ role: "user", text }]).length > 0;
			stage = "proposal.prepare";
			for (const [i, targets] of plans.entries()) {
				const next = {
					...base,
					targets,
					schemaVersion: 2,
					...(a.facts && { facts: true }),
					...(a.cards && { cards: true }),
				};
				try {
					p = await this.client.request("proposal.prepare", { ...next, messages }, abort.signal);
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
			if (
				!isRecord(p) ||
				!validLearningId(p.snapshotId) ||
				typeof p.system !== "string" ||
				typeof p.prompt !== "string"
			)
				throw new SynthesisError("unavailable");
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
				claim: preview
					? undefined
					: (send, phase) => {
							const { promise, resolve, reject } = Promise.withResolvers<Response | false>();
							stage = "dispatch claim";
							void withFileLock(
								this.profile.file,
								async () => {
									if (!valid() || !(ctx.isIdle() && !ctx.hasPendingMessages())) {
										resolve(false);
										return;
									}
									if (
										model.api === "openai-codex-responses" &&
										!(await sameCodexLogin(ctx, model, key.apiKey))
									)
										throw new SynthesisError("unavailable", "route");
									try {
										await readLearningRange(w, q.key, abort.signal);
									} catch (err) {
										// The adapter normalizes claim errors. Retain the journal result for the queue.
										dispatchCheck = { error: err };
										return resolve(false);
									}
									if (!valid() || !q.current(w, "ready") || !ctx.isIdle() || ctx.hasPendingMessages())
										return resolve(false);
									if (phase === "device-check") return resolve(send());
									if (!(attempt = q.attempt(w, misses))) return resolve(false);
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
							...(a.facts && { messages }),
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
					showOutcome(ctx, ...recordedOutcome(result.output, r, String(status)));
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
			ctx.ui.notify(unavailableText, "warning");
			return;
		}
		const a = this.#active;
		const current = a && sameGrant(saved, a.store, a.grant) ? a : undefined;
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
		const trend =
			current && sameGrant(this.profile.read(), current.store, current.grant)
				? current.queue.recallTrend(current.grant.revision)
				: undefined;
		const recall = trend
			? `Recall misses? 7d: ${trend.recent} (topic matches: ${trend.matched}), prior 7d: ${trend.prior} · `
			: trend === null
				? "Recall counts unavailable · "
				: "";
		const action = await ctx.ui.select(`Learning: ${paused}${recall}${status || "no queued ranges"}`, choices);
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
	/** An explicit chat-model switch may change the learning destination, never its policy or hook owners. */
	async chooseOnSwitch(ctx: ExtensionContext, saved: Consent, engine: Description) {
		const active = this.#active;
		if (!active || saved.mode !== "fresh" || !saved.learning || !sameGrant(saved, active.store, active.grant)) return;
		const next = await this.enable(ctx, saved, engine, true);
		if (next && active === this.#active) await this.start(ctx, next, engine);
	}
	/** The Enable learning dialog. A model-only change keeps the existing grant's other choices. */
	async enable(
		ctx: ExtensionContext,
		saved: Consent,
		engine: Description,
		modelOnly = false,
	): Promise<Consent | undefined> {
		const epoch = this.#epoch;
		if (saved.mode !== "fresh" || !available(engine)) {
			ctx.ui.notify(unavailableText, "warning");
			return;
		}
		const prior = modelOnly && saved.learning;
		const models: Model<Api>[] = [];
		const reasons = new Set<string>();
		for (const m of ctx.modelRegistry.getAvailable()) {
			const reason =
				synthesisRejection(m) ?? (fitsContext(m, "", ROUTE_PROBE) ? undefined : "context window too small");
			if (reason) reasons.add(`${m.provider} (${reason})`);
			else models.push(m);
		}
		if (!models.length && !prior) {
			// Provider names and APIs come from config: no terminal control characters reach the notice.
			const rejected = [...reasons].join(", ").replace(/[\p{Cc}\p{Cf}]/gu, "?");
			ctx.ui.notify(
				`Essence: no provider can receive learning. ${rejected ? `Rejected: ${rejected}.` : "No chat provider is available."} Next: fix a reason above, or add a provider learning accepts, such as a LAN Ollama provider (http://192.168.x.x:11434) or an https provider with an API key, then enable learning again.`,
				"warning",
			);
			return;
		}
		const chat = ctx.model;
		const preferred = models.find(
			m => m.provider === chat?.provider && m.id === chat.id && m.baseUrl === chat.baseUrl && m.api === chat.api,
		);
		const ordered = preferred ? [preferred, ...models.filter(m => m !== preferred)] : models;
		const labels = ordered.map(m => `${m.provider}/${m.id}`);
		const keep = prior && `Keep current learning choice: ${prior.provider}/${prior.id}`;
		const label = await ctx.ui.select(
			prior
				? `Chat model changed. Which model should propose updates to memory?\n${preferred ? "" : "The new chat model is not eligible. "}This model receives parts of your chat and memory. Choose “Keep current learning choice” to leave the learning model and its approved destination unchanged.`
				: "Which provider and model may receive a session slice and store excerpts?",
			keep ? (preferred ? [...labels, keep] : [keep, ...labels]) : labels,
		);
		const m = ordered[labels.indexOf(label ?? "")];
		if (!m) return;
		let route;
		try {
			route = await this.#route(ctx, m);
		} catch (e) {
			ctx.ui.notify(`Essence: ${e instanceof Error ? e.message : "unresolved synthesis route"}`, "warning");
			return;
		}
		if (
			prior &&
			m.provider === prior.provider &&
			m.id === prior.id &&
			m.baseUrl === prior.baseUrl &&
			JSON.stringify(route) === JSON.stringify(prior.route)
		)
			return;
		const policy = prior
			? prior.policy === "review"
				? "Review first"
				: "Apply automatically"
			: await ctx.ui.select("What happens to validated proposals?", [
					"Review first",
					"Apply automatically",
					"Cancel",
				]);
		if (policy !== "Review first" && policy !== "Apply automatically") return;
		const owners = prior ? prior.owners : await this.owners.choose(ctx.ui);
		if (!owners) return;
		if (
			!(await ctx.ui.confirm(
				prior ? "Change learning model?" : "Enable learning?",
				`New visible conversation text, one short line per tool call (never its output), and selected store excerpts will go to ${label} (wire model ${route.wireModel}) at ${route.endpoint}, using the current credential and routing headers (fingerprint ${route.headerHash.slice(0, 12)}).${m.provider === "anthropic" ? " A verified local Claude login can refresh for the same account and organization." : ""}${m.api === "openai-codex-responses" ? " Preview stays on this computer. Only when sending, ChatGPT performs its normal separate device check, which can include a device token, locale and time zone. It does not change the message, model, destination or login. A changed login token needs new consent." : ""} ${saved.learning ? "Earlier queued ranges are held for explicit retry, not automatically sent to the new destination." : "Past text will not be sent."} ${policy}. Turning learning off cannot recall text already sent.${lanNote(m.baseUrl)}`,
			))
		)
			return;
		if (epoch !== this.#epoch) return;
		const grant = this.#grant(saved, m, route, policy === "Review first" ? "review" : "automatic", owners);
		const next: Consent = { ...saved, learning: grant };
		const previous = saved.learning;
		if (previous && previous.storeId === grant.storeId && previous.scope === grant.scope) {
			// The proof on each queued entry includes its revision. Keep that lineage, but
			// publish a distinct choice so an older tab cannot dispatch or commit a late result.
			grant.choiceId = grant.revision;
			grant.revision = previous.revision;
			await this.profile.save(saved, next, async () => {
				if (epoch !== this.#epoch) throw new EssenceError("conflict");
				const active = this.#active;
				if (active && sameGrant(saved, active.store, active.grant)) this.capture(ctx, "Handoff");
				const queue = new LearningQueue(path.dirname(this.profile.file), this.profile.learningKey());
				queue.bind(previous.revision);
				queue.holdForChoice(previous.revision);
			});
		} else await this.profile.save(saved, next);
		return next;
	}
	/** Learning is on by default: grant the chat model, applying automatically, when it can do synthesis. */
	async enableAutomatic(ctx: ExtensionContext, saved: Consent, engine: Description): Promise<Consent> {
		const m = ctx.model;
		if (
			saved.mode !== "fresh" ||
			saved.learning ||
			!available(engine) ||
			!m ||
			m.api === "openai-codex-responses" ||
			!supportsSynthesisModel(m)
		)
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
		const key = await ctx.modelRegistry.peekApiKeyWithBinding(m, ctx.sessionManager.getSessionId());
		if (!key) throw new Error("no usable local credential for this synthesis route.");
		try {
			const probe = await runSynthesis(m, key, {
				provider: m.provider,
				model: m.id,
				origin: new URL(m.baseUrl).origin,
				system: "",
				prompt: ROUTE_PROBE,
				signal: AbortSignal.timeout(5_000),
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
