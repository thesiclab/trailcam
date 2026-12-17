import { createHash } from "node:crypto";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type CrewCapacity,
	type DispatchResult,
	type MainSessionRequest,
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
const MERGE_METHODS = { squash: "--squash", merge: "--merge", rebase: "--rebase" } as const;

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
	constructor(private readonly run: NativeHandoffRunner) {}

	/** Durable exact selector, not proof of acceptance. An effort pin requires the final broker receipt. */
	launchReference(request: MainSessionRequest): ObservationRef | undefined {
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

	/** Re-read GitHub after any interactive approval wait, before confirming the native start. */
	async revalidateMerge(request: MainSessionRequest): Promise<void> {
		const observation = await this.observe({ source: "github", id: request.target.resource });
		if (!mergeReady(observation, request.target, request.mergeBase)) {
			throw new Error("PR head, destination, checks or approval changed before merge");
		}
	}

	/** Protected mutation entry. Call only inside the interactive queue dispatch guard. */
	async dispatch(request: MainSessionRequest): Promise<DispatchResult> {
		const { kind, target } = request;
		if (
			(kind === "check" || kind === "review" || kind === "merge") &&
			PR.test(target.resource) &&
			target.revision &&
			SHA.test(target.revision)
		) {
			const ref: ObservationRef = { source: "github", id: target.resource };
			if (kind !== "merge") return { status: "accepted", ref };
			const strategy = request.mergeMethod ? MERGE_METHODS[request.mergeMethod] : undefined;
			const result = await this.run("gh", [
				"pr",
				"merge",
				target.resource,
				"--match-head-commit",
				target.revision,
				...(strategy ? [strategy] : []),
			]);
			return result.status === 0
				? { status: "accepted", ref }
				: { status: "unknown", detail: "GitHub did not confirm the merge request; inspect the original PR", ref };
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
				detail: "Crew requires an authorized local checkout, exact commit, and spec path",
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
		const read = () => this.run("gh", ["pr", "view", ref.id, "--json", PR_FIELDS]);
		const before = await read();
		if (before.status !== 0) return;
		const first = parseJson(before.stdout);
		if (!isRecord(first) || typeof first.headRefOid !== "string" || !SHA.test(first.headRefOid)) return;
		const check = await this.run("gh", ["pr", "checks", ref.id, "--required", "--json", "bucket"]);
		const result = await read();
		if (result.status !== 0) return;
		const row = parseJson(result.stdout);
		if (!isRecord(row) || typeof row.headRefOid !== "string" || !SHA.test(row.headRefOid)) return;
		const head = row.headRefOid;
		const checks = parseJson(check.stdout);
		const current = first.headRefOid === head;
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
			row.state === "MERGED" &&
			isRecord(row.mergeCommit) &&
			typeof row.mergeCommit.oid === "string" &&
			SHA.test(row.mergeCommit.oid) &&
			typeof row.baseRefName === "string" &&
			row.baseRefName.length > 0;
		const atTargetBase = !context?.step.mergeBase || row.baseRefName === context.step.mergeBase;
		const kind = context?.step.kind;
		const state =
			(kind === "check" && green) || (kind === "review" && approved) || (kind === "merge" && merged && atTargetBase)
				? "succeeded"
				: (kind === "check" && red) || row.state === "CLOSED"
					? "failed"
					: "running";
		const proof: Observation["proof"] =
			state === "succeeded"
				? kind === "check"
					? { kind: "required-ci" }
					: kind === "merge" && typeof row.baseRefName === "string"
						? { kind: "merge-to-base", base: row.baseRefName }
						: undefined
				: undefined;
		return {
			id: `${head}:${state}:${row.reviewDecision}:${row.mergeable}:${row.isDraft}`,
			ref,
			observedAt: Date.now(),
			state,
			proof,
			detail:
				state === "succeeded" && kind === "merge" && isRecord(row.mergeCommit)
					? `GitHub confirms merge ${row.mergeCommit.oid} into ${row.baseRefName}`
					: `GitHub PR: ${row.state}; required checks ${green ? "passed" : red ? "failed" : "not confirmed"}`,
			pr: {
				head,
				base: typeof row.baseRefName === "string" ? row.baseRefName : undefined,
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
