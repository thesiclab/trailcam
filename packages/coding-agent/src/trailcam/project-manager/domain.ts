export const PROJECT_STEP_KINDS = [
	"report",
	"spec",
	"verify",
	"helper",
	"panel",
	"build",
	"push",
	"review",
	"fix",
	"check",
	"merge",
	"release",
	"live",
	"close",
] as const;
export type ProjectStepKind = (typeof PROJECT_STEP_KINDS)[number];
export type ProjectStepState = "planned" | "reserved" | "launching" | "running" | "unknown" | "succeeded" | "failed";

export interface ProjectTarget {
	resource: string;
	revision?: string;
}

export interface ProjectTrigger {
	event: string;
	checkAt?: string;
}

export interface ProjectEvidence {
	source: string;
	target: ProjectTarget;
	reference: string;
	summary: string;
	verifiedAt: string;
	proof?: ProjectNativeProof;
}

export const PROJECT_PROOF_KINDS = ["crew-build", "required-ci", "merge-to-base", "helper-receipt"] as const;
export type ProjectProofKind = (typeof PROJECT_PROOF_KINDS)[number];

export interface ProjectNativeProof {
	kind: ProjectProofKind;
	base?: string;
}

export interface ProjectCriterion {
	id: string;
	description: string;
	proof: { description: string; source: string; target: ProjectTarget } & Partial<ProjectNativeProof>;
	evidence?: ProjectEvidence;
}

export interface ProjectQuestion {
	id: string;
	prompt: string;
	owner: string;
	/** Defaults to the whole request. */
	blocks?: string[];
	/** Acknowledging a negative or indeterminate answer does not unblock this work. */
	approval?: true;
	answer?: string;
	received?: true;
}

export interface ProjectGrant {
	stepId: string;
	authorizedAt: string;
	crewSpecSnapshot?: string;
	revokedAt?: string;
}

export interface ProjectStepInput {
	id: string;
	kind: ProjectStepKind;
	target: ProjectTarget;
	owner: string;
	trigger: ProjectTrigger;
	proof: string;
	failure: string;
	requires?: string[];
	dedupeKey?: string;
	helperKind?: "interview" | "landing" | "assistant";
	crewSpec?: string;
	mergeMethod?: "squash" | "merge" | "rebase";
	mergeBase?: string;
	/** Replace settled work or an obsolete read-only PR tracker. */
	supersedes?: string;
}

/** Crew's --model-id syntax. Broker policy, not the parser, decides which IDs may run. */
export function isCrewModelId(value: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/.test(value);
}

export interface CrewPipelineReceipt {
	folder: string;
	status: "reviewed" | "fixed" | "skipped";
	proof?: string;
}

export interface ProjectStep extends ProjectStepInput {
	requires: string[];
	dedupeKey: string;
	state: ProjectStepState;
	/** The helper finished, but its report has not been acknowledged. */
	reportReady?: true;
	/** Destination verified by the latest successful PR observation. */
	observedBase?: string;
	reference?: string;
	/** Exact terminal result reported by the original Crew command, not completion evidence. */
	crewReceipt?: CrewPipelineReceipt;
	lastVerified?: ProjectEvidence;
	supersededBy?: string;
}

export interface ProjectRequestInput {
	id: string;
	title: string;
	outcome: string;
	exclusions: string[];
	decisionMaker: string;
	dependencies: string[];
	criteria: Omit<ProjectCriterion, "evidence">[];
	owner: string;
	trigger: ProjectTrigger;
	allowedKinds?: ProjectStepKind[];
}

export interface ProjectRequest extends ProjectRequestInput {
	workBoard?: { ticket?: string; feed?: "linear" | "github" | "activity" };
	status: "open" | "completed" | "canceled";
	allowedKinds: ProjectStepKind[];
	/** Latest source-verified revisions, separate from the originally requested proof targets. */
	currentTargets?: ProjectTarget[];
	criteria: ProjectCriterion[];
	steps: ProjectStep[];
	questions: ProjectQuestion[];
	grants: ProjectGrant[];
	hold?: string;
	reason?: string;
	lastVerified?: ProjectEvidence;
}

export interface ProjectEvent {
	id: string;
	requestId: string;
	stepId: string;
	source: string;
	reference: string;
	summary: string;
}

