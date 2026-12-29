import { createHash } from "node:crypto";
import { isRecord } from "@thesiclab/trailcam-utils";
import type { CrewPipelineReceipt, ProjectObservation, ProjectRequest, ProjectReservation, ProjectStep } from "./domain";
import { ProjectQueueRevisionError, type ProjectSession, type ProjectStore } from "./store";
import type { WorkBoardOwner, WorkBoardPort, WorkBoardRow } from "./work-board";

export type HelperKind = "interview" | "landing" | "assistant";
export type ModelIntent = { role: "crew-builder" | "task"; model: string; effort: string; args?: readonly string[] };
export type ObservationRef = { source: "native" | "crew" | "github" | "manual"; id: string };
export interface ObserveContext {
	request: ProjectRequest;
	step: ProjectStep;
}
export interface Observation {
	id: string;
	ref: ObservationRef;
	observedAt: number;
	state: "running" | "unknown" | "succeeded" | "failed";
	detail: string;
	proof?: ProjectObservation["proof"];
	reportReady?: true;
	nextCheckAt?: string;
	failureOwner?: string;
	receipt?: { requestId: string; stepId: string; deliveredTo: string; acknowledged: boolean };
	boardOwner?: WorkBoardOwner;
	pr?: {
		head: string;
		base?: string;
		checks: "passed" | "pending" | "failed";
		review: "approved" | "pending" | "changes-requested";
		mergeable: boolean;
		draft: boolean;
		approval?: { head: string; valid: boolean };
	};
}

export interface MainSessionRequest {
	requestId: string;
	stepId: string;
	reservationId: string;
	kind: ProjectStep["kind"];
	target: ProjectStep["target"];
	owner: string;
	trigger: ProjectStep["trigger"];
	proof: string;
	helperKind?: HelperKind;
	failure: string;
	crewSpec?: string;
	mergeMethod?: "squash" | "merge" | "rebase";
	mergeBase?: string;
	modelIntent?: ModelIntent;
}

export type DispatchResult =
	| { status: "accepted"; ref: ObservationRef; model?: string; effort?: string; crewReceipt?: CrewPipelineReceipt }
	| { status: "waiting"; ref: ObservationRef; detail: string }
	| { status: "rejected"; detail: string }
	| { status: "unknown"; detail: string; ref?: ObservationRef; quarantine?: true; crewReceipt?: CrewPipelineReceipt };

export interface CrewCapacity {
	boss: unknown;
	slots: readonly { id: string; free: boolean }[];
}

export interface ProgressNotice {
	requestId: string;
	stepId: string;
	state: Observation["state"];
	owner: string;
	detail: string;
	next: string;
}

export interface HandoffPorts {
	isInteractive(): boolean;
	observe(ref: ObservationRef, context?: ObserveContext): Promise<Observation | undefined>;
	dispatch(request: MainSessionRequest, reservation?: ProjectReservation): Promise<DispatchResult>;
	/** A deferred port must confirm the reservation at the native start after policy approvals. */
	deferredDispatch?: boolean;
	resolveModel?(role: ModelIntent["role"]): ModelIntent | undefined | Promise<ModelIntent | undefined>;
	crewCapacity?(): Promise<CrewCapacity>;
	board?: WorkBoardPort;
	boardOwner?(ref: ObservationRef): WorkBoardOwner | undefined;
	report?(notices: ProgressNotice[]): void;
}

const REF = /^(native|crew|github|manual):(.+)$/;
const CHECK_INTERVAL = 15 * 60_000;
const CREW_FRESHNESS = 60_000;
const GITHUB_FRESHNESS = 60_000;

export function freshGithubRead(startedAt: number, now = Date.now()): boolean {
	const age = now - startedAt;
	return Number.isFinite(age) && age >= -1000 && age <= GITHUB_FRESHNESS;
}

function active(step: ProjectStep): boolean {
	return step.state === "launching" || step.state === "running" || step.state === "unknown";
}

function currentHead(request: ProjectRequest, step: ProjectStep): string | undefined {
	return (
		request.currentTargets?.find(target => target.resource === step.target.resource)?.revision ?? step.target.revision
	);
}

function githubTracker(step: ProjectStep): boolean {
	return step.kind === "check" || step.kind === "review" || step.kind === "merge";
}

