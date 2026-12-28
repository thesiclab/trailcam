import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@thesiclab/trailcam-utils";
import {
	type FileLockHandle,
	isFileLockHeld,
	tryAcquireFileLock,
	withFileLock,
} from "@thesiclab/trailcam-utils/file-lock";
import { writeFileAtomicallySync } from "../../utils/atomic-file";
import { trustedDirectory } from "../essence/trusted-path";
import {
	activeHelpers,
	applyCommand,
	applyOperator,
	assertDispatchable,
	getRequest,
	getStep,
	type OperatorCommand,
	type ProjectCommand,
	type ProjectEvent,
	type ProjectObservation,
	type ProjectRequest,
	type ProjectReservation,
	type ProjectSnapshot,
	type ProjectStep,
	type ProjectStepAddress,
	type ProjectTarget,
	publicRequest,
	type QueueState,
	recordObservation,
	sanitizeEvent,
	type StoredStep,
	updateTarget,
} from "./domain";

export type {
	OperatorCommand,
	ProjectCommand,
	ProjectCriterion,
	ProjectEvent,
	ProjectEvidence,
	ProjectGrant,
	ProjectNativeProof,
	ProjectObservation,
	ProjectProofKind,
	ProjectQuestion,
	ProjectRequest,
	ProjectRequestInput,
	ProjectReservation,
	ProjectSnapshot,
	ProjectStep,
	ProjectStepAddress,
	ProjectStepInput,
	ProjectStepKind,
	ProjectStepState,
	ProjectTarget,
	ProjectTrigger,
} from "./domain";
export { PROJECT_PROOF_KINDS, PROJECT_STEP_KINDS } from "./domain";

const MAX_HELPERS = 5;
const DEFAULT_CHECK_MS = 15 * 60 * 1_000;
const QUEUE_FILE = "queue.json";
const LAUNCH_SOURCE = "launch";

export class ProjectQueueRevisionError extends Error {
	constructor() {
		super("Project Manager queue changed; refresh and try again");
		this.name = "ProjectQueueRevisionError";
	}
}

function assertRevision(state: QueueState, revision: number | undefined): void {
	if (revision !== undefined && state.revision !== revision) throw new ProjectQueueRevisionError();
}

export type ProjectLaunch =
	| {
			reference: string;
			/** The target reference is known, but native acceptance was not verified. */
			unknown?: true;
			/** Known mismatch, distinct from losing the host before it returns. */
			quarantine?: true;
			crewReceipt?: ProjectStep["crewReceipt"];
	  }
	| { notStarted: true };

/** Only the native interactive main-session integration may hold this capability. */
export interface ProjectSession {
	close(): void;
	apply(command: ProjectCommand, expectedRevision?: number): Promise<void>;
	/** Trusted terminal input only; never expose this operation as a model tool. */
	operator(command: OperatorCommand | readonly OperatorCommand[], expectedRevision?: number): Promise<void>;
	/** Start under the current revision guard, then wait for the result outside the queue lock. */
	withRevision<T>(revision: number, start: () => Promise<T>): Promise<T>;
	ready(): Promise<ProjectStepAddress[]>;
	reserve(address: ProjectStepAddress): Promise<ProjectReservation>;
	release(reservation: ProjectReservation): Promise<boolean>;
	/** Direct starts run immediately under the guard. Deferred preparation must use `confirmDispatch` before any effect. */
	dispatch<T extends ProjectLaunch>(
		reservation: ProjectReservation,
		start: (request: ProjectRequest, step: ProjectStep) => T | Promise<T>,
		options?: { deferred?: true },
	): Promise<T>;
	/** Recheck current authority after native policy interaction and commit one deferred start. */
	confirmDispatch<T>(
		reservation: ProjectReservation,
		start: () => T | Promise<T>,
		options?: { reference?: string; audit?: true },
	): Promise<T>;
	observe(observation: ProjectObservation, expectedRevision?: number): Promise<boolean>;
	updateTarget(update: { requestId: string; target: ProjectTarget }, expectedRevision?: number): Promise<boolean>;
	acknowledgeEvent(eventId: string): Promise<boolean>;
}

export class ProjectStore {
	readonly #profile: string;
	readonly #directory: string;
	readonly #file: string;

	constructor(trustedAbsoluteProfileDirectory: string) {
		if (!path.isAbsolute(trustedAbsoluteProfileDirectory))
			throw new Error("Project Manager requires an absolute profile path");
		this.#profile = path.resolve(trustedAbsoluteProfileDirectory);
		this.#directory = path.join(this.#profile, "project-manager");
		this.#file = path.join(this.#directory, QUEUE_FILE);
	}

