import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AsyncJobSnapshot } from "../../src/session/agent-session-types";
import { KioskFeed, type KioskRow } from "../../src/trailcam/kiosk";

let dir: string;
let now = 1_000_000;
const clock = () => now;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-"));
	fs.chmodSync(dir, 0o750);
	now = 1_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function published(feed: KioskFeed): { v: number; operator: number; rows: KioskRow[] } {
	return JSON.parse(fs.readFileSync(path.join(dir, path.basename(feed.file)), "utf8"));
}

const snapshot = (running: object[], recent: object[] = []) =>
	({ running, recent, delivery: {} }) as unknown as AsyncJobSnapshot;

test("with ticket prefixes, publishes only ticketed or [work] jobs, ids only, and ends unknown on close", () => {
	const feed = new KioskFeed(dir, ["ENG", "OPS"], clock);
	feed.event({ id: "a", status: "started", description: "ENG-12: fix the login secret leak" }, false);
	feed.event({ id: "b", status: "started", description: "tidy my notes" }, false);
	feed.event({ assignment: "see OPS-7", progress: { id: "c", status: "running", description: "deploy" } }, true);
	feed.sync(
		snapshot([
			{ id: "j1", type: "bash", status: "running", intent: "[work] build", startTime: 999_000_000 },
			{ id: "j2", type: "bash", status: "running", intent: "UTF-8 cleanup", startTime: 999_000_000 },
		]),
	);
	feed.input();

	let doc = published(feed);
	expect(doc.operator).toBe(now);
	expect(doc.rows.map(r => [r.kind, r.ids, r.state, r.started])).toEqual([
		["worker", ["ENG-12"], "running", now],
		["worker", ["OPS-7"], "running", now],
		["bash", [], "running", 999_000],
	]);
	expect(JSON.stringify(doc)).not.toContain("login");
	expect(fs.statSync(path.join(dir, path.basename(feed.file))).mode & 0o777).toBe(0o640);

	now += 60;
	feed.event({ id: "a", status: "completed" }, false);
	feed.close();
	doc = published(feed);
	expect(doc.rows.map(r => [r.ids, r.state])).toEqual([
		[["ENG-12"], "completed"],
		[["OPS-7"], "unknown"],
		[[], "unknown"],
	]);
});

test("without ticket prefixes, publishes every job", () => {
	const feed = new KioskFeed(dir, [], clock);
	feed.event({ id: "b", status: "started", description: "tidy my notes" }, false);
	expect(published(feed).rows.map(r => [r.kind, r.ids, r.state])).toEqual([["worker", [], "running"]]);
	feed.close();
});

test("refuses a directory others can write, and prunes only its own day-old session files", () => {
	fs.chmodSync(dir, 0o777);
	expect(() => new KioskFeed(dir, [], clock)).toThrow("not writable by group or others");
	fs.chmodSync(dir, 0o750);

	const old = path.join(dir, `trailcam-kiosk-${"a".repeat(32)}.json`);
	const fresh = path.join(dir, `trailcam-kiosk-${"b".repeat(32)}.json`);
	const foreign = path.join(dir, "agents.json");
	for (const file of [old, fresh, foreign]) fs.writeFileSync(file, "{}", { mode: 0o640 });
	const dayAgo = now - 86_401;
	fs.utimesSync(old, dayAgo, dayAgo);
	fs.utimesSync(foreign, dayAgo, dayAgo);
	fs.utimesSync(fresh, now, now);

	new KioskFeed(dir, [], clock).close();
	expect(fs.existsSync(old)).toBe(false);
	expect(fs.existsSync(fresh)).toBe(true);
	expect(fs.existsSync(foreign)).toBe(true);
});