export interface ProjectObservation {
	id: string;
	requestId: string;
	stepId: string;
	eventId?: string;
	source: string;
	target: ProjectTarget;
	reference: string;
	summary: string;
	outcome: "running" | "unknown" | "succeeded" | "failed";
	reportReady?: true;
	/** Reverify live GitHub truth, including a previously successful tracker. */
	refresh?: true;
	observedBase?: string;
	criteria?: string[];
	proof?: ProjectNativeProof;
	owner?: string;
	trigger?: ProjectTrigger;
}

export type ProjectCommand =
	| { type: "create"; request: ProjectRequestInput }
	| { type: "plan"; requestId: string; step: ProjectStepInput }
	| { type: "ask"; requestId: string; question: Omit<ProjectQuestion, "answer" | "received"> }
	| { type: "receive-answer"; requestId: string; questionId: string; answer: string }
	| { type: "track"; requestId: string; owner: string; trigger: ProjectTrigger }
	| { type: "complete"; requestId: string; reason: string };

export type OperatorCommand =
	| { type: "grant"; requestId: string; stepId: string; crewSpecSnapshot?: string }
	| { type: "revoke"; requestId: string; stepId: string }
	| { type: "hold"; requestId: string; reason?: string }
	| { type: "focus"; requestIds?: string[] }
	| { type: "prioritize"; requestId: string; before?: string }
	| { type: "answer"; requestId: string; questionId: string; answer: string }
	| { type: "board"; requestId: string; workBoard?: ProjectRequest["workBoard"] }
	| { type: "cancel"; requestId: string; reason: string };

export interface ProjectStepAddress {
	requestId: string;
	stepId: string;
}

export interface ProjectReservation extends ProjectStepAddress {
	readonly token: string;
}

export interface ProjectSnapshot {
	revision: number;
	focus?: string[];
	requests: ProjectRequest[];
	events: ProjectEvent[];
}

export interface StoredStep extends ProjectStep {
	launch?: { sessionId: string; token: string; confirmed?: true };
	observations: string[];
}

export interface StoredRequest extends ProjectRequest {
	steps: StoredStep[];
	targets: ProjectTarget[];
}

export interface QueueState {
	version: 1;
	revision: number;
	eventRevision: number;
	focus?: string[];
	requests: StoredRequest[];
	events: { event: ProjectEvent; acknowledged?: true }[];
}

const localKinds: readonly ProjectStepKind[] = ["report", "spec", "verify"];
const manualKinds: readonly ProjectStepKind[] = ["panel", "push", "release", "live", "close"];
const privateKinds: ProjectStepKind[] = ["report", "spec", "verify", "helper", "panel"];
const activeStates: readonly ProjectStepState[] = ["reserved", "launching", "running", "unknown"];
const terminalStates: readonly ProjectStepState[] = ["succeeded", "failed"];
const proofSteps: Record<ProjectProofKind, readonly ProjectStepKind[]> = {
	"crew-build": ["build", "fix"],
	"required-ci": ["check"],
	"merge-to-base": ["merge"],
	"helper-receipt": ["helper"],
};

function text(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
		throw new Error(`${label} must be nonempty text`);
	}
	return value;
}

function list(values: string[], label: string): string[] {
	if (!Array.isArray(values)) throw new Error(`${label} must be a list`);
	const result = values.map(value => text(value, label));
	if (new Set(result).size !== result.length) throw new Error(`${label} contains duplicates`);
	return result;
}

function target(value: ProjectTarget): ProjectTarget {
	const resource = text(value.resource, "Target resource");
	return value.revision === undefined ? { resource } : { resource, revision: text(value.revision, "Target revision") };
}

function trigger(value: ProjectTrigger): ProjectTrigger {
	const event = text(value.event, "Trigger event");
	if (value.checkAt === undefined) return { event };
	if (typeof value.checkAt !== "string" || !Number.isFinite(Date.parse(value.checkAt))) {
		throw new Error("Trigger checkAt must be a date and time");
	}
	return { event, checkAt: value.checkAt };
}

function nativeProof(kind?: ProjectProofKind, base?: string): ProjectNativeProof | undefined {
	if (kind === undefined && base === undefined) return undefined;
	if (kind === undefined || !PROJECT_PROOF_KINDS.includes(kind)) throw new Error("Unknown native proof kind");
	if (base !== undefined && kind !== "merge-to-base") throw new Error("Only merge proof can specify a base");
	return base === undefined ? { kind } : { kind, base: text(base, "Proof base") };
}

