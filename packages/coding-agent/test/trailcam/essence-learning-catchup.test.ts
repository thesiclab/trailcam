import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionHeader } from "../../src/session/session-entries";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../../src/trailcam/essence/consent";
import { applyCatchUp, planCatchUp, type SentRange, sentRanges } from "../../src/trailcam/essence/learning-catchup";
import { readLearningRange } from "../../src/trailcam/essence/learning-journal";
import { LearningQueue } from "../../src/trailcam/essence/learning-queue";

const key = "f".repeat(64);
const grant = { storeId: "store", revision: "catch-up" };
let root: string;
let locator: string;
let statuses: Map<string, string>;
const client = new EssenceClient(async r => {
	const s = r.args.source as SentRange;
	return { v: 1, id: r.id, ok: true, result: { status: statuses.get(`${s.start}-${s.end}`) ?? "unseen" } };
});

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tc-learning-catchup-")));
	locator = path.join(root, "session.jsonl");
	statuses = new Map();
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

const plan = (sent: SentRange[]) =>
	planCatchUp({
		client,
		store: root,
		grant,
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

test("catch-up fills earlier and later gaps without duplicating retained sent, held, or ready ordinals", async () => {
	const queue = new LearningQueue(root, key);
	queue.bind(grant.revision);
	const p = await plan([]);
	const [{ ref, idAt }] = p.ranges;
	const retain = (start: number, end: number) =>
		queue.enqueue(
			{
				...ref,
				start,
				end,
				firstId: idAt(start),
				lastId: idAt(end),
				proof: ref.proof.slice((start - ref.start) * 64, (end - ref.start + 1) * 64),
			},
			idAt,
		);
	retain(14, 17);
	queue.attempt(queue.next(grant.revision)!);
	retain(20, 22);
	queue.holdForChoice(grant.revision);
	retain(25, 28);

	expect(applyCatchUp(queue, p)).toBe(4);
	expect(applyCatchUp(queue, p)).toBe(0);
	expect(queue.list(grant.revision, "attempted").map(w => [w.start, w.end, w.sent])).toEqual([[14, 17, 1]]);
	expect(queue.list(grant.revision, "failed").map(w => [w.start, w.end])).toEqual([[20, 22]]);
	const ready = queue.list(grant.revision);
	expect(ready.map(w => [w.start, w.end])).toEqual([
		[25, 28],
		[10, 13],
		[18, 19],
		[23, 24],
		[29, 29],
	]);
	for (const w of ready) {
		const branch = await readLearningRange(w, key, new AbortController().signal);
		expect([branch[w.start].id, branch[w.end].id]).toEqual([w.firstId, w.lastId]);
	}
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

async function scriptFixture() {
	// The script finds its profile through HOME, so it only ever sees this folder.
	const home = path.join(root, "home");
	const project = path.join(root, "project");
	const bin = path.join(root, "companion", "bin");
	for (const folder of [home, project, bin]) fs.mkdirSync(folder, { mode: 0o700, recursive: true });
	const companion = path.join(bin, "companion.py");
	fs.writeFileSync(
		companion,
		"import json, sys\nr = json.load(sys.stdin)\nprint(json.dumps({'v': 1, 'id': r['id'], 'ok': True, 'result': {'status': 'unseen'}}))\n",
	);
	const sent = path.join(root, "sent.json");
	fs.writeFileSync(sent, "[]");
	const profile = new EssenceProfile(home, undefined, project);
	const consent: Consent = {
		mode: "fresh",
		path: profile.freshPath,
		scope: "personal",
		learning: {
			scope: "personal",
			storeId: "store",
			revision: "catch-up",
			provider: "fixture",
			id: "example",
			origin: "https://example.com",
			baseUrl: "https://example.com/v1",
			policy: "review",
			owners: {},
		},
	};
	await profile.save(undefined, consent, async () => {
		fs.mkdirSync(profile.freshPath, { mode: 0o700 });
	});
	const queue = new LearningQueue(path.dirname(profile.file), profile.learningKey());
	queue.bind("catch-up");
	const run = async (beforeConfirm?: () => Promise<void>) => {
		const child = Bun.spawn(
			[
				process.execPath,
				path.resolve(import.meta.dir, "../../scripts/essence-learning-catchup.ts"),
				"--companion",
				companion,
				"--sent",
				sent,
				"--since",
				new Date(5_000).toISOString(),
				locator,
			],
			{ cwd: project, env: { HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		let out = "";
		let confirmed = false;
		try {
			for await (const chunk of child.stdout) {
				out += new TextDecoder().decode(chunk);
				if (!confirmed && out.includes("Undo:")) {
					await beforeConfirm?.();
					child.stdin.write("y\n");
					await child.stdin.end();
					confirmed = true;
				}
			}
			return { code: await child.exited, out, err: await child.stderr.text() };
		} finally {
			if (child.exitCode === null) child.kill();
		}
	};
	return { profile, consent, queue, run };
}

test("the catch-up script stops before it plans while learning is paused, and queues as before otherwise", async () => {
	const { queue, run } = await scriptFixture();
	queue.pause("catch-up", true);
	expect(await run()).toEqual({
		code: 1,
		out: "",
		err: "Learning is paused, so nothing was queued. /essence → Learning → Resume turns it back on.\n",
	});
	expect(queue.list("catch-up")).toEqual([]);
	queue.pause("catch-up", false);
	const resumed = await run();
	expect(resumed.err).toBe("");
	expect(resumed.code).toBe(0);
	expect(resumed.out).toContain("Queued 1 ranges. Start Trailcam to learn them.");
	expect(queue.list("catch-up").map(w => [w.start, w.end])).toEqual([[10, 29]]);
});

test("a new learning choice invalidates a confirmed plan even when the destination and revision match", async () => {
	const { profile, consent, queue, run } = await scriptFixture();
	if (!consent.learning) throw new Error("missing test grant");
	const next = { ...consent, learning: { ...consent.learning, choiceId: crypto.randomUUID() } };
	const result = await run(() => profile.save(consent, next));
	expect(result.code).toBe(1);
	expect(result.err).toContain("Profile consent changed, so nothing was queued.");
	expect(queue.list("catch-up")).toEqual([]);
});
