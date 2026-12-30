import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
import { trustedDirectory } from "../essence/trusted-path";
import { type CrewPipelineReceipt, isCrewModelId } from "./domain";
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

interface NativeHandoffResult {
	status: number;
	stdout: string;
}

export type NativeHandoffRunner = (tool: "crew" | "gh", argv: readonly string[]) => Promise<NativeHandoffResult>;

const PR = /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9]\d{0,9}$/;
const SHA = /^[a-f0-9]{40}$/;
const CREW_PENDING = /^(pm-[a-f0-9]{24})~(pipeline(?:-v2)?)~([^~\s]+)$/;
// Unpinned receipts from previous releases only ever authorized the Codex lane.
const LEGACY_DEFAULT_MODEL = /^openai-codex\/[A-Za-z0-9_./-]+$/;
const PIPELINE_SUFFIX = /^-\d{8}-\d{6}-[a-z0-9_]{8}$/;
const BUILDER_SUFFIX = /^-\d{8}-\d{6}-crew-b\d+-\d+$/;
const RUN_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
const LOG_TAIL_BYTES = 16 * 1024;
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

function lastLine(stdout: string): string {
	const end = stdout.trimEnd();
	return end.slice(end.lastIndexOf("\n") + 1);
}

function sha(value: unknown): value is string {
	return typeof value === "string" && SHA.test(value);
}

function sameFile(before: Stats, after: Stats): boolean {
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.size === after.size &&
		before.ctimeMs === after.ctimeMs
	);
}

/** This is a local native producer trust boundary, not a reader for model-supplied artifacts. */
function owned(stat: Stats, uid: number): boolean {
	return stat.uid === uid && (stat.mode & 0o022) === 0;
}

async function readCrewFile(file: string, uid: number, limit: number, mode?: number, tail = false) {
	const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			!owned(stat, uid) ||
			(mode !== undefined && (stat.mode & 0o7777) !== mode)
		)
			return;
		if (!stat.size || (!tail && stat.size > limit)) return;
		const start = tail ? Math.max(0, stat.size - limit) : 0;
		const bytes = Buffer.allocUnsafe(stat.size - start);
		for (let offset = 0; offset < bytes.length;) {
			const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
			if (!bytesRead) return;
			offset += bytesRead;
		}
		if (!sameFile(stat, await fs.lstat(file))) return;
		if (start !== 0) {
			const firstNewline = bytes.indexOf(10);
			if (firstNewline === -1) return;
			return { bytes: bytes.subarray(firstNewline + 1), stat };
		}
		return { bytes, stat };
	} finally {
		await handle.close();
	}
}

