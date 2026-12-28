import { describe, expect, it } from "bun:test";
import { type Job, World } from "../../examples/screen-mockup/job";
import { newJob, ONE, SEVERAL } from "../../examples/screen-mockup/story";

const PUSH = 7;

function runUntil(world: World, done: () => boolean): void {
	for (let i = 0; i < 6000 && !done(); i++) world.tick(50);
	expect(done()).toBe(true);
}

/** One job, run up to its approval with `answer` given to its question. */
function atApproval(answer: number | string): { world: World; job: Job } {
	const world = new World(ONE, newJob, []);
	const job = world.jobs[0]!;
	runUntil(world, () => job.ask?.kind === "question");
	world.settle(job, answer);
	runUntil(world, () => job.ask?.kind === "approval");
	return { world, job };
}

describe("Treeline mockup jobs", () => {
	it("holds the push until it is approved, then opens the pull request", () => {
		const { world, job } = atApproval(0);
		for (let i = 0; i < 200; i++) world.tick(50);
		expect(job.status[PUSH]).toBe("waiting");
		expect(world.answer(job, true)).toBe(true);
		runUntil(world, () => job.ended && !job.typing);
		expect(job.status.at(-1)).toBe("done");
	});

	it("runs nothing after a denial until the user asks for the push again", () => {
		const { world, job } = atApproval(0);
		world.settle(job, false);
		for (let i = 0; i < 200; i++) world.tick(50);
		expect(job.status.at(-1)).toBe("next");
		job.send("push it");
		runUntil(world, () => job.ask?.kind === "approval");
	});

	it("shows a held push as a call that has not run, and its calls once it is approved", () => {
		const { world, job } = atApproval(0);
		expect(job.calls(PUSH).map(played => played.status)).toEqual(["waiting"]);
		world.settle(job, true);
		runUntil(world, () => job.status[PUSH] === "done");
		expect(job.calls(PUSH).map(played => played.status)).toEqual(["done", "done"]);
	});

	it("runs the calls of a step one after the other", () => {
		const world = new World(ONE, newJob, []);
		const job = world.jobs[0]!;
		const seen = new Set<string>();
		while (job.status[1] !== "done") {
			world.tick(50);
			seen.add(
				job
					.calls(1)
					.map(played => played.status)
					.join(),
			);
		}
		expect([...seen].filter(Boolean)).toEqual([
			"running",
			"done,running",
			"done,done,running",
			"done,done,done,running",
			"done,done,done,done",
		]);
	});

	it("lists a file once when two steps changed it", () => {
		const { job } = atApproval("/welcome");
		const paths = job.files().map(file => file.path);
		expect(paths).toEqual(["src/auth/next.ts", "src/auth/login.ts", "test/auth/login.test.ts"]);
	});

	it("puts a typed path into the change the user approves", () => {
		const { job } = atApproval("/welcome");
		expect(job.files()[0]!.hunks[0]!.lines[0]).toContain('"/welcome"');
	});

	it("answers one job when the answer key is pressed twice or held", () => {
		const world = new World(SEVERAL, newJob, []);
		runUntil(world, () => world.waiting.length === 2 && world.waiting.every(job => world.ready(job)));
		const [first, second] = world.waiting as [Job, Job];
		expect(world.answer(first, 0)).toBe(true);
		for (let i = 0; i < 40; i++) {
			expect(world.answer(second, 0)).toBe(false);
			world.tick(100);
		}
		expect(second.ask).toBeDefined();
		world.tick(1000);
		expect(world.answer(second, 0)).toBe(true);
	});
});
