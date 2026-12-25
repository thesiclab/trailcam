import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobError, AsyncJobManager } from "../../src/async/job-manager";
import { KioskFeed, type KioskKind, type KioskState } from "../../src/trailcam/kiosk";

let dir: string;
let now = 1_000_000;
const clock = () => now;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-"));
	fs.chmodSync(dir, 0o750);
	now = 1_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

interface Activity {
	id: string;
	label: string;
	started: number;
	finished: number | null;
}

function published(feed: KioskFeed): {
	v: number;
	session: string;
	updated: number;
	operator: number;
	agents: (Activity & { state: KioskState })[];
	jobs: (Activity & { rc: number | null })[];
	rows: { kind: KioskKind; ids: string[]; state: KioskState; started: number }[];
} {
	return JSON.parse(fs.readFileSync(path.join(dir, path.basename(feed.file)), "utf8"));
}

test("publishes ticket-filtered starts and finishes with opaque IDs and redacted labels", () => {
	const feed = new KioskFeed(dir, ["ENG", "OPS"], clock, text => text.replaceAll("fixtures-only", "[redacted]"));
	try {
		feed.event({ id: "a", status: "started", description: "ENG-12: Review fixtures-only\nlogin flow" }, false);
		const before = fs.openSync(feed.file, "r");
		try {
			feed.event({ id: "b", status: "started", description: "tidy my notes" }, false);
			feed.event({ id: "c", status: "started" }, false);
			feed.event({ assignment: "see OPS-7 PRIVATE ASSIGNMENT", progress: { id: "c", status: "running" } }, true);
			feed.job({
				id: "j1",
				generation: 1,
				type: "bash",
				status: "running",
				label: "printf PRIVATE_COMMAND",
				intent: "[work] Build login fixtures",
				startTime: 999_000_000,
			});
			feed.job({ id: "j2", generation: 2, type: "bash", status: "running", label: "tidy", startTime: 999_000_000 });
			feed.input();
			expect(JSON.parse(fs.readFileSync(before, "utf8")).jobs).toEqual([]);
		} finally {
			fs.closeSync(before);
		}

		const start = published(feed);
		expect(start.v).toBe(2);
		expect(path.basename(feed.file)).toBe(`trailcam-kiosk-${start.session}.json`);
		expect(start.operator).toBe(now);
		expect(start.updated).toBe(now);
		expect(start.agents.map(({ label, started, finished, state }) => [label, started, finished, state])).toEqual([
			["ENG-12: Review [redacted] login flow", now, null, "running"],
			["OPS-7 Sub-agent", now, null, "running"],
		]);
		expect(start.jobs).toEqual([
			{
				id: expect.stringMatching(/^[0-9a-f]{32}$/),
				label: "[work] Build login fixtures",
				started: 999_000,
				finished: null,
				rc: null,
			},
		]);
		expect(start.rows.map(({ ids }) => ids)).toEqual([["ENG-12"], ["OPS-7"], []]);
		expect(JSON.stringify(start)).not.toMatch(/fixtures-only|PRIVATE_COMMAND|PRIVATE ASSIGNMENT|tidy my notes/);
		expect(fs.statSync(feed.file).mode & 0o777).toBe(0o640);

		now += 60;
		feed.event({ id: "a", status: "completed" }, false);
		const end = published(feed);
		expect(end.updated).toBe(now);
		expect(end.agents.find(agent => agent.id === start.agents[0].id)).toEqual({
			...start.agents[0],
			finished: now,
			state: "completed",
		});
	} finally {
		feed.close();
	}
	const closed = published(feed);
	expect(closed.agents.find(agent => agent.label === "OPS-7 Sub-agent")).toMatchObject({
		finished: now,
		state: "unknown",
	});
	expect(closed.jobs).toEqual([]);
});

test("a listed sub-agent takes its title when it arrives, keeping its ID and start", () => {
	for (const tickets of [["ENG"], []]) {
		const feed = new KioskFeed(dir, tickets, clock, text => text.replaceAll("fixtures-only", "[redacted]"));
		try {
			const assignment = "ENG-12 PRIVATE ASSIGNMENT";
			const progress = (description?: string) =>
				feed.event({ assignment, task: assignment, progress: { id: "a", status: "running", description } }, true);
			feed.event({ id: "a", status: "started" }, false);
			progress();
			const [listed] = published(feed).agents;
			const prefix = tickets.length ? "ENG-12 " : "";
			expect(listed.label).toBe(`${prefix}Sub-agent`);

			now += 5;
			progress("Review fixtures-only\nlogin flow");
			const titled = { ...listed, label: `${prefix}Review [redacted] login flow` };
			expect(published(feed).agents).toEqual([titled]);

			progress(assignment);
			progress();
			expect(published(feed).agents).toEqual([titled]);

			feed.event({ id: "a", status: "completed" }, false);
			expect(published(feed).agents).toEqual([{ ...titled, finished: now, state: "completed" }]);
		} finally {
			feed.close();
		}
	}
});

test("a title on the final progress frame reaches the finished entry", () => {
	const feed = new KioskFeed(dir, ["ENG"], clock);
	try {
		const assignment = "ENG-12 PRIVATE ASSIGNMENT";
		const progress = (id: string, status: string, description?: string) =>
			feed.event({ assignment, progress: { id, status, description } }, true);
		progress("a", "running");
		const [listed] = published(feed).agents;
		progress("a", "completed", "Review login flow");
		progress("unlisted", "completed", "Never seen running");
		const titled = { ...listed, label: "ENG-12 Review login flow" };
		expect(published(feed).agents).toEqual([titled]);
		feed.event({ id: "a", status: "completed" }, false);
		expect(published(feed).agents).toEqual([{ ...titled, finished: now, state: "completed" }]);
	} finally {
		feed.close();
	}
});

