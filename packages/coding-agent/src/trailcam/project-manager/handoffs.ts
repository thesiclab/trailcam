import { createHash } from "node:crypto";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ProjectObservation, ProjectRequest, ProjectReservation, ProjectStep } from "./domain";
import type { ProjectSession, ProjectStore } from "./store";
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
	| { status: "accepted"; ref: ObservationRef; model?: string; effort?: string }
	| { status: "rejected"; detail: string }
	| { status: "unknown"; detail: string; ref?: ObservationRef };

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
	base?: string,
): boolean {
	if (!observation || observation.ref.source !== "github" || observation.ref.id !== target.resource) return false;
	const age = Date.now() - observation.observedAt;
	const pr = observation.pr;
	return (
		!!pr &&
		Number.isFinite(age) &&
		age >= -1000 &&
		age <= CREW_FRESHNESS &&
		!!target.revision &&
		pr.head === target.revision &&
		pr.checks === "passed" &&
		pr.review === "approved" &&
		pr.mergeable &&
		!pr.draft &&
		(!base || pr.base === base) &&
		pr.approval?.head === pr.head &&
		pr.approval.valid
	);
}

export interface HandoffReconciliation {
	ready: { requestId: string; stepId: string }[];
	notices: ProgressNotice[];
	waiting: { requestId: string; question: string }[];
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
				const capacity = await this.ports.crewCapacity?.();
				if (!capacity || crewFreeSlots(capacity, Date.now()) === 0)
					return { status: "rejected", detail: "No verified free Crew slot" };
				modelIntent = await this.ports.resolveModel?.("crew-builder");
			} else if (step.kind === "helper" || step.kind === "panel") {
				modelIntent = await this.ports.resolveModel?.("task");
			}
			if (step.kind === "merge") {
				const ref: ObservationRef = { source: "github", id: step.target.resource };
				const current = await this.ports.observe(ref, { request, step });
				const pr = current?.ref.source === ref.source && current.ref.id === ref.id ? current.pr : undefined;
				if (pr?.head && pr.head !== step.target.revision && this.ports.isInteractive()) {
					await this.session.updateTarget({ requestId, target: { resource: ref.id, revision: pr.head } });
				}
				if (!mergeReady(current, step.target, step.mergeBase)) {
					return {
						status: "rejected",
						detail: "Current PR head, required checks, mergeability, and approval must all be confirmed",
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
								crewSpec: reservedStep.crewSpec,
								mergeMethod: reservedStep.mergeMethod,
								mergeBase: reservedStep.mergeBase,
								helperKind: reservedStep.helperKind,
								modelIntent,
							},
							this.ports.deferredDispatch ? reservation : undefined,
						);
						if (outcome.status === "rejected") return { notStarted: true as const };
						if (outcome.status === "unknown" && outcome.ref) {
							return { reference: encodeObservationRef(outcome.ref), unknown: true as const };
						}
						if (outcome.status !== "accepted") throw new Error(outcome.detail);
						if (
							modelIntent &&
							(outcome.model !== modelIntent.model ||
								(modelIntent.effort !== "inherit" && outcome.effort !== modelIntent.effort))
						) {
							const reference = `audit:${encodeObservationRef(outcome.ref)}`;
							outcome = {
								status: "unknown",
								detail: "Launch model or effort was not verified; inspect the original before continuing",
							};
							return { reference, unknown: true as const };
						}
						return { reference: encodeObservationRef(outcome.ref) };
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
		const snapshot = await this.store.snapshot();
		for (const request of snapshot.requests) {
			for (const step of request.steps) {
				if (!this.ports.isInteractive()) return result;
				const events = snapshot.events.filter(event => event.requestId === request.id && event.stepId === step.id);
				const reference = step.reference ?? events.find(event => event.source === "launch")?.reference;
				const ref = reference && decodeObservationRef(reference);
				if (!ref || (step.state !== "running" && step.state !== "unknown" && step.state !== "launching")) {
					if (step.state === "succeeded" || step.state === "failed") {
						for (const event of events) await this.session.acknowledgeEvent(event.id);
					}
					continue;
				}
				const event = events.find(item => item.reference === reference);
				if (!reopen && !event && (!step.trigger.checkAt || Date.parse(step.trigger.checkAt) > now)) continue;
				await this.#check(request, step, ref, now, step.reference ? undefined : event?.id, result.notices);
				if (!this.ports.isInteractive()) return result;
				for (const entry of events) {
					if (step.reference || entry.reference !== reference) await this.session.acknowledgeEvent(entry.id);
				}
			}
		}
		const updated = await this.store.snapshot();
		if (!this.ports.isInteractive()) return result;
		result.ready = await this.session.ready();
		for (const request of updated.requests) {
			if (request.status !== "open") continue;
			for (const question of request.questions) {
				if (!question.answer) result.waiting.push({ requestId: request.id, question: question.prompt });
			}
		}
		if (result.notices.length && this.ports.isInteractive()) this.ports.report?.(result.notices);
		if (syncBoard && this.ports.isInteractive() && this.ports.board) {
			await this.ports.board.sync(this.#rows(updated.requests), () => this.ports.isInteractive());
		}
		return result;
	}

	async #check(
		request: ProjectRequest,
		step: ProjectStep,
		ref: ObservationRef,
		now: number,
		eventId: string | undefined,
		notices: ProgressNotice[],
	): Promise<void> {
		let observation: Observation | undefined;
		try {
			observation = await this.ports.observe(ref, { request, step });
		} catch {
			// The source being unavailable is not evidence that the job failed.
		}
		if (!this.ports.isInteractive()) return;
		if (observation && (observation.ref.id !== ref.id || observation.ref.source !== ref.source))
			observation = undefined;
		if (observation?.pr?.head && step.target.revision && observation.pr.head !== step.target.revision) {
			if (request.status === "open") {
				await this.session.updateTarget({
					requestId: request.id,
					target: { resource: step.target.resource, revision: observation.pr.head },
				});
			}
			observation = undefined;
		}
		const receipt = observation?.receipt;
		const missingReceipt =
			step.kind === "helper" &&
			observation?.state === "succeeded" &&
			(!receipt?.acknowledged ||
				receipt.requestId !== request.id ||
				receipt.stepId !== step.id ||
				receipt.deliveredTo !== step.owner);
		const state = missingReceipt ? "unknown" : (observation?.state ?? "unknown");
		const detail = missingReceipt
			? "Helper ended; delivery and receipt are not confirmed"
			: (observation?.detail ??
				(ref.source === "crew"
					? `No verified result for Crew run ${ref.id.split("~", 1)[0]}; check the original, do not restart`
					: "No verified result from the original run"));
		const checkDue = step.trigger.checkAt ? Date.parse(step.trigger.checkAt) : now;
		const nextCheckAt = observation?.nextCheckAt ?? new Date(Math.max(now, checkDue) + CHECK_INTERVAL).toISOString();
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
		const changed = await this.session.observe({
			id: createHash("sha256")
				.update(
					JSON.stringify([
						request.id,
						step.id,
						ref.source,
						ref.id,
						observation?.id ?? checkDue,
						state,
						state === "running" || state === "unknown" ? checkDue : undefined,
					]),
				)
				.digest("hex"),
			requestId: request.id,
			stepId: step.id,
			eventId: observation || step.reference ? eventId : undefined,
			source: ref.source,
			target: step.target,
			reference: encodeObservationRef(ref),
			summary: detail,
			outcome: state,
			proof,
			trigger:
				state === "running" || state === "unknown"
					? { event: step.trigger.event, checkAt: nextCheckAt }
					: undefined,
			owner,
		});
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