	async snapshot(): Promise<ProjectSnapshot> {
		const state = this.#read();
		return {
			revision: state.revision,
			focus: state.focus,
			requests: state.requests.map(publicRequest),
			events: state.events.filter(item => !item.acknowledged).map(item => item.event),
		};
	}

	/** Wakes on new feeder events, not on the PM's own queue writes. Works with independent Trailcam processes. */
	subscribe(listener: () => void): () => void {
		this.#ensureDirectory();
		let seen = this.#read().eventRevision;
		const notify = () => {
			try {
				const revision = this.#read().eventRevision;
				if (revision === seen) return;
				seen = revision;
				listener();
			} catch (error) {
				logger.warn("Project Manager event notification failed", { error });
			}
		};
		const watcher = fs.watch(this.#directory, { persistent: false }, (_event, filename) => {
			if (!filename || filename === QUEUE_FILE) notify();
		});
		watcher.on("error", error => logger.warn("Project Manager event watch failed", { error }));
		notify(); // Close the gap between reading the cursor and installing the watch.
		return () => watcher.close();
	}

	/** Feeder-only: record data, never grant permission or advance a step. */
	async recordEvent(input: ProjectEvent): Promise<boolean> {
		const event = sanitizeEvent(input);
		if (event.source === LAUNCH_SOURCE) throw new Error("Reserved source for native launch results");
		return this.#appendEvent(event);
	}

	openSession(): ProjectSession {
		const sessionId = crypto.randomUUID();
		const leasePath = this.#leasePath(sessionId);
		let lease: FileLockHandle | undefined;
		let closed = false;
		const confirmed = new Map<string, { reference?: string; audit?: true }>();
		let activeAudits = 0;
		const releaseLease = () => {
			if (!lease) return;
			lease.release();
			lease = undefined;
			fs.rmSync(`${leasePath}.lock`, { force: true });
		};
		const assertOpen = () => {
			if (closed) throw new Error("Project Manager interactive session is closed");
		};
		const interactive = <T>(operation: (state: QueueState, save: () => void) => T): Promise<T> =>
			this.#transaction((state, save) => {
				assertOpen();
				if (this.#recoverInterruptedStarts(state)) save();
				return operation(state, save);
			});
		const assertReservation = (
			step: StoredStep,
			reservation: ProjectReservation,
			expected: "reserved" | "launching",
		) => {
			if (
				step.state !== expected ||
				step.launch?.sessionId !== sessionId ||
				step.launch.token !== reservation.token ||
				step.launch.confirmed
			) {
				throw new Error("Project step reservation is no longer active for this session");
			}
		};
		const commitStart = (request: ProjectRequest, step: StoredStep, save: () => void) => {
			step.launch!.confirmed = true;
			step.trigger.checkAt ??= new Date(Date.now() + DEFAULT_CHECK_MS).toISOString();
			request.owner = step.owner;
			request.trigger = step.trigger;
			save();
		};
		const settleLaunch = async (reservation: ProjectReservation, result?: ProjectLaunch) => {
			const receipt = result && !("notStarted" in result) ? result : undefined;
			const pending = await this.#transaction((state, save) => {
				const request = getRequest(state, reservation.requestId);
				const step = getStep(request, reservation.stepId);
				if ((step.state !== "launching" && step.state !== "unknown") || step.launch?.token !== reservation.token)
					return undefined;
				if ((result && "notStarted" in result) || !step.launch.confirmed) {
					step.state = "planned";
					step.reference = undefined;
					step.launch = undefined;
					save();
					return undefined;
				}
				if (closed && !receipt?.quarantine && !receipt?.crewReceipt)
					return { reference: step.reference ?? receipt?.reference ?? reservation.token };
				step.launch = undefined;
				if (receipt) {
					step.reference = receipt.quarantine ? `audit:${receipt.reference}` : receipt.reference;
					step.crewReceipt = receipt.crewReceipt;
				}
				if (receipt && !receipt.unknown) {
					step.state = "running";
				} else {
					step.state = "unknown";
					step.trigger = {
						event: "Check whether the original launch was accepted; do not start it again",
						checkAt: step.trigger.checkAt,
					};
				}
				if (request.status === "open" && step.state === "unknown") request.trigger = step.trigger;
				save();
				return undefined;
			});
			if (pending) {
				await this.#appendEvent({
					id: `launch:${reservation.token}`,
					requestId: reservation.requestId,
					stepId: reservation.stepId,
					source: LAUNCH_SOURCE,
					reference: pending.reference,
					summary:
						receipt && !receipt.unknown
							? "Native launch returned a reference; verify the original job"
							: "Native launch outcome is unknown; check the original job and do not retry",
				});
			}
		};
		return {
			close: () => {
				closed = true;
				// A graceful close must not look like process loss while the original audit can return.
				if (!activeAudits) releaseLease();
			},
			apply: (command, expectedRevision) =>
				interactive((state, save) => {
					assertRevision(state, expectedRevision);
					if (applyCommand(state, command)) save();
				}),
			operator: (command, expectedRevision) =>
				interactive((state, save) => {
					assertRevision(state, expectedRevision);
					let changed = false;
					for (const operation of "type" in command ? [command] : command) {
						if (applyOperator(state, operation)) changed = true;
					}
					if (changed) save();
				}),
			withRevision: async <T>(revision: number, start: () => Promise<T>): Promise<T> => {
				const { attempt } = await interactive(state => {
					assertRevision(state, revision);
					return { attempt: start() };
				});
				return attempt;
			},
			ready: () =>
				interactive(state => {
					const ready: ProjectStepAddress[] = [];
					const helpersFull = activeHelpers(state) >= MAX_HELPERS;
					for (const request of state.requests) {
						for (const step of request.steps) {
							if (step.state !== "planned" || (helpersFull && step.kind === "helper")) continue;
							try {
								assertDispatchable(state, request, step);
								ready.push({ requestId: request.id, stepId: step.id });
							} catch {
								// Blocked candidates remain on the queue with their recorded prerequisites.
							}
						}
					}
					return ready;
				}),
			reserve: ({ requestId, stepId }) =>
				interactive((state, save) => {
					const request = getRequest(state, requestId);
					const step = getStep(request, stepId);
					if (step.state !== "planned") throw new Error(`Step ${stepId} is ${step.state}, not a new action`);
					assertDispatchable(state, request, step);
					if (step.kind === "helper" && activeHelpers(state) >= MAX_HELPERS)
						throw new Error("All five Project Manager helper slots are occupied");
					lease ??= tryAcquireFileLock(leasePath) ?? undefined;
					if (!lease) throw new Error("Cannot acquire Project Manager session lease");
					const token = crypto.randomUUID();
					step.launch = { sessionId, token };
					step.state = "reserved";
					save();
					return { requestId, stepId, token };
				}),
			release: reservation =>
				interactive((state, save) => {
					const step = getStep(getRequest(state, reservation.requestId), reservation.stepId);
					if (
						step.state !== "reserved" ||
						step.launch?.token !== reservation.token ||
						step.launch.sessionId !== sessionId
					)
						return false;
					step.launch = undefined;
					step.state = "planned";
					save();
					return true;
				}),
			dispatch: async <T extends ProjectLaunch>(
				reservation: ProjectReservation,
				start: (request: ProjectRequest, step: ProjectStep) => T | Promise<T>,
				options?: { deferred?: true },
			): Promise<T> => {
				const { attempt } = await interactive((state, save) => {
					const request = getRequest(state, reservation.requestId);
					const step = getStep(request, reservation.stepId);
					assertReservation(step, reservation, "reserved");
					assertDispatchable(state, request, step);
					step.state = "launching";
					if (options?.deferred) save();
					else commitStart(request, step, save);
					const current = publicRequest(request);
					const planned = current.steps[request.steps.indexOf(step)];
					try {
						return { attempt: Promise.resolve(start(current, planned)) };
					} catch (error) {
						return { attempt: Promise.reject(error) };
					}
				});
				let result: T;
				try {
					try {
						result = await attempt;
						if (!result || !("notStarted" in result) || result.notStarted !== true) {
							if (options?.deferred && !confirmed.has(reservation.token)) {
								throw new Error("The native launch was not confirmed");
							}
							if (
								!result ||
								!("reference" in result) ||
								typeof result.reference !== "string" ||
								!result.reference.trim() ||
								result.reference.includes("\0")
							) {
								throw new Error("Project Manager launch did not return an exact reference");
							}
							const expected = confirmed.get(reservation.token)?.reference;
							if (expected && result.reference !== expected) {
								throw new Error(
									"Native launch receipt differs from the reserved reference; check the original launch",
								);
							}
						}
					} catch (error) {
						await settleLaunch(reservation);
						throw error;
					}
					await settleLaunch(reservation, result);
					return result;
				} finally {
					if (confirmed.get(reservation.token)?.audit && --activeAudits === 0 && closed) releaseLease();
					confirmed.delete(reservation.token);
				}
			},
			confirmDispatch: async <T>(
				reservation: ProjectReservation,
				start: () => T | Promise<T>,
				options?: { reference?: string; audit?: true },
			): Promise<T> => {
				const { attempt } = await interactive((state, save) => {
					const request = getRequest(state, reservation.requestId);
					const step = getStep(request, reservation.stepId);
					assertReservation(step, reservation, "launching");
					assertDispatchable(state, request, step);
					const reference = options?.reference;
					if (
						reference !== undefined &&
						(typeof reference !== "string" || !reference.trim() || reference.includes("\0"))
					) {
						throw new Error("Provisional launch reference must be nonempty text");
					}
					step.reference = reference;
					commitStart(request, step, save);
					if (options?.audit) activeAudits++;
					confirmed.set(reservation.token, { reference, audit: options?.audit });
					try {
						return { attempt: Promise.resolve(start()) };
					} catch (error) {
						return { attempt: Promise.reject(error) };
					}
				});
				return attempt;
			},
			observe: (observation, expectedRevision) =>
				interactive((state, save) => {
					assertRevision(state, expectedRevision);
					const result = recordObservation(state, observation);
					if (result !== "ignored") save();
					return result === "verified";
				}),
			updateTarget: async (update, expectedRevision = this.#read().revision) =>
				interactive((state, save) => {
					assertRevision(state, expectedRevision);
					const changed = updateTarget(getRequest(state, update.requestId), update.target);
					if (changed) save();
					return changed;
				}),
			acknowledgeEvent: eventId =>
				interactive((state, save) => {
					const item = state.events.find(entry => entry.event.id === eventId);
					if (!item || item.acknowledged) return false;
					item.acknowledged = true;
					save();
					return true;
				}),
		};
	}

	#leasePath(id: string): string {
		return path.join(this.#directory, `session-${id}`);
	}

	#recoverInterruptedStarts(state: QueueState): boolean {
		let changed = false;
		const live = new Map<string, boolean>();
		for (const request of state.requests) {
			for (const step of request.steps) {
				if (!step.launch || (step.state !== "reserved" && step.state !== "launching")) continue;
				const id = step.launch.sessionId;
				if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid Project Manager session lease");
				let held = live.get(id);
				if (held === undefined) {
					const leasePath = this.#leasePath(id);
					held = isFileLockHeld(leasePath);
					live.set(id, held);
					if (!held) fs.rmSync(`${leasePath}.lock`, { force: true });
				}
				if (held) continue;
				if (step.state === "reserved" || !step.launch.confirmed) {
					step.state = "planned";
					step.launch = undefined;
				} else {
					step.state = "unknown";
					step.trigger = {
						event: "Check the original launch after the session ended; do not start it again",
						checkAt: step.trigger.checkAt,
					};
					if (request.status === "open") request.trigger = step.trigger;
				}
				changed = true;
			}
		}
		return changed;
	}

	#ensureDirectory(): void {
		if (!trustedDirectory(this.#profile)) throw new Error("Project Manager profile directory is not trusted");
		try {
			fs.mkdirSync(this.#directory, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		this.#checkDirectory();
	}

	#checkDirectory(): boolean {
		const stat = fs.lstatSync(this.#directory, { throwIfNoEntry: false });
		if (!stat) return false;
		if (!stat.isDirectory() || (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0))) {
			throw new Error("Project Manager queue directory is not private");
		}
		return true;
	}

	#read(): QueueState {
		if (!trustedDirectory(this.#profile)) throw new Error("Project Manager profile directory is not trusted");
		const stat = this.#checkDirectory() ? fs.lstatSync(this.#file, { throwIfNoEntry: false }) : undefined;
		if (!stat) return { version: 1, revision: 0, eventRevision: 0, requests: [], events: [] };
		if (!stat.isFile() || (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0))) {
			throw new Error("Project Manager queue is not a private regular file");
		}
		const state: QueueState = JSON.parse(fs.readFileSync(this.#file, "utf8"));
		if (
			state?.version !== 1 ||
			!Number.isSafeInteger(state.revision) ||
			!Number.isSafeInteger(state.eventRevision) ||
			!Array.isArray(state.requests) ||
			!Array.isArray(state.events) ||
			(state.focus !== undefined && !Array.isArray(state.focus))
		) {
			throw new Error("Unrecognized Project Manager queue format");
		}
		return state;
	}

	async #transaction<T>(operation: (state: QueueState, save: () => void) => T): Promise<T> {
		this.#ensureDirectory();
		return withFileLock(this.#file, async () => {
			const state = this.#read();
			return operation(state, () => {
				state.revision++;
				writeFileAtomicallySync(this.#file, JSON.stringify(state));
			});
		});
	}

	async #appendEvent(event: ProjectEvent): Promise<boolean> {
		return this.#transaction((state, save) => {
			const old = state.events.find(item => item.event.id === event.id)?.event;
			if (old) {
				if (
					old.requestId !== event.requestId ||
					old.stepId !== event.stepId ||
					old.source !== event.source ||
					old.reference !== event.reference ||
					old.summary !== event.summary
				) {
					throw new Error(`Project Manager event ID already belongs to a different event: ${event.id}`);
				}
				return false;
			}
			const request = getRequest(state, event.requestId);
			getStep(request, event.stepId);
			state.events.push({ event });
			state.eventRevision++;
			save();
			return true;
		});
	}
}
