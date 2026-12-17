import { createHash } from "node:crypto";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type CrewCapacity,
	type DispatchResult,
	type MainSessionRequest,
	freshGithubRead,
	mergeReady,
	type Observation,
	type ObservationRef,
	type ObserveContext,
} from "./handoffs";

export type NativeHandoffRunner = (
	tool: "crew" | "gh",
	argv: readonly string[],
) => Promise<{ status: number; stdout: string }>;

const PR = /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9]\d{0,9}$/;
const SHA = /^[a-f0-9]{40}$/;
const CREW_ID = /^[a-zA-Z0-9_.-]{1,160}$/;
const CREW_MODEL = /^openai-codex\/[A-Za-z0-9_./-]+$/;
const CREW_PENDING = /^(pm-[a-f0-9]{24})~(default|openai-codex\/[A-Za-z0-9_./-]+)$/;
const PR_FIELDS = "headRefOid,reviewDecision,reviews,mergeable,isDraft,state,mergeCommit,baseRefName";

function localPath(value: string | undefined): value is string {
	return !!value && path.isAbsolute(value) && path.normalize(value) === value && !/[\x00-\x1f\x7f]/.test(value);
}

function parseJson(stdout: string): unknown {
	try {
		return JSON.parse(stdout);
	} catch {
		return undefined;
	}
}

function crewLabel(request: MainSessionRequest): string {
	return `pm-${createHash("sha256")
		.update(JSON.stringify([request.requestId, request.stepId, request.reservationId]))
		.digest("hex")
		.slice(0, 24)}`;
}

export class NativeHandoffObservations {
	constructor(
		private readonly run: NativeHandoffRunner,
		private readonly now: () => number = Date.now,
	) {}

	/** Durable exact selector, not proof of acceptance. An effort pin requires the final broker receipt. */
	launchReference(request: MainSessionRequest): ObservationRef | undefined {
		if (request.kind === "check" || request.kind === "review" || request.kind === "merge") {
			const { resource, revision } = request.target;
			if (PR.test(resource) && revision && SHA.test(revision)) return { source: "github", id: resource };
			return;
		}
		if (request.kind !== "build" && request.kind !== "fix") return;
		const intent = request.modelIntent;
		if (intent && (intent.effort !== "inherit" || !CREW_MODEL.test(intent.model))) return;
		return { source: "crew", id: `${crewLabel(request)}~${intent?.model ?? "default"}` };
	}

	async crewCapacity(): Promise<CrewCapacity> {
		const boss = await this.run("crew", ["boss", "status"]);
		if (boss.status !== 0) throw new Error("Crew Boss status is unavailable");
		const locks = await this.run("crew", ["status"]);
		if (locks.status !== 0) throw new Error("Crew slot status is unavailable");
		const count = /^builders: (\d+); reviewers: \d+ \([a-zA-Z0-9_-]+ lane\)$/m.exec(locks.stdout);
		const slots = [...locks.stdout.matchAll(/^(crew-b\d+) (free|busy(?: .*)?)$/gm)].map(([, id, state]) => ({
			id,
			free: state === "free",
		}));
		if (!count || slots.length !== Number(count[1])) throw new Error("Crew slot status is incomplete");
		return { boss: parseJson(boss.stdout), slots };
	}

	/** Re-read GitHub after interactive approval and before committing to track an external merge. */
	async revalidateMerge(request: MainSessionRequest): Promise<void> {
		if (request.kind !== "merge" || !request.mergeBase || !this.launchReference(request)) {
			throw new Error("Merge tracking requires an exact GitHub PR, head, and approved destination");
		}
		const observation = await this.observe({ source: "github", id: request.target.resource });
		if (!mergeReady(observation, request.target, request.mergeBase)) {
			throw new Error("PR head, destination, checks or approval changed before merge tracking");
		}
	}

