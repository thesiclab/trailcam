import { Database } from "bun:sqlite";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type SessionEntry, type SessionHeader, sessionEntryLeafId } from "../../session/session-entries";
import { loadEntriesFromFile } from "../../session/session-loader";
import type { EssenceClient } from "./client";
import { learningRanges, learningSession } from "./learning-journal";
import type { LearningQueue, RangeRef } from "./learning-queue";

/** A range an earlier grant may already have sent to the provider. */
export interface SentRange {
	profileId: string;
	sessionId: string;
	branchId: string;
	start: number;
	end: number;
	firstId: string;
	lastId: string;
}

/** Every possibly sent range in a learning queue, whatever its grant. Read before re-consent replaces the queue. */
export function sentRanges(queueFile: string): SentRange[] {
	const db = new Database(queueFile, { readonly: true });
	try {
		return db
			.query<SentRange, []>(
				"SELECT profileId,sessionId,branchId,start,end,firstId,lastId FROM work WHERE sent=1 ORDER BY id",
			)
			.all();
	} finally {
		db.close();
	}
}

export interface CatchUpGrant {
	storeId: string;
	revision: string;
	policy: "review" | "automatic";
}

export interface CatchUpPlan {
	/** The companion's record of each possibly sent range. These ordinals are never queued again. */
	sent: { range: SentRange; status: string }[];
	/** Missed ranges; only `unseen` ones are queued. */
	ranges: { ref: RangeRef; idAt: (n: number) => string; status: string }[];
}

async function status(client: EssenceClient, store: string, source: SentRange): Promise<string> {
	const { profileId, sessionId, branchId, start, end, firstId, lastId } = source;
	const state = await client.request("proposal.status", {
		path: store,
		source: { profileId, sessionId, branchId, start, end, firstId, lastId },
	});
	return isRecord(state) && typeof state.status === "string" ? state.status : "unknown";
}

/** Plan the learning ranges written after `since` in each session journal. Reads only; queues nothing. */
export async function planCatchUp(options: {
	client: EssenceClient;
	store: string;
	grant: CatchUpGrant;
	profileId: string;
	key: string;
	sessions: string[];
	since: number;
	sent: SentRange[];
}): Promise<CatchUpPlan> {
	const { client, store, grant, profileId, sent } = options;
	if (grant.policy !== "review")
		throw new Error("Set learning to Review first, so every caught-up change waits for you.");
	const plan: CatchUpPlan = { sent: [], ranges: [] };
	for (const range of sent) plan.sent.push({ range, status: await status(client, store, range) });
	for (const locator of options.sessions) {
		const all = await loadEntriesFromFile(locator, undefined, { throwIfMissing: true });
		const header = all.find(e => e.type === "session") as SessionHeader | undefined;
		if (!learningSession(header)) continue;
		const entries = all.filter(e => e.type !== "session") as SessionEntry[];
		const byId = new Map(entries.map(e => [e.id, e]));
		const branch: SessionEntry[] = [];
		for (let id = entries.length ? sessionEntryLeafId(entries[entries.length - 1]) : null; id !== null;) {
			const entry = byId.get(id);
			if (!entry) break;
			branch.push(entry);
			id = entry.parentId;
		}
		branch.reverse();
		const sessionId = header!.id;
		const done = sent.filter(r => r.sessionId === sessionId && r.profileId === profileId);
		const refs = learningRanges(
			{ locator, sessionId, entries, branch },
			(n, entry) => Date.parse(entry.timestamp) > options.since && !done.some(r => n >= r.start && n <= r.end),
			{ storeId: grant.storeId, profileId, revision: grant.revision, key: options.key },
		);
		for (const ref of refs)
			plan.ranges.push({ ref, idAt: n => branch[n].id, status: await status(client, store, ref) });
	}
	return plan;
}

/** Queue the planned ranges the companion has never seen. Returns how many ranges were queued. */
export function applyCatchUp(queue: LearningQueue, plan: CatchUpPlan): number {
	const before = queue.list(plan.ranges[0]?.ref.revision ?? "").length;
	for (const r of plan.ranges) if (r.status === "unseen") queue.enqueue(r.ref, r.idAt);
	return queue.list(plan.ranges[0]?.ref.revision ?? "").length - before;
}
