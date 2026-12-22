import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionHeader } from "../../src/session/session-entries";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { applyCatchUp, planCatchUp, type SentRange, sentRanges } from "../../src/trailcam/essence/learning-catchup";
import { readLearningRange } from "../../src/trailcam/essence/learning-journal";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";

const key = "f".repeat(64);
const grant = { storeId: "store", revision: "catch-up", policy: "review" as const };
let root: string;
let locator: string;
let statuses: Map<string, string>;
let asked: string[];
const client = new EssenceClient(async r => {
	const s = r.args.source as SentRange;
	asked.push(`${s.start}-${s.end}`);
	return { v: 1, id: r.id, ok: true, result: { status: statuses.get(`${s.start}-${s.end}`) ?? "unseen" } };
});

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tc-learning-catchup-")));
	locator = path.join(root, "session.jsonl");
	statuses = new Map();
	asked = [];
	const header: SessionHeader = {
		type: "session",
		id: "s1",
		version: 3,
		cwd: root,
		timestamp: new Date(0).toISOString(),
	};
	const lines = [header as unknown];
	let parentId: string | null = null;
	// Ordinals 0-9 before the cutoff, 10-29 after; even ordinals are user text.
	for (let n = 0; n < 30; n++) {
		const id = `e${n}`;
		const timestamp = new Date(n < 10 ? 1_000 : 10_000 + n).toISOString();
		const message =
			n % 2 === 0
				? { role: "user", attribution: "user", timestamp: 0, content: `Synthetic decision ${n}` }
				: { role: "assistant", timestamp: 0, stopReason: "stop", content: [{ type: "text", text: `Noted ${n}` }] };
		lines.push({ type: "message", id, parentId, timestamp, message });
		parentId = id;
	}
	fs.writeFileSync(locator, lines.map(l => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const plan = (sent: SentRange[], policy: "review" | "automatic" = "review") =>
	planCatchUp({
		client,
		store: root,
		grant: { ...grant, policy },
		profileId: "default",
		key,
		sessions: [locator],
		since: 5_000,
		sent,
	});

test("catch-up queues only missed, unseen ranges after the cutoff and never resends a possibly sent one", async () => {
	const sent: SentRange[] = [
		{ profileId: "default", sessionId: "s1", branchId: "main", start: 14, end: 17, firstId: "e14", lastId: "e17" },
	];
	statuses.set("14-17", "unseen");
	statuses.set("24-29", "pending");
	const p = await plan(sent);
	expect(p.sent.map(s => s.status)).toEqual(["unseen"]);
	expect(p.ranges.map(r => [r.ref.start, r.ref.end, r.status])).toEqual([
		[10, 13, "unseen"],
		[18, 29, "unseen"],
	]);
	statuses.set("18-29", "approved");
	const again = await plan(sent);
	const queue = new LearningQueue(root, key);
	queue.bind(grant.revision);
	expect(applyCatchUp(queue, again)).toBe(1);
	const [work] = queue.list(grant.revision);
	expect([work.start, work.end, work.sent]).toEqual([10, 13, 0]);
	// The queued proof is the one live learning checks before it sends.
	const entries = await readLearningRange(work, key, new AbortController().signal);
	expect(entries[10].id).toBe("e10");
});

test("catch-up refuses a grant that would apply changes without review", async () => {
	await expect(plan([], "automatic")).rejects.toThrow("Review first");
	expect(asked).toEqual([]);
});

test("possibly sent ranges are read from an old queue before re-consent clears it", () => {
	const queue = new LearningQueue(root, key);
	queue.bind("old");
	const ref = {
		locator,
		sourceId: "1:1",
		storeId: "store",
		profileId: "default",
		sessionId: "s1",
		branchId: "main",
		revision: "old",
		start: 10,
		end: 10,
		firstId: "e10",
		lastId: "e10",
		proof: "a".repeat(64),
	};
	queue.enqueue(ref, () => "e10");
	queue.enqueue({ ...ref, start: 12, end: 12, firstId: "e12", lastId: "e12" }, () => "e12");
	queue.attempt(queue.next("old")!);
	expect(sentRanges(path.join(root, "essence-learning", "queue.v2.sqlite"))).toEqual([
		{ profileId: "default", sessionId: "s1", branchId: "main", start: 10, end: 10, firstId: "e10", lastId: "e10" },
	]);
});