function matches(a: ProjectTarget, b: ProjectTarget): boolean {
	return a.resource === b.resource && a.revision === b.revision;
}

export function currentProjectTarget(request: ProjectRequest | StoredRequest, original: ProjectTarget): ProjectTarget {
	const targets = "targets" in request ? request.targets : request.currentTargets;
	return targets?.find(entry => entry.resource === original.resource) ?? original;
}

function stale(request: StoredRequest, step: ProjectStep): boolean {
	return step.target.revision !== undefined && !matches(step.target, currentProjectTarget(request, step.target));
}

function readonlyPrTracker(step: ProjectStep): boolean {
	return step.kind === "check" || step.kind === "review";
}

function mergeBaseFor(step: Pick<ProjectStepInput, "kind" | "target" | "mergeBase">): string | undefined {
	if (step.kind !== "merge") {
		if (step.mergeBase !== undefined) throw new Error("Only merge steps can name a merge base");
		return undefined;
	}
	if (!step.target.revision) throw new Error("Merge must name the exact PR head");
	return text(step.mergeBase, "Merge base");
}

export function getRequest(state: QueueState, id: string): StoredRequest {
	const request = state.requests.find(entry => entry.id === id);
	if (!request) throw new Error(`Unknown project request: ${id}`);
	return request;
}

export function getStep(request: StoredRequest, id: string): StoredStep {
	const step = request.steps.find(entry => entry.id === id);
	if (!step) throw new Error(`Unknown project step: ${request.id}/${id}`);
	return step;
}

function open(request: StoredRequest): void {
	if (request.status !== "open") throw new Error(`Request ${request.id} is ${request.status}`);
}

function question(request: StoredRequest, id: string): ProjectQuestion {
	const result = request.questions.find(entry => entry.id === id);
	if (!result) throw new Error(`Unknown project question: ${id}`);
	return result;
}

function missingProof(request: StoredRequest): void {
	const ids = request.criteria.filter(criterion => !criterion.evidence).map(criterion => criterion.id);
	if (ids.length) throw new Error(`Missing verified proof: ${ids.join(", ")}`);
}

function readyIgnoringPriority(
	state: QueueState,
	request: StoredRequest,
	step: StoredStep,
	grantRequired: boolean,
	beforeEffect = true,
): void {
	open(request);
	if (request.hold || (state.focus && !state.focus.includes(request.id)))
		throw new Error(`Request ${request.id} is held`);
	if (step.supersededBy) throw new Error(`Step ${step.id} was superseded by ${step.supersededBy}`);
	mergeBaseFor(step);
	if (stale(request, step)) throw new Error(`Step ${step.id} is for a stale target revision`);
	for (const dependency of request.dependencies) {
		if (getRequest(state, dependency).status !== "completed") throw new Error(`Waiting for request ${dependency}`);
	}
	for (const dependency of step.requires) {
		let required = getStep(request, dependency);
		while (required.supersededBy) required = getStep(request, required.supersededBy);
		if (required.state !== "succeeded" || stale(request, required))
			throw new Error(`Waiting for step ${required.id}`);
	}
	const pending = request.questions.find(
		item =>
			(!item.received || (item.approval && item.answer?.trim().toLowerCase() !== "yes")) &&
			(!item.blocks || item.blocks.includes(step.id) || (step.supersedes && item.blocks.includes(step.supersedes))),
	);
	if (pending) {
		if (pending.received) throw new Error(`Approval not given for ${pending.id}`);
		throw new Error(
			`Waiting for ${pending.answer ? `${pending.owner} to receive the answer to` : "an answer to"} ${pending.id}`,
		);
	}
	if (grantRequired && !request.grants.some(grant => grant.stepId === step.id && !grant.revokedAt)) {
		throw new Error(`Step ${step.id} is not authorized`);
	}
	if (beforeEffect && step.kind === "close") {
		missingProof(request);
		if (
			request.steps.some(
				other => other !== step && !other.supersededBy && (other.state !== "succeeded" || stale(request, other)),
			)
		) {
			throw new Error("Cannot close while other steps are unresolved");
		}
	}
}

function lane(kind: ProjectStepKind): string {
	return kind === "build" || kind === "fix" ? "crew" : kind;
}