function staleReadOnlyTracker(request: ProjectRequest, step: ProjectStep, ref: ObservationRef): boolean {
	return (
		ref.source === "github" &&
		(step.kind === "check" || step.kind === "review") &&
		currentHead(request, step) !== step.target.revision
	);
}

function githubProofMatches(observation: Observation | undefined, step: ProjectStep): boolean {
	const pr = observation?.pr;
	if (
		observation?.state !== "succeeded" ||
		!freshGithubRead(observation.observedAt) ||
		!pr?.base ||
		pr.head !== step.target.revision ||
		(step.observedBase && step.observedBase !== pr.base)
	)
		return false;
	switch (step.kind) {
		case "check":
			return pr.checks === "passed" && observation.proof?.kind === "required-ci";
		case "review":
			return pr.review === "approved" && pr.approval?.head === pr.head && pr.approval.valid;
		case "merge":
			return (
				!!step.mergeBase &&
				pr.base === step.mergeBase &&
				observation.proof?.kind === "merge-to-base" &&
				observation.proof.base === step.mergeBase
			);
		default:
			return false;
	}
}

function checkAt(step: ProjectStep): number | undefined {
	const time = step.trigger.checkAt && Date.parse(step.trigger.checkAt);
	return typeof time === "number" && Number.isFinite(time) ? time : undefined;
}

function observationRef(reference: string | undefined): ObservationRef | undefined {
	const ref = reference ? decodeObservationRef(reference) : undefined;
	return ref?.source === "manual" ? undefined : ref;
}

export function encodeObservationRef(ref: ObservationRef): string {
	return `${ref.source}:${ref.id}`;
}

export function decodeObservationRef(value: string): ObservationRef | undefined {
	const match = REF.exec(value);
	return match ? { source: match[1] as ObservationRef["source"], id: match[2] } : undefined;
}

/** Unknown or stalled build state never grants another slot. Lock state is the allocation authority. */
export function crewFreeSlots(capacity: CrewCapacity, now: number): number {
	const { boss, slots } = capacity;
	if (
		!isRecord(boss) ||
		boss.version !== 1 ||
		boss.mode !== "status" ||
		typeof boss.checked_at !== "string" ||
		!Array.isArray(boss.unreadable_builds) ||
		boss.unreadable_builds.length !== 0 ||
		!Array.isArray(boss.builds)
	)
		return 0;
	const age = now - Date.parse(boss.checked_at);
	if (!Number.isFinite(age) || age < -1000 || age > CREW_FRESHNESS) return 0;
	const ids = new Set(slots.map(slot => slot.id));
	if (slots.length !== ids.size || slots.some(slot => !/^crew-b[1-9]\d?$/.test(slot.id))) return 0;
	const occupied = new Set<string>();
	for (const row of boss.builds) {
		if (!isRecord(row) || !["active", "stalled", "terminal", "unknown"].includes(String(row.state))) return 0;
		if (row.state === "terminal") continue;
		if (typeof row.slot !== "string" || !ids.has(row.slot)) return 0;
		occupied.add(row.slot);
	}
	return slots.filter(slot => slot.free && !occupied.has(slot.id)).length;
}

export function mergeReady(
	observation: Observation | undefined,
	target: ProjectStep["target"],
	base: string | undefined,
): boolean {
	if (
		!observation ||
		observation.state === "unknown" ||
		observation.ref.source !== "github" ||
		observation.ref.id !== target.resource
	)
		return false;
	const pr = observation.pr;
	return (
		!!pr &&
		freshGithubRead(observation.observedAt) &&
		!!target.revision &&
		pr.head === target.revision &&
		pr.checks === "passed" &&
		pr.review === "approved" &&
		pr.mergeable &&
		!pr.draft &&
		!!base &&
		pr.base === base &&
		pr.approval?.head === pr.head &&
		pr.approval.valid
	);
}

export interface HandoffReconciliation {
	ready: { requestId: string; stepId: string }[];
	notices: ProgressNotice[];
	waiting: { requestId: string; question: string }[];
	nextCheckAt?: number;
}

export class ProjectHandoffs {
	#reconciliation = Promise.resolve();

	constructor(
		private readonly store: ProjectStore,
		private readonly session: ProjectSession,
		private readonly ports: HandoffPorts,
	) {}