	/** Start the approved Crew action or register an exact GitHub tracker. */
	async dispatch(request: MainSessionRequest): Promise<DispatchResult> {
		const { kind, target } = request;
		const github = kind === "check" || kind === "review" || kind === "merge";
		if (github) {
			const ref = this.launchReference(request);
			if (!ref) return { status: "rejected", detail: "GitHub tracking requires an exact PR and head" };
			if (kind !== "merge") return { status: "accepted", ref };
			if (!request.mergeBase) return { status: "rejected", detail: "Merge requires an approved destination" };
			const method = request.mergeMethod ? ` (${request.mergeMethod})` : "";
			return {
				status: "waiting",
				ref,
				detail: `Waiting for ${request.owner} to merge ${ref.id} at ${target.revision} into ${request.mergeBase}${method}; Project Manager did not start a merge.`,
			};
		}
		if (kind !== "build" && kind !== "fix") {
			return {
				status: "rejected",
				detail: `No native executor for ${kind}; the named main-session owner must handle it`,
			};
		}
		if (
			!localPath(target.resource) ||
			!localPath(request.crewSpec) ||
			!target.revision ||
			!SHA.test(target.revision)
		) {
			return {
				status: "rejected",
				detail: "Crew requires an authorized local checkout, exact commit, and approved spec snapshot",
			};
		}
		const intent = request.modelIntent;
		const flags: string[] = [];
		if (intent) {
			if (
				intent.role !== "crew-builder" ||
				!CREW_MODEL.test(intent.model) ||
				intent.args?.[0] !== "--model-id" ||
				intent.args[1] !== intent.model
			) {
				return { status: "rejected", detail: "The configured Crew model has no verified native selector" };
			}
			flags.push("--model-id", intent.model);
			if (
				intent.effort === "inherit"
					? intent.args.length !== 2
					: intent.args.length !== 4 || intent.args[2] !== "--effort" || intent.args[3] !== intent.effort
			) {
				return { status: "rejected", detail: "The configured Crew effort has no verified native option" };
			}
			if (intent.effort !== "inherit") flags.push("--effort", intent.effort);
		}
		const label = crewLabel(request);
		const provisional = this.launchReference(request);
		const result = await this.run("crew", [
			"build",
			"--model",
			"codex",
			"--src",
			target.resource,
			"--ref",
			target.revision,
			"--spec",
			request.crewSpec,
			"--name",
			label,
			...flags,
		]);
		const receipt =
			/^exit=(\d+) model=([A-Za-z0-9_./-]+)(?: effort=([a-z]+))? commit=([a-f0-9]{40}) patch=.* files=\d+ applies=[^ ]+ summary=.* dir=(.+)$/.exec(
				result.stdout.trimEnd().split("\n").at(-1) ?? "",
			);
		const buildId = receipt && path.basename(receipt[5]);
		if (
			!receipt ||
			!buildId ||
			!CREW_ID.test(buildId) ||
			!buildId.startsWith(`${label}-`) ||
			receipt[4] !== target.revision ||
			Number(receipt[1]) !== result.status ||
			(intent && (receipt[2] !== intent.model || (intent.effort !== "inherit" && receipt[3] !== intent.effort)))
		) {
			return {
				status: "unknown",
				detail: `Crew receipt not confirmed for ${label}; inspect the original run, do not retry`,
				ref: provisional,
			};
		}
		return {
			status: "accepted",
			ref: provisional ?? { source: "crew", id: buildId },
			model: receipt[2],
			effort: receipt[3],
		};
	}