function conflictingStep(state: QueueState, step: StoredStep): StoredStep | undefined {
	for (const request of state.requests) {
		for (const other of request.steps) {
			if (other === step || other.supersededBy || (readonlyPrTracker(other) && stale(request, other))) continue;
			const sameTarget = other.kind === step.kind && other.target.resource === step.target.resource;
			const sameKey = other.dedupeKey === step.dedupeKey;
			if (
				(sameKey ||
					(sameTarget && step.kind !== "helper" && step.kind !== "panel" && !localKinds.includes(step.kind))) &&
				(activeStates.includes(other.state) ||
					(other.state === "succeeded" && (sameKey || matches(other.target, step.target))))
			)
				return other;
		}
	}
	return undefined;
}

export function assertDispatchable(state: QueueState, request: StoredRequest, step: StoredStep): void {
	readyIgnoringPriority(state, request, step, true);
	const conflict = conflictingStep(state, step);
	if (conflict) throw new Error(`Step ${conflict.id} already covers this action (${conflict.state})`);
	for (const earlier of state.requests) {
		if (earlier === request) break;
		for (const candidate of earlier.steps) {
			if (lane(candidate.kind) !== lane(step.kind) || !["planned", "reserved"].includes(candidate.state)) continue;
			try {
				readyIgnoringPriority(state, earlier, candidate, true);
			} catch {
				continue;
			}
			if (!conflictingStep(state, candidate)) throw new Error(`Higher-priority request ${earlier.id} is ready`);
		}
	}
}

export function activeHelpers(state: QueueState): number {
	let count = 0;
	for (const request of state.requests) {
		for (const step of request.steps) {
			if (step.kind === "helper" && !step.reportReady && activeStates.includes(step.state)) count++;
		}
	}
	return count;
}

