import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LearningQueue, type RangeRef } from "../../src/trailcam/essence/learning-queue";

let root: string;
const key = "a".repeat(64);
const ref: RangeRef = {
	revision: "r",
	storeId: "s",
	profileId: "p",
	sessionId: "session",
	branchId: "main",
	get locator() {
		return path.join(root, "session.jsonl");
	},
	sourceId: "1:2",
	proof: "a".repeat(128),
	firstId: "a",
	lastId: "b",
	start: 0,
	end: 1,
};
const idAt = (i: number) => "abcd"[i];
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-learning-"));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

test("overlapping compact/end coalesce; simultaneous drainers cannot send twice", () => {
	const first = new LearningQueue(root, key),
		second = new LearningQueue(root, key);
	first.bind("r");
	first.enqueue(ref, idAt);
	const stale = second.list("r")[0];
	first.enqueue({ ...ref, start: 1, end: 2, firstId: "b", lastId: "c" }, idAt);
	expect(second.attempt(stale)).toBeUndefined();
	const [a] = first.list("r"),
		[b] = second.list("r");
	expect([a.start, a.end, a.firstId, a.lastId]).toEqual([0, 2, "a", "c"]);
	expect(first.attempt(a)).toBeDefined();
	expect(second.attempt(b)).toBeUndefined();
	second.enqueue({ ...ref, start: 1, end: 3, firstId: "b", lastId: "d", proof: "a".repeat(192) }, idAt);
	expect(second.list("r").map(w => [w.firstId, w.lastId])).toEqual([["d", "d"]]);
});

test("recall counts roll into the prior week, survive restart, and stay with the consent that admitted the range", () => {
	const then = Date.now();
	const now = spyOn(Date, "now").mockReturnValue(then);
	try {
		const q = new LearningQueue(root, key);
		q.bind("r");
		q.enqueue(ref, idAt);
		const w = q.next("r")!;
		expect(q.finishCorrections(w, [{ day: Math.floor(then / 86_400_000), matched: false }])).toBeTrue();
		expect(q.finishCorrections(w, [{ day: Math.floor(then / 86_400_000), matched: false }])).toBeFalse();
		now.mockReturnValue(then + 7 * 86_400_000);
		const reopened = new LearningQueue(root, key);
		expect(reopened.recallTrend("r")).toEqual({ recent: 0, prior: 1, matched: 0 });
		reopened.enqueue({ ...ref, start: 2, end: 3, firstId: "c", lastId: "d" }, idAt);
		const day = Math.floor(Date.now() / 86_400_000);
		const observations = [
			{ day, matched: true },
			{ day, matched: false },
		];
		const unsent = reopened.next("r")!;
		q.pause("r", true);
		expect(reopened.attempt(unsent, observations)).toBeUndefined();
		q.pause("r", false);
		reopened.finish(reopened.next("r")!, "ready", "unavailable");
		reopened.retry(reopened.list("r", "failed")[0]);
		const retry = reopened.next("r")!;
		expect(reopened.attempt(retry, observations)).toBeDefined();
		expect(q.attempt(retry, observations)).toBeUndefined();
		expect(q.recallTrend("r")).toEqual({ recent: 2, prior: 1, matched: 1 });
		now.mockReturnValue(then + 14 * 86_400_000);
		expect(q.recallTrend("r")).toEqual({ recent: 0, prior: 2, matched: 0 });
		q.bind("other");
		expect(q.recallTrend("other")).toBeFalsy();
		expect(q.recallTrend("r")).toBeFalsy();
	} finally {
		now.mockRestore();
	}
});

test("an unsafe recall counter cannot redirect writes or hold up Learning", () => {
	const q = new LearningQueue(root, key);
	q.bind("r");
	const other = path.join(root, "unrelated");
	fs.writeFileSync(other, "untouched", { mode: 0o600 });
	fs.symlinkSync(other, path.join(root, "essence-learning", "recall-counts.v1.json"));
	q.enqueue(ref, idAt);
	expect(q.attempt(q.next("r")!, [{ day: Math.floor(Date.now() / 86_400_000), matched: false }])).toBeDefined();
	expect(q.recallTrend("r")).toBeNull();
	expect(fs.readFileSync(other, "utf8")).toBe("untouched");
});