	async request(requestId: string, stepId: string): Promise<DispatchResult> {
		if (!this.ports.isInteractive()) return { status: "rejected", detail: "An interactive main session is required" };
		const snapshot = await this.store.snapshot();
		const request = snapshot.requests.find(item => item.id === requestId);
		const step = request?.steps.find(item => item.id === stepId);
		if (!request || !step) return { status: "rejected", detail: "Handoff not found" };
		if (step.state !== "planned")
			return { status: "rejected", detail: "The original step is already tracked; do not start it again" };
		let modelIntent: ModelIntent | undefined;
		try {
			if (step.kind === "build" || step.kind === "fix") {
				if (
					step.crewSpec &&
					!request.grants.some(grant => grant.stepId === step.id && !grant.revokedAt && grant.crewSpecSnapshot)
				) {
					return { status: "rejected", detail: "An approved Crew spec snapshot is required" };
				}
				const capacity = await this.ports.crewCapacity?.();
				if (!capacity || crewFreeSlots(capacity, Date.now()) === 0)
					return { status: "rejected", detail: "No verified free Crew slot" };
				modelIntent = await this.ports.resolveModel?.("crew-builder");
			} else if (step.kind === "helper" || step.kind === "panel") {
				modelIntent = await this.ports.resolveModel?.("task");
			}
			if (step.kind === "merge") {
				if (!step.mergeBase) return { status: "rejected", detail: "Merge requires an approved destination" };
				const ref: ObservationRef = { source: "github", id: step.target.resource };
				const current = await this.#read(request, step, ref);
				const head = current?.pr?.head;
				if (
					head &&
					head !== step.target.revision &&
					currentHead(request, step) === step.target.revision &&
					this.ports.isInteractive()
				) {
					await this.session.updateTarget(
						{ requestId, target: { resource: ref.id, revision: head } },
						snapshot.revision,
					);
				}
				if (!mergeReady(current, step.target, step.mergeBase)) {
					return {
						status: "rejected",
						detail:
							"Current PR head, approved destination, required checks, mergeability, and approval must all be confirmed",
					};
				}
			}
			if (!this.ports.isInteractive()) return { status: "rejected", detail: "The interactive session closed" };
			const reservation = await this.session.reserve({ requestId, stepId });
			let outcome: DispatchResult = { status: "rejected", detail: "The handoff did not start" };
			try {
				await this.session.dispatch(
					reservation,
					async (reservedRequest, reservedStep) => {
						if (!this.ports.isInteractive()) throw new Error("The interactive session closed");
						const crewSpec = reservedRequest.grants.find(
							grant => grant.stepId === reservedStep.id && !grant.revokedAt,
						)?.crewSpecSnapshot;
						if (reservedStep.crewSpec && !crewSpec) {
							outcome = { status: "rejected", detail: "An approved Crew spec snapshot is required" };
							return { notStarted: true as const };
						}
						outcome = await this.ports.dispatch(
							{
								requestId: reservedRequest.id,
								stepId: reservedStep.id,
								reservationId: reservation.token,
								kind: reservedStep.kind,
								target: reservedStep.target,
								owner: reservedStep.owner,
								trigger: reservedStep.trigger,
								proof: reservedStep.proof,
								failure: reservedStep.failure,
								crewSpec,
								mergeMethod: reservedStep.mergeMethod,
								mergeBase: reservedStep.mergeBase,
								helperKind: reservedStep.helperKind,
								modelIntent,
							},
							this.ports.deferredDispatch ? reservation : undefined,
						);
						if (outcome.status === "rejected") return { notStarted: true as const };
						if (outcome.status === "unknown" && outcome.ref) {
							return {
								reference: encodeObservationRef(outcome.ref),
								unknown: true as const,
								quarantine: outcome.quarantine,
								crewReceipt: outcome.crewReceipt,
							};
						}
						if (outcome.status === "waiting") return { reference: encodeObservationRef(outcome.ref) };
						if (outcome.status !== "accepted") throw new Error(outcome.detail);
						if (
							modelIntent &&
							(outcome.model !== modelIntent.model ||
								(modelIntent.effort !== "inherit" && outcome.effort !== modelIntent.effort))
						) {
							const reference = encodeObservationRef(outcome.ref);
							outcome = {
								status: "unknown",
								detail: "Launch model or effort was not verified; inspect the original before continuing",
							};
							return { reference, unknown: true as const, quarantine: true as const };
						}
						return { reference: encodeObservationRef(outcome.ref), crewReceipt: outcome.crewReceipt };
					},
					this.ports.deferredDispatch ? { deferred: true } : undefined,
				);
			} catch (error) {
				if (this.ports.isInteractive()) await this.session.release(reservation);
				return { status: "unknown", detail: error instanceof Error ? error.message : "Handoff result is unknown" };
			}
			return outcome;
		} catch (error) {
			return { status: "rejected", detail: error instanceof Error ? error.message : "Handoff preflight failed" };
		}
	}