export function applyCommand(state: QueueState, command: ProjectCommand): boolean {
	if (command.type === "create") {
		const input = command.request;
		const id = text(input.id, "Request ID");
		if (state.requests.some(request => request.id === id)) throw new Error(`Request ${id} already exists`);
		const dependencies = list(input.dependencies, "Request dependencies");
		for (const dependency of dependencies) getRequest(state, dependency);
		const allowedKinds = list(input.allowedKinds ?? privateKinds, "Allowed steps") as ProjectStepKind[];
		if (allowedKinds.some(kind => !PROJECT_STEP_KINDS.includes(kind)))
			throw new Error("Unknown step kind in request scope");
		if (!Array.isArray(input.criteria) || !input.criteria.length)
			throw new Error("Define at least one acceptance criterion");
		const criteria = input.criteria.map(item => ({
			id: text(item.id, "Criterion ID"),
			description: text(item.description, "Acceptance criterion"),
			proof: {
				description: text(item.proof.description, "Required proof"),
				source: text(item.proof.source, "Proof source"),
				target: target(item.proof.target),
				...nativeProof(item.proof.kind, item.proof.base),
			},
		}));
		list(
			criteria.map(item => item.id),
			"Criterion IDs",
		);
		state.requests.push({
			id,
			title: text(input.title, "Request title"),
			outcome: text(input.outcome, "Requested outcome"),
			exclusions: list(input.exclusions, "Exclusions"),
			decisionMaker: text(input.decisionMaker, "Decision maker"),
			owner: text(input.owner, "Request owner"),
			trigger: trigger(input.trigger),
			dependencies,
			allowedKinds,
			criteria,
			status: "open",
			steps: [],
			questions: [],
			grants: [],
			targets: [],
		});
		return true;
	}
	const request = getRequest(state, command.requestId);
	open(request);
	switch (command.type) {
		case "plan": {
			const input = command.step;
			const id = text(input.id, "Step ID");
			if (request.steps.some(step => step.id === id)) throw new Error(`Step ${id} already exists`);
			if (!request.allowedKinds.includes(input.kind))
				throw new Error(`Step kind ${input.kind} is outside this request's scope`);
			const stepTarget = target(input.target);
			const helperKind = input.kind === "helper" ? (input.helperKind ?? "assistant") : undefined;
			if (
				(input.helperKind !== undefined && !helperKind) ||
				(helperKind !== undefined && !["interview", "landing", "assistant"].includes(helperKind))
			) {
				throw new Error("Invalid helper kind for this step");
			}
			const crewSpec = input.crewSpec === undefined ? undefined : text(input.crewSpec, "Crew spec reference");
			if (crewSpec && input.kind !== "build" && input.kind !== "fix")
				throw new Error("Only Crew steps can name a build spec");
			const mergeMethod = input.mergeMethod;
			if (
				mergeMethod !== undefined &&
				(input.kind !== "merge" || !["squash", "merge", "rebase"].includes(mergeMethod))
			) {
				throw new Error("Invalid merge method for this step");
			}
			const mergeBase = mergeBaseFor(input);
			const requires = list(input.requires ?? [], "Step dependencies");
			for (const dependency of requires) getStep(request, dependency);
			const previous = input.supersedes ? getStep(request, input.supersedes) : undefined;
			if (previous) {
				const replaceableStale =
					stale(request, previous) &&
					(previous.state === "planned" ||
						previous.state === "succeeded" ||
						(readonlyPrTracker(previous) && matches(stepTarget, currentProjectTarget(request, previous.target))));
				if (previous.supersededBy || (previous.state !== "failed" && !replaceableStale)) {
					throw new Error(`Step ${previous.id} cannot be replaced; verify its outcome first`);
				}
				if (previous.kind !== input.kind || previous.target.resource !== stepTarget.resource) {
					throw new Error("A replacement must address the same action and resource");
				}
				const checked = new Set<string>();
				const checkDependencies = (dependency: StoredStep) => {
					if (dependency === previous) throw new Error("A replacement cannot depend on the replaced step");
					if (checked.has(dependency.id)) return;
					checked.add(dependency.id);
					if (dependency.supersededBy) checkDependencies(getStep(request, dependency.supersededBy));
					else for (const required of dependency.requires) checkDependencies(getStep(request, required));
				};
				for (const dependency of requires) checkDependencies(getStep(request, dependency));
			}
			const dedupeKey =
				input.dedupeKey === undefined
					? JSON.stringify([
							input.kind,
							stepTarget.resource,
							stepTarget.revision,
							helperKind,
							localKinds.includes(input.kind) || input.kind === "helper" ? request.id : undefined,
						])
					: text(input.dedupeKey, "Step deduplication key");
			if (request.steps.some(step => step !== previous && !step.supersededBy && step.dedupeKey === dedupeKey)) {
				throw new Error("This action is already planned for the request");
			}
			request.steps.push({
				id,
				kind: input.kind,
				target: stepTarget,
				owner: text(input.owner, "Step owner"),
				trigger: trigger(input.trigger),
				proof: text(input.proof, "Step proof"),
				failure: text(input.failure, "Step failure path"),
				requires,
				dedupeKey,
				...(helperKind ? { helperKind } : {}),
				...(crewSpec ? { crewSpec } : {}),
				...(mergeMethod ? { mergeMethod } : {}),
				...(mergeBase ? { mergeBase } : {}),
				...(previous ? { supersedes: previous.id } : {}),
				state: "planned",
				observations: [],
			});
			if (previous) previous.supersededBy = id;
			// Questions that blocked the original action must also block an explicitly planned replacement.
			if (previous) {
				for (const item of request.questions) {
					if (item.blocks?.includes(previous.id)) item.blocks.push(id);
				}
			}
			return true;
		}
		case "ask": {
			const input = command.question;
			const id = text(input.id, "Question ID");
			if (request.questions.some(item => item.id === id)) throw new Error(`Question ${id} already exists`);
			const blocks = input.blocks === undefined ? undefined : list(input.blocks, "Blocked steps");
			for (const stepId of blocks ?? []) getStep(request, stepId);
			if (input.approval !== undefined && input.approval !== true) throw new Error("Invalid approval question");
			request.questions.push({
				id,
				prompt: text(input.prompt, "Question"),
				owner: text(input.owner, "Answer recipient"),
				blocks,
				approval: input.approval,
			});
			return true;
		}
		case "receive-answer": {
			const item = question(request, command.questionId);
			if (!item.answer) throw new Error(`Question ${item.id} has no answer`);
			if (command.answer !== item.answer) throw new Error(`Answer changed for question ${item.id}; read it again`);
			if (item.received) return false;
			item.received = true;
			return true;
		}
		case "track":
			request.owner = text(command.owner, "Request owner");
			request.trigger = trigger(command.trigger);
			return true;
		case "complete":
			missingProof(request);
			if (request.questions.some(item => !item.received)) throw new Error("Unresolved questions remain");
			if (request.steps.some(step => !step.supersededBy && (step.state !== "succeeded" || stale(request, step)))) {
				throw new Error("Unresolved steps remain");
			}
			request.status = "completed";
			request.reason = text(command.reason, "Closeout reason");
			return true;
		default:
			throw new Error("Unknown coordinator command");
	}
}