function pipelineStatus(status: unknown): status is CrewPipelineReceipt["status"] {
	return status === "reviewed" || status === "fixed" || status === "skipped";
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
		private readonly buildsRoot?: string,
	) {}

	/** Durable exact selector, not proof of acceptance. */
	launchReference(request: MainSessionRequest): ObservationRef | undefined {
		if (request.kind === "check" || request.kind === "review" || request.kind === "merge") {
			const { resource, revision } = request.target;
			if (PR.test(resource) && revision && SHA.test(revision)) return { source: "github", id: resource };
			return;
		}
		if (request.kind !== "build" && request.kind !== "fix") return;
		const intent = request.modelIntent;
		if (
			intent?.role !== "crew-builder" ||
			!isCrewModelId(intent.model) ||
			intent.effort !== "inherit" ||
			intent.args?.length !== 2 ||
			intent.args[0] !== "--model-id" ||
			intent.args[1] !== intent.model
		)
			return;
		return { source: "crew", id: `${crewLabel(request)}~pipeline-v2~${intent.model}` };
	}

	/** Older Crew builds accepted --model-id for the builder only, leaving other recipients implicit. */
	async requireCrewPipelinePin(): Promise<void> {
		const help = await this.run("crew", ["build", "--help"]);
		if (
			help.status !== 0 ||
			!/^\s*--model-id\s+\S+\s+pin\s+builder,\s+reviewers\s+and\s+judge\b/m.test(help.stdout)
		) {
			throw new Error(
				"Installed Crew does not advertise a full-pipeline --model-id pin. Upgrade Crew before sending the spec.",
			);
		}
	}

	async crewCapacity(): Promise<CrewCapacity> {
		const boss = await this.run("crew", ["boss", "status"]);
		if (boss.status !== 0) throw new Error("Crew Boss status is unavailable");
		const locks = await this.run("crew", ["status"]);
		if (locks.status !== 0) throw new Error("Crew slot status is unavailable");
		const count = /^builders: (\d+); reviewers: \d+(?: \([a-zA-Z0-9_-]+ lane\))?$/m.exec(locks.stdout);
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
		const provisional = this.launchReference(request);
		if (!intent || !provisional) {
			return { status: "rejected", detail: "Crew requires an exact --model-id provider/id with no effort pin" };
		}
		const label = crewLabel(request);
		const unknown: DispatchResult = {
			status: "unknown",
			detail: `Crew pipeline receipt not confirmed for ${label}; inspect the original run, do not retry`,
			ref: provisional,
			// A returned command that disagrees with its durable receipt is not a lost host.
			// Don't let a later disk-only read erase the failed acceptance audit.
			quarantine: true,
		};
		let result: NativeHandoffResult;
		try {
			result = await this.run("crew", [
				"build",
				"--src",
				target.resource,
				"--ref",
				target.revision,
				"--spec",
				request.crewSpec,
				"--name",
				label,
				"--model-id",
				intent.model,
			]);
		} catch {
			// A returned tool failure is not an abruptly lost host.
			return unknown;
		}
		if (result.status !== 0) {
			return {
				...unknown,
				detail: `Crew did not confirm the build for ${intent.model} (exit ${result.status}); inspect the original run and broker policy before continuing`,
			};
		}
		const receipt = parseJson(lastLine(result.stdout));
		if (
			!isRecord(receipt) ||
			!pipelineStatus(receipt.status) ||
			receipt.exit !== result.status ||
			typeof receipt.receipt !== "string"
		)
			return unknown;
		const root = this.buildsRoot ?? path.join(os.userInfo().homedir, "builds");
		const folder = path.basename(path.dirname(receipt.receipt));
		if (
			!folder.startsWith(label) ||
			!PIPELINE_SUFFIX.test(folder.slice(label.length)) ||
			receipt.receipt !== path.join(root, folder, "pipeline.md")
		)
			return unknown;
		const audit = { folder, status: receipt.status };
		const evidence = await this.#pipeline(label, intent.model, target.resource, target.revision, audit);
		if (!evidence) return { ...unknown, quarantine: undefined, crewReceipt: audit };
		return {
			status: "accepted",
			ref: provisional,
			model: evidence.model,
			crewReceipt: { ...audit, proof: evidence.id },
		};
	}

	async #pipeline(
		label: string,
		requestedModel: string,
		source: string,
		revision: string,
		receipt?: CrewPipelineReceipt,
		legacy = false,
	) {
		try {
			const uid = process.getuid?.();
			const root = this.buildsRoot ?? path.join(os.userInfo().homedir, "builds");
			if (uid === undefined || !localPath(root) || !trustedDirectory(root)) return;
			const rootStat = await fs.lstat(root);
			if (!rootStat.isDirectory() || !owned(rootStat, uid)) return;
			let name: string | undefined;
			for (const entry of await fs.readdir(root)) {
				if (
					entry.length !== label.length + 25 ||
					!entry.startsWith(label) ||
					!PIPELINE_SUFFIX.test(entry.slice(label.length))
				)
					continue;
				if (name !== undefined) return;
				name = entry;
			}
			if (!name || (receipt && receipt.folder !== name)) return;
			const directory = path.join(root, name);
			const dir = await fs.lstat(directory);
			if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) return;
			const stateFile = path.join(directory, "pipeline.json");
			const state = await readCrewFile(stateFile, uid, MAX_STATE_BYTES, 0o600);
			if (!state) return;
			const row = parseJson(state.bytes.toString("utf8"));
			// Only the native account's atomic state and fixed sibling files can establish completion.
			if (
				!isRecord(row) ||
				row.schema !== 1 ||
				row.receipt !== directory ||
				typeof row.lane !== "string" ||
				!row.lane ||
				typeof row.run !== "string" ||
				!RUN_UUID.test(row.run) ||
				row.branch !== `crew/${row.run}` ||
				row.source !== source ||
				row.project !== `local:${source}` ||
				row.ref !== revision ||
				row.base !== revision ||
				!pipelineStatus(row.status) ||
				(receipt && receipt.status !== row.status) ||
				!sha(row.build) ||
				!sha(row.final) ||
				(row.fix !== undefined && !sha(row.fix)) ||
				typeof row.patch !== "string" ||
				!SHA256.test(row.patch) ||
				!Array.isArray(row.blocking) ||
				!Array.isArray(row.undecided) ||
				row.undecided.length !== 0 ||
				!Array.isArray(row.issues) ||
				typeof row.build_output !== "string"
			)
				return;
			if (!legacy) {
				const { models } = row;
				if (
					!isRecord(models) ||
					!["build", "codex", "codex-security", "judge"].every(role => models[role] === requestedModel)
				)
					return;
			}
			if (row.status === "skipped") {
				if (row.review !== "skipped" || !isRecord(row.rounds) || Object.keys(row.rounds).length) return;
			} else if (
				row.review !== "reviewed" ||
				!isRecord(row.rounds) ||
				![row.rounds.C, row.rounds.S].every(
					value => typeof value === "number" && Number.isSafeInteger(value) && value > 0,
				)
			) {
				return;
			}
			if (row.status === "fixed") {
				if (!row.blocking.length || row.fix !== row.final || row.final === row.build) return;
			} else if (row.blocking.length || row.fix !== undefined || row.final !== row.build) return;
			const output = row.build_output;
			const builder = path.basename(output);
			if (
				!localPath(output) ||
				output !== path.join(root, builder) ||
				!builder.startsWith(name) ||
				!BUILDER_SUFFIX.test(builder.slice(name.length)) ||
				(await fs.realpath(source)) !== source ||
				!(await fs.lstat(source)).isDirectory()
			)
				return;
			const builderDir = await fs.lstat(output);
			const markdown = await fs.lstat(path.join(directory, "pipeline.md"));
			if (!builderDir.isDirectory() || !owned(builderDir, uid) || !markdown.isFile() || !owned(markdown, uid))
				return;
			const log = await readCrewFile(path.join(directory, "build.log"), uid, LOG_TAIL_BYTES, undefined, true);
			if (!log) return;
			const line = lastLine(log.bytes.toString("utf8"));
			const build = /^exit=0 model=(\S+) commit=(\S+) patch=(.*) files=\d+ applies=yes summary=(.*) dir=(.*)$/.exec(
				line,
			);
			if (
				!build ||
				(requestedModel === "default" ? !LEGACY_DEFAULT_MODEL.test(build[1]) : build[1] !== requestedModel) ||
				build[2] !== revision ||
				build[3] !== path.join(output, "patch.diff") ||
				build[4] !== path.join(output, "summary.md") ||
				build[5] !== output
			)
				return;
			const patchFile = path.join(directory, "patch.diff");
			const patch = await readCrewFile(patchFile, uid, MAX_PATCH_BYTES);
			if (!patch || createHash("sha256").update(patch.bytes).digest("hex") !== row.patch) return;
			if (
				!sameFile(state.stat, await fs.lstat(stateFile)) ||
				!sameFile(patch.stat, await fs.lstat(patchFile)) ||
				!sameFile(dir, await fs.lstat(directory))
			)
				return;
			const liveRoot = await fs.lstat(root);
			if (liveRoot.dev !== rootStat.dev || liveRoot.ino !== rootStat.ino || !owned(liveRoot, uid)) return;
			const id = createHash("sha256")
				.update(
					JSON.stringify([name, row.run, source, revision, row.status, row.build, row.final, row.patch, line]),
				)
				.digest("hex");
			if (receipt?.proof && receipt.proof !== id) return;
			return { id, status: row.status, model: build[1] };
		} catch {
			// Missing, changing or inaccessible local evidence cannot say the job failed.
			return undefined;
		}
	}

	async observe(ref: ObservationRef, context?: ObserveContext): Promise<Observation | undefined> {
		if (ref.source === "crew") {
			const pending = CREW_PENDING.exec(ref.id);
			// Raw builder references (including those from older launches) cannot prove a pipeline.
			if (!pending || !context || context.request.status !== "open") return;
			const [, label, version, model] = pending;
			const legacy = version === "pipeline";
			if (legacy ? model !== "default" && !LEGACY_DEFAULT_MODEL.test(model) : !isCrewModelId(model)) return;
			const { step, request } = context;
			const { resource, revision } = step.target;
			const current = request.currentTargets?.find(target => target.resource === resource);
			if (
				(step.state !== "running" && step.state !== "unknown") ||
				(step.kind !== "build" && step.kind !== "fix") ||
				step.supersededBy ||
				step.reference !== `crew:${ref.id}` ||
				!localPath(resource) ||
				!sha(revision) ||
				(current && current.revision !== revision)
			)
				return;
			const evidence = await this.#pipeline(label, model, resource, revision, step.crewReceipt, legacy);
			if (!evidence) return;
			return {
				id: evidence.id,
				ref,
				observedAt: this.now(),
				state: "succeeded",
				proof: { kind: "crew-build" },
				detail: `Crew pipeline ${evidence.status}`,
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