	/** Verify closeout proof against the source, then let the queue atomically apply at this revision. */
	async verifyForClose(requestId: string): Promise<number> {
		if (!this.ports.isInteractive()) throw new Error("An interactive main session is required");
		const snapshot = await this.#snapshot();
		const request = snapshot.requests.find(item => item.id === requestId);
		if (!request || request.status !== "open") throw new Error(`Request ${requestId} is not open`);
		const checks = await Promise.all(
			request.steps
				.filter(
					step =>
						step.state === "succeeded" &&
						!step.supersededBy &&
						githubTracker(step) &&
						(step.target.resource.startsWith("https://github.com/") || step.lastVerified?.source === "github"),
				)
				.map(async step => {
					const ref = observationRef(step.reference);
					if (
						ref?.source !== "github" ||
						ref.id !== step.target.resource ||
						currentHead(request, step) !== step.target.revision
					)
						return { step, ref: undefined, observation: undefined };
					return { step, ref, observation: await this.#read(request, step, ref) };
				}),
		);
		if (!this.ports.isInteractive()) throw new Error("The interactive session closed");
		for (const { step, ref, observation } of checks) {
			if (ref && step.observedBase && githubProofMatches(observation, step)) continue;
			if (ref) await this.#check(request, step, ref, observation, Date.now(), undefined, snapshot.revision, []);
			throw new Error(
				`Fresh GitHub proof unavailable or changed for ${requestId}/${step.id}; refresh before closing`,
			);
		}
		return snapshot.revision;
	}

	reconcile(options: { now?: number; reopen?: boolean; syncBoard?: boolean } = {}): Promise<HandoffReconciliation> {
		const result = this.#reconciliation.then(() => this.#reconcile(options));
		this.#reconciliation = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	async #reconcile({ now = Date.now(), reopen = false, syncBoard = false }): Promise<HandoffReconciliation> {
		const result: HandoffReconciliation = { ready: [], waiting: [], notices: [] };
		if (!this.ports.isInteractive()) return result;
		let snapshot = await this.#snapshot();
		const requests = snapshot.requests;
		for (const original of requests) {
			for (const originalStep of original.steps) {
				if (!this.ports.isInteractive()) return result;
				const request = snapshot.requests.find(item => item.id === original.id)!;
				const step = request.steps.find(item => item.id === originalStep.id)!;
				const events = snapshot.events.filter(event => event.requestId === request.id && event.stepId === step.id);
				const launch = !step.reference ? events.find(event => event.source === "launch") : undefined;
				const reference = step.reference ?? launch?.reference;
				const ref = observationRef(reference);
				const event = events.find(item => item.reference === reference);
				const refresh = reopen && request.status === "open" && step.state === "succeeded" && githubTracker(step);
				const tracked =
					ref &&
					!step.supersededBy &&
					!staleReadOnlyTracker(request, step, ref) &&
					(ref.source !== "github" || ref.id === step.target.resource) &&
					(active(step) || (refresh && ref.source === "github"));
				if (!tracked && !events.length) continue;
				if (!tracked) {
					if (active(step) && !step.supersededBy && !ref && !launch) continue;
					for (const entry of events) await this.session.acknowledgeEvent(entry.id);
				} else {
					// A live Crew launch must settle its stdout audit before disk-only reconciliation.
					// #snapshot already transitions launches that lost their lease to unknown.
					if (ref.source === "crew" && step.state === "launching") continue;
					if (!reopen && !event && (step.reportReady || (checkAt(step) ?? now) > now)) continue;
					const observation = await this.#read(request, step, ref);
					if (!this.ports.isInteractive()) return result;
					try {
						await this.#check(
							request,
							step,
							ref,
							observation,
							now,
							launch?.id,
							snapshot.revision,
							result.notices,
						);
					} catch (error) {
						if (!(error instanceof ProjectQueueRevisionError) || reopen) throw error;
						// A later snapshot superseded this read. Do not write it or consume its wakeup.
						snapshot = await this.store.snapshot();
						continue;
					}
					for (const entry of events) if (entry.id !== launch?.id) await this.session.acknowledgeEvent(entry.id);
				}
				snapshot = await this.store.snapshot();
			}
		}
		if (!this.ports.isInteractive()) return result;
		result.ready = await this.session.ready();
		const updated = await this.store.snapshot();
		if (!this.ports.isInteractive()) return result;
		for (const request of updated.requests) {
			if (request.status !== "open") continue;
			for (const step of request.steps) {
				if (!active(step) || step.supersededBy || step.reportReady) continue;
				const reference =
					step.reference ??
					updated.events.find(
						event => event.requestId === request.id && event.stepId === step.id && event.source === "launch",
					)?.reference;
				const ref = observationRef(reference);
				if (
					!ref ||
					(ref.source === "github" && ref.id !== step.target.resource) ||
					staleReadOnlyTracker(request, step, ref)
				)
					continue;
				const due = checkAt(step) ?? now;
				const next = due > now ? due : now + CHECK_INTERVAL;
				result.nextCheckAt = Math.min(result.nextCheckAt ?? next, next);
			}
			for (const question of request.questions) {
				if (!question.answer) result.waiting.push({ requestId: request.id, question: question.prompt });
			}
		}
		if (result.notices.length && this.ports.isInteractive()) this.ports.report?.(result.notices);
		if (syncBoard && this.ports.isInteractive() && this.ports.board) {
			await this.ports.board.sync(this.#rows(updated.requests), () => this.ports.isInteractive(), updated.revision);
		}
		return result;
	}

	async #snapshot() {
		const snapshot = await this.store.snapshot();
		if (!snapshot.requests.some(request => request.steps.some(step => step.state === "launching"))) return snapshot;
		// Recover any dead lease before taking a revision to compare after the source read.
		await this.session.ready();
		return this.store.snapshot();
	}