export function applyOperator(state: QueueState, command: OperatorCommand): boolean {
	if (command.type === "focus") {
		const ids = command.requestIds === undefined ? undefined : list(command.requestIds, "Focused requests");
		for (const id of ids ?? []) open(getRequest(state, id));
		state.focus = ids;
		return true;
	}
	const request = getRequest(state, command.requestId);
	open(request);
	switch (command.type) {
		case "grant":
		case "revoke": {
			const step = getStep(request, command.stepId);
			if (
				step.supersededBy ||
				(!["planned", "reserved"].includes(step.state) &&
					!(step.state === "launching" && step.launch && !step.launch.confirmed))
			) {
				throw new Error(`Step ${step.id} already started or ended`);
			}
			if (command.type === "grant") {
				mergeBaseFor(step);
				if (stale(request, step)) throw new Error(`Step ${step.id} is for a stale target revision`);
			}
			const grant = request.grants.find(item => item.stepId === step.id && !item.revokedAt);
			if (command.type === "grant") {
				if (grant) return false;
				const snapshot = command.crewSpecSnapshot;
				if (step.kind === "build" || step.kind === "fix") {
					if (step.crewSpec && snapshot === undefined)
						throw new Error("Crew grant requires a private spec snapshot");
				} else if (snapshot !== undefined) {
					throw new Error("Only Crew grants can bind a build spec snapshot");
				}
				request.grants.push({
					stepId: step.id,
					authorizedAt: new Date().toISOString(),
					...(snapshot === undefined ? {} : { crewSpecSnapshot: text(snapshot, "Crew spec snapshot") }),
				});
			} else {
				if (!grant) return false;
				grant.revokedAt = new Date().toISOString();
				// Approval in flight was for the revoked grant, not any later reauthorization.
				if (step.launch) {
					step.state = "planned";
					step.launch = undefined;
				}
			}
			return true;
		}
		case "hold":
			request.hold = command.reason === undefined ? undefined : text(command.reason, "Hold reason");
			return true;
		case "prioritize": {
			const before = command.before === undefined ? undefined : getRequest(state, command.before);
			if (before === request) return false;
			state.requests.splice(state.requests.indexOf(request), 1);
			state.requests.splice(before ? state.requests.indexOf(before) : 0, 0, request);
			return true;
		}
		case "answer": {
			const item = question(request, command.questionId);
			const answer = text(command.answer, "Operator answer");
			if (item.answer === answer) return false;
			item.answer = answer;
			item.received = undefined;
			return true;
		}
		case "board": {
			const input = command.workBoard;
			if (input?.feed !== undefined && !["linear", "github", "activity"].includes(input.feed)) {
				throw new Error("Invalid work board feed");
			}
			request.workBoard =
				input === undefined
					? undefined
					: {
							ticket: input.ticket === undefined ? undefined : text(input.ticket, "Work board ticket"),
							feed: input.feed,
						};
			return true;
		}
		case "cancel":
			request.status = "canceled";
			request.reason = text(command.reason, "Cancellation reason");
			for (const step of request.steps) {
				if (step.state !== "reserved" && !(step.state === "launching" && !step.launch?.confirmed)) continue;
				step.state = "planned";
				step.launch = undefined;
			}
			return true;
		default:
			throw new Error("Unknown operator command");
	}
}

export function updateTarget(request: StoredRequest, value: ProjectTarget): boolean {
	open(request);
	const next = target(value);
	if (!next.revision) throw new Error("A refreshed target must have a revision");
	if (
		!request.criteria.some(item => item.proof.target.resource === next.resource) &&
		!request.steps.some(step => step.target.resource === next.resource)
	) {
		throw new Error("Cannot refresh a target outside the recorded request");
	}
	const index = request.targets.findIndex(item => item.resource === next.resource);
	if (index >= 0 && matches(request.targets[index], next)) return false;
	if (index < 0) request.targets.push(next);
	else request.targets[index] = next;
	const timestamp = new Date().toISOString();
	for (const step of request.steps) {
		if (step.target.resource !== next.resource || !stale(request, step)) continue;
		for (const grant of request.grants) {
			if (grant.stepId === step.id && !grant.revokedAt) grant.revokedAt = timestamp;
		}
		if (step.state === "reserved" || (step.state === "launching" && !step.launch?.confirmed)) {
			step.state = "planned";
			step.launch = undefined;
		}
	}
	for (const criterion of request.criteria) {
		if (criterion.evidence?.target.resource === next.resource && !matches(criterion.evidence.target, next)) {
			criterion.evidence = undefined;
		}
	}
	if (request.lastVerified?.target.resource === next.resource && !matches(request.lastVerified.target, next)) {
		request.lastVerified = latestEvidence(request);
	}
	return true;
}