	async observe(ref: ObservationRef, context?: ObserveContext): Promise<Observation | undefined> {
		const pendingCrew = ref.source === "crew" ? CREW_PENDING.exec(ref.id) : null;
		if (ref.source === "crew" && (pendingCrew || CREW_ID.test(ref.id))) {
			const result = await this.run("crew", ["boss", "status"]);
			if (result.status !== 0) return;
			const boss = parseJson(result.stdout);
			if (!isRecord(boss) || boss.version !== 1 || !Array.isArray(boss.builds)) return;
			const rows = boss.builds.filter(
				row => isRecord(row) && (pendingCrew ? row.label === pendingCrew[1] : row.build_id === ref.id),
			);
			if (rows.length !== 1) return;
			const row = rows[0];
			if (pendingCrew) {
				if (
					!context?.step.target.revision ||
					typeof row.build_id !== "string" ||
					!CREW_ID.test(row.build_id) ||
					!row.build_id.startsWith(`${pendingCrew[1]}-`)
				)
					return;
				const status = await this.run("crew", ["status", row.build_id]);
				if (status.status !== 0) return;
				const fields = status.stdout.split("\n", 9);
				const model = fields[4]?.startsWith("model: ") ? fields[4].slice(7) : "";
				if (
					fields[1] !== `label: ${pendingCrew[1]}` ||
					!CREW_MODEL.test(model) ||
					(pendingCrew[2] !== "default" && model !== pendingCrew[2]) ||
					fields[5] !== `src: ${context.step.target.resource}` ||
					fields[7] !== `commit: ${context.step.target.revision}`
				)
					return;
			}
			if (typeof row.tracker_state !== "string" || typeof row.tracker_state_at !== "string") return;
			const confirmed = row.state === "terminal";
			const state =
				confirmed && ["landed", "reviewing", "pr-open", "merged"].includes(row.tracker_state)
					? "succeeded"
					: confirmed && ["failed", "interrupted", "set-aside"].includes(row.tracker_state)
						? "failed"
						: row.state === "active"
							? "running"
							: "unknown";
			return {
				id: `${row.tracker_state_at}:${state}`,
				ref,
				observedAt: Date.now(),
				state,
				proof: state === "succeeded" ? { kind: "crew-build" } : undefined,
				detail:
					state === "unknown"
						? "Crew Boss cannot confirm this build's progress"
						: `Crew tracker: ${row.tracker_state}`,
			};
		}
		if (ref.source !== "github" || !PR.test(ref.id)) return;
		const observedAt = this.now();
		const read = () => this.run("gh", ["pr", "view", ref.id, "--json", PR_FIELDS]);
		const before = await read();
		if (before.status !== 0) return;
		const first = parseJson(before.stdout);
		if (
			!isRecord(first) ||
			typeof first.headRefOid !== "string" ||
			!SHA.test(first.headRefOid) ||
			typeof first.baseRefName !== "string" ||
			!first.baseRefName
		)
			return;
		const check = await this.run("gh", ["pr", "checks", ref.id, "--required", "--json", "bucket"]);
		const result = await read();
		if (result.status !== 0) return;
		const row = parseJson(result.stdout);
		if (
			!isRecord(row) ||
			typeof row.headRefOid !== "string" ||
			!SHA.test(row.headRefOid) ||
			typeof row.baseRefName !== "string" ||
			!row.baseRefName
		)
			return;
		const { headRefOid: head, baseRefName: base } = row;
		const checks = parseJson(check.stdout);
		const current =
			first.headRefOid === head && first.baseRefName === base && freshGithubRead(observedAt, this.now());
		const green =
			current &&
			check.status === 0 &&
			Array.isArray(checks) &&
			checks.every(item => isRecord(item) && (item.bucket === "pass" || item.bucket === "skipping"));
		const red =
			current &&
			Array.isArray(checks) &&
			checks.some(item => isRecord(item) && ["fail", "cancel"].includes(String(item.bucket)));
		const latestReviews = new Map<string, { at: string; approved: boolean }>();
		if (Array.isArray(row.reviews)) {
			for (const item of row.reviews) {
				if (
					!isRecord(item) ||
					!isRecord(item.author) ||
					typeof item.author.login !== "string" ||
					typeof item.submittedAt !== "string" ||
					!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(item.state))
				)
					continue;
				const earlier = latestReviews.get(item.author.login);
				if (earlier && earlier.at > item.submittedAt) continue;
				latestReviews.set(item.author.login, {
					at: item.submittedAt,
					approved: item.state === "APPROVED" && isRecord(item.commit) && item.commit.oid === head,
				});
			}
		}
		const approved =
			current && row.reviewDecision === "APPROVED" && [...latestReviews.values()].some(item => item.approved);
		const merged =
			current &&
			row.state === "MERGED" &&
			isRecord(row.mergeCommit) &&
			typeof row.mergeCommit.oid === "string" &&
			SHA.test(row.mergeCommit.oid);
		const step = context?.step;
		const kind = step?.kind;
		const exact = step?.target.resource === ref.id && step.target.revision === head;
		const atTargetBase = !!step?.mergeBase && base === step.mergeBase;
		const state =
			!current || (step && !exact)
				? "unknown"
				: (kind === "check" && green) ||
					  (kind === "review" && approved) ||
					  (kind === "merge" && merged && atTargetBase)
					? "succeeded"
					: (kind === "check" && red) || row.state === "CLOSED" || (kind === "merge" && merged && !atTargetBase)
						? "failed"
						: "running";
		const proof: Observation["proof"] =
			state === "succeeded"
				? kind === "check"
					? { kind: "required-ci" }
					: kind === "merge"
						? { kind: "merge-to-base", base }
						: undefined
				: undefined;
		let detail = `GitHub PR: ${row.state}; required checks ${green ? "passed" : red ? "failed" : "not confirmed"}`;
		if (!current) detail = "GitHub PR head or destination changed during verification, or the read expired";
		else if (kind === "merge") {
			if (merged && isRecord(row.mergeCommit)) {
				detail = `GitHub reports merge ${row.mergeCommit.oid} into ${base}`;
				if (!atTargetBase) detail += `, not the approved destination ${step?.mergeBase ?? "(missing)"}`;
			} else if (state === "running") {
				detail = `Waiting for ${step?.owner} to merge the approved head into ${step?.mergeBase}; current destination is ${base}`;
			}
		}
		return {
			id: `${head}:${base}:${state}:${row.reviewDecision}:${row.mergeable}:${row.isDraft}`,
			ref,
			observedAt,
			state,
			proof,
			detail,
			pr: {
				head,
				base,
				checks: green ? "passed" : red ? "failed" : "pending",
				review: approved
					? "approved"
					: row.reviewDecision === "CHANGES_REQUESTED"
						? "changes-requested"
						: "pending",
				mergeable: row.state === "OPEN" && row.mergeable === "MERGEABLE",
				draft: row.isDraft !== false,
				approval: { head, valid: approved },
			},
		};
	}
}