	async #read(request: ProjectRequest, step: ProjectStep, ref: ObservationRef): Promise<Observation | undefined> {
		try {
			const observation = await this.ports.observe(ref, { request, step });
			if (
				observation?.ref.id === ref.id &&
				observation.ref.source === ref.source &&
				(ref.source !== "github" || freshGithubRead(observation.observedAt))
			)
				return observation;
		} catch {
			// An unavailable source is not evidence that the original action failed.
		}
	}

	async #check(
		request: ProjectRequest,
		step: ProjectStep,
		ref: ObservationRef,
		observation: Observation | undefined,
		now: number,
		eventId: string | undefined,
		revision: number,
		notices: ProgressNotice[],
	): Promise<void> {
		const github = ref.source === "github" && githubTracker(step);
		if (github && observation && !freshGithubRead(observation.observedAt)) observation = undefined;
		const refresh = github && step.state === "succeeded";
		const pr = github ? observation?.pr : undefined;
		if (
			pr?.head &&
			pr.head !== step.target.revision &&
			request.status === "open" &&
			currentHead(request, step) === step.target.revision
		) {
			await this.session.updateTarget(
				{
					requestId: request.id,
					target: { resource: step.target.resource, revision: pr.head },
				},
				revision,
			);
			notices.push({
				requestId: request.id,
				stepId: step.id,
				state: "unknown",
				owner: step.owner,
				detail: `GitHub now reports head ${pr.head}; evidence for ${step.target.revision} does not cover it`,
				next: step.trigger.event,
			});
			// Do not attach new-head proof to this step or infer what happened to an original merge.
			return;
		}
		const receipt = observation?.receipt;
		const missingReceipt =
			step.kind === "helper" &&
			observation?.state === "succeeded" &&
			(!receipt?.acknowledged ||
				receipt.requestId !== request.id ||
				receipt.stepId !== step.id ||
				receipt.deliveredTo !== step.owner);
		const reportReady = step.kind === "helper" && (missingReceipt || observation?.reportReady) ? true : undefined;
		let state = missingReceipt ? "running" : (observation?.state ?? "unknown");
		let detail = missingReceipt
			? "Helper report is ready; delivery and receipt are not confirmed"
			: (observation?.detail ??
				(ref.source === "crew"
					? `No verified result for Crew run ${ref.id.split("~", 1)[0]}; check the original, do not restart`
					: "No verified result from the original run"));
		if (github) {
			const exact = !!pr?.base && pr.head === step.target.revision;
			const baseChanged = exact && step.observedBase && step.observedBase !== pr.base && state !== "unknown";
			if (refresh && step.observedBase && githubProofMatches(observation, step)) return;
			if (!exact || (state === "succeeded" && !githubProofMatches(observation, step))) state = "unknown";
			if (baseChanged || (refresh && exact && state === "running" && step.kind !== "merge")) {
				state = step.kind === "merge" && state !== "failed" ? "unknown" : "failed";
				detail = baseChanged
					? `GitHub destination changed from ${step.observedBase} to ${pr?.base}; original proof no longer applies`
					: "GitHub no longer confirms the previously successful result";
			} else if (refresh && state !== "failed") {
				state = "unknown";
				detail = `Cannot revalidate previous GitHub proof: ${detail}`;
			}
		}
		const checkDue = checkAt(step) ?? now;
		const supplied = observation?.nextCheckAt && Date.parse(observation.nextCheckAt);
		const nextCheckAt =
			typeof supplied === "number" && Number.isFinite(supplied) && supplied > now
				? new Date(supplied).toISOString()
				: new Date(now + CHECK_INTERVAL).toISOString();
		const owner = state === "failed" ? (observation?.failureOwner ?? step.owner) : step.owner;
		const next =
			state === "failed"
				? step.failure
				: state === "succeeded"
					? (request.steps.find(candidate => candidate.state === "planned" && candidate.requires.includes(step.id))
							?.trigger.event ?? "Check the request's remaining acceptance criteria")
					: step.trigger.event;
		const proof: ProjectObservation["proof"] =
			state === "succeeded"
				? step.kind === "helper" && ref.source === "native"
					? { kind: "helper-receipt" }
					: observation?.proof
				: undefined;
		const changed = await this.session.observe(
			{
				id: createHash("sha256")
					.update(
						JSON.stringify([
							request.id,
							step.id,
							ref.source,
							ref.id,
							observation?.id ?? checkDue,
							state,
							refresh ? step.lastVerified?.verifiedAt : undefined,
							github && state !== step.state ? revision : undefined,
							reportReady,
							state === "running" || state === "unknown" ? checkDue : undefined,
						]),
					)
					.digest("hex"),
				requestId: request.id,
				stepId: step.id,
				eventId,
				source: ref.source,
				target: step.target,
				reference: encodeObservationRef(ref),
				summary: detail,
				outcome: state,
				proof,
				reportReady,
				refresh: refresh ? true : undefined,
				observedBase: state === "succeeded" ? pr?.base : undefined,
				trigger:
					!reportReady && (state === "running" || state === "unknown")
						? { event: step.trigger.event, checkAt: nextCheckAt }
						: undefined,
				owner,
			},
			github || ref.source === "crew" ? revision : undefined,
		);
		const periodic = state === "running" && now >= Date.parse(step.lastVerified?.verifiedAt ?? "") + CHECK_INTERVAL;
		if (
			changed &&
			(state !== step.state || periodic || (state !== "unknown" && step.lastVerified?.summary !== detail))
		) {
			notices.push({ requestId: request.id, stepId: step.id, state, owner, detail, next });
		}
	}

	#rows(requests: ProjectRequest[]): WorkBoardRow[] {
		const rows: WorkBoardRow[] = [];
		for (const request of requests) {
			if (!request.workBoard) continue;
			const label =
				request.workBoard.ticket && !request.title.startsWith(request.workBoard.ticket)
					? `${request.workBoard.ticket} ${request.title}`
					: request.title;
			if (request.status === "open") {
				for (const question of request.questions) {
					if (!question.answer)
						rows.push({
							key: `${request.id}:question:${question.id}`,
							state: "waiting",
							text: `${label}: ${question.prompt}`,
						});
				}
			}
			if (request.workBoard.feed) continue;
			for (const step of request.steps) {
				if (!step.reference || step.supersededBy) continue;
				const key = `${request.id}:step:${step.id}`;
				if (step.state === "succeeded" && request.status !== "canceled") {
					rows.push({ key, state: "finished", text: label });
				} else if (step.state === "running" && request.status === "open") {
					const ref = decodeObservationRef(step.reference);
					const owner = ref && this.ports.boardOwner?.(ref);
					if (owner) rows.push({ key, state: "running", text: label, owner });
				}
			}
		}
		return rows;
	}
}