function sameEvidence(a: ProjectEvidence | undefined, b: ProjectEvidence): boolean {
	return (
		a !== undefined &&
		a.source === b.source &&
		a.reference === b.reference &&
		a.verifiedAt === b.verifiedAt &&
		matches(a.target, b.target)
	);
}

function latestEvidence(request: StoredRequest): ProjectEvidence | undefined {
	let latest: ProjectEvidence | undefined;
	for (const { lastVerified: evidence, supersededBy } of request.steps) {
		if (
			!supersededBy &&
			evidence &&
			matches(evidence.target, currentProjectTarget(request, evidence.target)) &&
			(!latest || evidence.verifiedAt >= latest.verifiedAt)
		) {
			latest = evidence;
		}
	}
	return latest;
}

export function recordObservation(
	state: QueueState,
	observation: ProjectObservation,
): "ignored" | "acknowledged" | "verified" {
	const request = getRequest(state, observation.requestId);
	const step = getStep(request, observation.stepId);
	const id = text(observation.id, "Observation ID");
	const observedTarget = target(observation.target);
	const source = text(observation.source, "Verification source");
	if (source === "launch") throw new Error("A launch receipt is not verified evidence");
	const reference = text(observation.reference, "Evidence reference");
	const summary = text(observation.summary, "Verified result");
	if (!matches(step.target, observedTarget)) throw new Error("Observation is for a different step target or revision");
	if (!["running", "unknown", "succeeded", "failed"].includes(observation.outcome))
		throw new Error("Unknown observation outcome");
	if (step.reference && step.reference !== reference)
		throw new Error("Observation does not match the original launch reference");
	const proof = nativeProof(observation.proof?.kind, observation.proof?.base);
	if (proof && !proofSteps[proof.kind].includes(step.kind))
		throw new Error("Native proof is for a different kind of step");
	if (observation.reportReady && (step.kind !== "helper" || observation.outcome !== "running")) {
		throw new Error("Only a finished helper awaiting receipt can report a ready result");
	}
	if (observation.refresh && (source !== "github" || (!readonlyPrTracker(step) && step.kind !== "merge"))) {
		throw new Error("Only GitHub check, review or merge observations can refresh verified evidence");
	}
	const event =
		observation.eventId === undefined ? undefined : state.events.find(item => item.event.id === observation.eventId);
	if (
		observation.eventId !== undefined &&
		(!event ||
			event.event.requestId !== request.id ||
			event.event.stepId !== step.id ||
			event.event.reference !== reference)
	) {
		throw new Error("Observation does not match the event's request, step and reference");
	}
	// A late read cannot regress a settled step or a report known to have arrived.
	const terminal = terminalStates.includes(step.state) && step.reference === reference;
	const helperReceipt = observation.outcome === "succeeded" && proof?.kind === "helper-receipt";
	if (
		step.supersededBy ||
		step.observations.includes(id) ||
		(step.reportReady && !observation.reportReady && !helperReceipt) ||
		(terminal && !observation.refresh && (step.state !== observation.outcome || event?.acknowledged))
	) {
		if (!event || event.acknowledged) return "ignored";
		event.acknowledged = true;
		return "acknowledged";
	}
	if (event?.acknowledged) throw new Error("Event was already reconciled");
	if (step.kind === "merge" && observation.outcome === "succeeded") {
		const base = mergeBaseFor(step);
		if (proof?.kind !== "merge-to-base" || proof.base !== base) {
			throw new Error("Merge does not satisfy proof for its approved base");
		}
	}
	if (step.state === "launching" && !step.launch?.confirmed)
		throw new Error("The native launch has not been confirmed");
	if (step.state === "planned" && localKinds.includes(step.kind)) {
		readyIgnoringPriority(state, request, step, false);
	} else if (
		step.state === "planned" &&
		manualKinds.includes(step.kind) &&
		source === "manual" &&
		observation.outcome === "succeeded" &&
		!event &&
		observation.criteria?.length
	) {
		// The operator already performed the action; no native launch is inferred.
		readyIgnoringPriority(state, request, step, true, false);
	} else if (
		!["launching", "running", "unknown"].includes(step.state) &&
		step.state !== observation.outcome &&
		!(observation.refresh && terminal)
	) {
		throw new Error(`Cannot observe a ${step.state} step as ${observation.outcome}`);
	}
	const evidence: ProjectEvidence = {
		source,
		target: observedTarget,
		reference,
		summary,
		verifiedAt: new Date().toISOString(),
		proof,
	};
	const current = !stale(request, step);
	const canCredit = observation.outcome === "succeeded" && request.status === "open" && current;
	const prior = observation.refresh ? step.lastVerified : undefined;
	if (prior) {
		for (const criterion of request.criteria) {
			if (sameEvidence(criterion.evidence, prior)) criterion.evidence = undefined;
		}
	}
	const matchesProof = (criterion: ProjectCriterion) =>
		criterion.proof.source === source &&
		matches(currentProjectTarget(request, criterion.proof.target), observedTarget) &&
		criterion.proof.kind === proof?.kind &&
		(proof?.kind !== "merge-to-base" || (criterion.proof.base && criterion.proof.base === proof.base));
	if (observation.criteria === undefined) {
		if (proof && canCredit) {
			for (const criterion of request.criteria) {
				if (!criterion.evidence && matchesProof(criterion)) criterion.evidence = evidence;
			}
		}
	} else {
		const criteria = list(observation.criteria, "Verified criteria");
		if (criteria.length && !canCredit)
			throw new Error("Only a verified success on an open request can satisfy acceptance criteria");
		for (const criterionId of criteria) {
			const criterion = request.criteria.find(item => item.id === criterionId);
			if (!criterion || !matchesProof(criterion))
				throw new Error(`Observation does not satisfy proof for criterion ${criterionId}`);
			criterion.evidence = evidence;
		}
	}
	step.state = observation.outcome;
	if (observation.outcome !== "unknown" || event?.event.source === "launch") step.reference = reference;
	step.reportReady = observation.reportReady;
	if (observation.outcome !== "unknown") step.lastVerified = evidence;
	else if (observation.refresh) step.lastVerified = undefined;
	if (observation.outcome === "succeeded" && observation.observedBase !== undefined) {
		step.observedBase = observation.observedBase;
	}
	if (
		observedTarget.revision === currentProjectTarget(request, observedTarget).revision &&
		observation.outcome !== "unknown"
	) {
		request.lastVerified = evidence;
	} else if (prior && sameEvidence(request.lastVerified, prior)) {
		request.lastVerified = latestEvidence(request);
	}
	if (observation.owner !== undefined) step.owner = text(observation.owner, "Step owner");
	if (observation.trigger !== undefined) step.trigger = trigger(observation.trigger);
	else if (observation.outcome === "failed") step.trigger = { event: step.failure };
	if (request.status === "open" && current) {
		request.owner = step.owner;
		request.trigger = step.trigger;
	}
	step.observations.push(id);
	if (event) event.acknowledged = true;
	if (terminalStates.includes(step.state)) step.launch = undefined;
	return "verified";
}