test("a killed sender preserves unsent work but never automatically redelivers a possibly transmitted range", async () => {
	{
		const q = new LearningQueue(root, key);
		q.bind("r");
		q.enqueue(ref, idAt);
		// The rows are separated so the ready suffix is not coalesced into the attempted range.
		q.enqueue({ ...ref, start: 3, end: 3, firstId: "d", lastId: "d", proof: "d".repeat(64) }, idAt);
	}
	const module = new URL("../../src/trailcam/essence/learning-queue.ts", import.meta.url).href;
	const crash = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
    import { LearningQueue } from ${JSON.stringify(module)};
    const q = new LearningQueue(process.argv[1], ${JSON.stringify(key)});
    if (!q.attempt(q.next("r"))) process.exit(1);
    process.kill(process.pid, "SIGKILL");
  `,
			root,
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	await crash.exited;
	expect(crash.signalCode).toBe("SIGKILL");
	const q = new LearningQueue(root, key);
	q.bind("r");
	expect(q.list("r").map(w => w.firstId)).toEqual(["d"]);
	expect(q.list("r", "attempted").map(w => w.firstId)).toEqual(["a"]);
	expect(q.retry(q.list("r", "attempted")[0])).toBeFalse();
});

test("revoking or replacing consent and pause/cancel fence late results from other processes", () => {
	const q = new LearningQueue(root, key),
		other = new LearningQueue(root, key);
	q.bind("r");
	q.enqueue(ref, idAt);
	const w = q.attempt(q.list("r")[0])!;
	other.pause("r", true);
	other.pause("r", false);
	expect(q.current(w)).toBeFalse();
	expect(q.finish(w, "attempted")).toBeFalse();
	other.cancel("r");
	q.enqueue(ref, idAt);
	expect(q.list("r")).toEqual([]);
	other.bind("new");
	q.enqueue(ref, idAt);
	expect(q.list("r")).toEqual([]);
});

test("a pause survives a new consent revision until Resume; a running queue keeps running", () => {
	const q = new LearningQueue(root, key);
	q.bind("r");
	q.bind("running");
	expect(q.active("running")).toBeTrue();
	q.pause("running", true);
	q.bind("paused");
	const next = { ...ref, revision: "paused" };
	expect(q.active("paused")).toBeFalse();
	q.enqueue(next, idAt);
	expect(q.list("paused")).toEqual([]);
	q.pause("paused", false);
	expect(q.active("paused")).toBeTrue();
	q.enqueue(next, idAt);
	expect(q.next("paused")?.firstId).toBe("a");
});

test("a stale queue snapshot cannot roll back a durable submission", () => {
	const q = new LearningQueue(root, key);
	q.bind("r");
	q.enqueue(ref, idAt);
	const file = path.join(root, "essence-learning", "queue.v2.sqlite");
	const stale = fs.readFileSync(file);
	expect(q.attempt(q.list("r")[0])).toBeDefined();
	fs.writeFileSync(file, stale);
	const reopened = new LearningQueue(root, key);
	expect(() => reopened.next("r")).toThrow("unsafe_queue");
	expect(fs.readFileSync(file)).toEqual(stale);
	expect(() => q.next("r")).toThrow("unsafe_queue");
});

test("a capture made before another process paused and resumed is not admitted", () => {
	const q = new LearningQueue(root, key),
		other = new LearningQueue(root, key);
	q.bind("r");
	const stale = q.captureGeneration("r");
	other.pause("r", true);
	other.pause("r", false);
	q.enqueue(ref, idAt, stale);
	expect(other.next("r")).toBeNull();
	q.enqueue(ref, idAt);
	expect(other.next("r")?.firstId).toBe("a");
});

test("only an unsent quarantine in the active scope can be requeued, using its current version", () => {
	const q = new LearningQueue(root, key),
		other = new LearningQueue(root, key);
	q.bind("r");
	q.enqueue(ref, idAt);
	q.finish(q.next("r")!, "ready", "invalid_source");
	q.enqueue({ ...ref, branchId: "sent" }, idAt);
	const sent = q.attempt(q.next("r")!)!;
	q.finish(sent, "attempted", "invalid_source");
	const candidates = q.quarantined("r", "s", "p");
	expect(candidates.map(w => w.branchId)).toEqual(["main"]);
	const [stale] = candidates;
	expect(q.quarantined("r", "wrong-store", "p")).toEqual([]);
	expect(q.quarantined("r", "s", "wrong-profile")).toEqual([]);
	expect(q.quarantined("wrong-revision", "s", "p")).toEqual([]);
	expect(q.retry(sent, "quarantined")).toBeFalse();
	expect(q.next("r")).toBeNull();
	other.pause("r", true);
	other.pause("r", false);
	expect(q.retry(stale, "quarantined")).toBeFalse();
	const [verified] = q.quarantined("r", "s", "p");
	expect(q.retry(verified, "quarantined")).toBeTrue();
	expect(other.retry(verified, "quarantined")).toBeFalse();
	q.enqueue({ ...ref, start: 1, end: 2, firstId: "b", lastId: "c" }, idAt);
	expect(q.list("r").map(w => [w.start, w.end])).toEqual([
		[0, 1],
		[2, 2],
	]);
});

test("cancel discards an unsent quarantine even if its eligibility was already checked", () => {
	const q = new LearningQueue(root, key);
	q.bind("r");
	q.enqueue(ref, idAt);
	q.finish(q.next("r")!, "ready", "invalid_source");
	const [verified] = q.quarantined("r", "s", "p");
	new LearningQueue(root, key).cancel("r");
	expect(q.retry(verified, "quarantined")).toBeFalse();
	expect(q.quarantined("r", "s", "p")).toEqual([]);
	expect(q.next("r")).toBeNull();
});

test("a failure keeps its stage, an unsent failure can be retried, and learned ranges do not pile up", () => {
	const q = new LearningQueue(root, key);
	q.bind("r");
	q.enqueue(ref, idAt);
	expect(q.finish(q.next("r")!, "ready", "unavailable", "route")).toBeTrue();
	expect(q.counts("r")).toEqual([{ state: "failed", reason: "unavailable@route", count: 1 }]);
	const [failed] = q.list("r", "failed");
	expect(q.retry(failed)).toBeTrue();
	expect(q.finish(q.next("r")!, "ready")).toBeTrue();
	for (let i = 2; i < 6; i++) {
		q.enqueue({ ...ref, start: i, end: i, firstId: `e${i}`, lastId: `e${i}`, proof: "c".repeat(64) }, () => `e${i}`);
		expect(q.finish(q.next("r")!, "ready")).toBeTrue();
	}
	expect(q.counts("r")).toEqual([{ state: "done", reason: null, count: 1 }]);
	// Capture still resumes after the furthest learned ordinal.
	q.enqueue({ ...ref, start: 4, end: 6, firstId: "e4", lastId: "e6", proof: "c".repeat(192) }, i => `e${i}`);
	expect(q.list("r").map(w => [w.start, w.end])).toEqual([[6, 6]]);
});