test("[work] in the instructions publishes a sub-agent without publishing the instructions", () => {
	const feed = new KioskFeed(dir, ["ENG"], clock);
	try {
		const run = (id: string, assignment: string, description?: string) =>
			feed.event({ assignment, progress: { id, status: "running", description } }, true);
		run("none", "[Work] PRIVATE tidy the runbook");
		run("mixed", "[work] PRIVATE compare ENG-1 with ENG-2", "Compare two tickets");
		run("one", "[work] PRIVATE ENG-3", "Fix the login");
		run("untagged", "PRIVATE compare ENG-4 with ENG-5", "Compare two others");
		run("personal", "PRIVATE tidy my notes", "Tidy notes");
		const doc = published(feed);
		expect(doc.agents.map(({ label }) => label)).toEqual([
			"[work] Sub-agent",
			"[work] Compare two tickets",
			"ENG-3 Fix the login",
		]);
		expect(doc.rows.map(({ ids }) => ids)).toEqual([[], [], ["ENG-3"]]);
		expect(JSON.stringify(doc)).not.toContain("PRIVATE");
	} finally {
		feed.close();
	}
});

test("writes shell promotion and settlement immediately without publishing foreground work or command text", async () => {
	const manager = new AsyncJobManager({});
	const feed = new KioskFeed(dir, [], clock);
	const off = manager.watchBackgroundJobs("owner", (job, retired) => feed.job(job, retired));
	const exit = Promise.withResolvers<number>();
	const command = "printf PRIVATE_COMMAND";
	try {
		const id = manager.register(
			"bash",
			command,
			async ({ reportProgress }) => {
				const rc = await exit.promise;
				await reportProgress("PRIVATE_OUTPUT", { exitCode: rc });
				throw new AsyncJobError("PRIVATE_OUTPUT");
			},
			{
				ownerId: "owner",
				foreground: true,
				startTime: now * 1000,
				intent: `Run ${command}`,
				process: { command, cwd: dir, pids: () => [] },
			},
		);
		const other = manager.register("bash", "echo PRIVATE_OTHER_COMMAND", async () => "done", {
			ownerId: "another-owner",
			intent: "Unrelated work",
			startTime: now * 1000,
		});
		await manager.getJob(other)!.promise;
		expect(fs.existsSync(feed.file)).toBe(false);
		manager.backgroundJob(id);
		const running = published(feed).jobs[0];
		expect(running).toMatchObject({ label: "Shell job", started: now, finished: null, rc: null });
		now += 3;
		const job = manager.getJob(id)!;
		job.endTime = now * 1000;
		exit.resolve(7);
		await job.promise;
		const success = manager.register(
			"bash",
			"echo PRIVATE_COMMAND",
			async ({ reportProgress }) => {
				await reportProgress("PRIVATE_OUTPUT", { exitCode: 0 });
				manager.getJob(success)!.endTime = now * 1000;
				return "PRIVATE_OUTPUT";
			},
			{ ownerId: "owner", startTime: now * 1000, intent: `Build ghp_${"a".repeat(36)} fixtures` },
		);
		await manager.getJob(success)!.promise;
		const end = published(feed);
		expect(end.jobs).toEqual([
			{ ...running, finished: now, rc: 7 },
			{
				id: expect.stringMatching(/^[0-9a-f]{32}$/),
				label: "Build [Credential redacted] fixtures",
				started: now,
				finished: now,
				rc: 0,
			},
		]);
		expect(JSON.stringify(end)).not.toMatch(/PRIVATE_COMMAND|PRIVATE_OUTPUT|ghp_/);
	} finally {
		exit.resolve(7);
		off();
		await manager.dispose();
		feed.close();
	}
});

test("keeps the most recent 20 finishes across both lists while leaving running work alone", () => {
	const feed = new KioskFeed(dir, [], clock);
	try {
		const first = now;
		feed.event({ id: "running", status: "started", description: "Long review" }, false);
		for (let i = 0; i < 21; i++) {
			now = first + i;
			if (i % 2) {
				feed.job({
					id: "batch",
					generation: i,
					type: "bash",
					status: "completed",
					label: "command",
					startTime: now * 1000,
					endTime: now * 1000,
				});
			} else {
				feed.event({ id: "reused", status: "started", description: "Short review" }, false);
				feed.event({ id: "reused", status: "aborted" }, false);
			}
		}
		const capped = published(feed);
		const times = [...capped.agents, ...capped.jobs].flatMap(({ finished }) => (finished === null ? [] : [finished]));
		expect(times.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => first + 1 + i));
		expect(new Set(capped.agents.map(agent => agent.id)).size).toBe(11);

		now = first + 86_400 + 1;
		feed.input();
		expect(published(feed).jobs.map(job => job.finished)).toEqual(
			Array.from({ length: 9 }, (_, i) => first + 3 + 2 * i),
		);
		now = first + 86_400 + 21;
		feed.input();
		const expired = published(feed);
		expect(expired.agents).toEqual(capped.agents.filter(({ finished }) => finished === null));
		expect(expired.jobs).toEqual([]);
	} finally {
		feed.close();
	}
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