export function sanitizeEvent(input: ProjectEvent): ProjectEvent {
	return {
		id: text(input.id, "Event ID"),
		requestId: text(input.requestId, "Event request ID"),
		stepId: text(input.stepId, "Event step ID"),
		source: text(input.source, "Event source"),
		reference: text(input.reference, "Event reference"),
		summary: text(input.summary, "Event summary"),
	};
}

export function publicRequest({ steps, targets, ...request }: StoredRequest): ProjectRequest {
	return {
		...request,
		...(targets.length ? { currentTargets: targets } : {}),
		steps: steps.map(({ launch: _launch, observations: _observations, ...step }) => step),
	};
}

/** Why new starts are stopped for this request, if they are. */
export function heldReason(snapshot: Pick<ProjectSnapshot, "focus">, request: ProjectRequest): string | undefined {
	return (
		request.hold ?? (snapshot.focus && !snapshot.focus.includes(request.id) ? "outside current focus" : undefined)
	);
}

/** A step's state, or whether a planned one may start. */
export function stepAuthority(request: ProjectRequest, step: ProjectStep): string {
	if (step.reportReady) return "report ready; awaiting receipt";
	if (step.state !== "planned") return step.state;
	return request.grants.some(grant => grant.stepId === step.id && !grant.revokedAt) ? "authorized" : "not authorized";
}
