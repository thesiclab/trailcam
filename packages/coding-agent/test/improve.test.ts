import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { runImprove } from "@thesiclab/trailcam-coding-agent/improve/index";
import { type CommandRun, type ImproveDeps, runImproveLoop } from "@thesiclab/trailcam-coding-agent/improve/loop";
import { type ImprovePlan, outsidePlan, parsePlan } from "@thesiclab/trailcam-coding-agent/improve/plan";
import * as subagent from "@thesiclab/trailcam-coding-agent/task/structured-subagent";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { TempDir } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { restoreEnvValue } from "./helpers/settings-test-state";

const PLAN: ImprovePlan = {
	goal: "make it smaller",
	measure: "wc -c < app.txt",
	score: "output",
	better: "lower",
	unit: "bytes",
	check: "grep -q keep app.txt",
	files: ["app.txt"],
	frozen: ["bench/**"],
	minGainPercent: 5,
	tries: 4,
	minutes: 5,
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("/improve plan", () => {
	it("refuses a command that would hide a second line from the user", () => {
		const { goal, ...answer } = PLAN;
		expect(parsePlan(goal, answer)).toEqual(PLAN);
		expect(() => parsePlan(goal, { ...answer, check: "true\nrm -rf x" })).toThrow("The plan was not usable");
	});

	it("reads an empty optional field as left out", () => {
		const { goal, unit: _unit, ...answer } = PLAN;
		const plan = parsePlan(goal, { ...answer, unit: "", setup: "" });
		expect(plan).toEqual({ goal, ...answer });
		expect(() => parsePlan(goal, { ...answer, check: "" })).toThrow("The plan was not usable");
	});

	it("refuses a plan that freezes every file it may change", () => {
		const { goal, ...answer } = PLAN;
		expect(() => parsePlan(goal, { ...answer, frozen: ["bench/**", "app.txt"] })).toThrow("freezes every file");
	});

	it("never counts a longer time as better", () => {
		const { goal, ...answer } = PLAN;
		expect(parsePlan(goal, { ...answer, score: "seconds", better: "higher" }).better).toBe("lower");
	});

	it("allows only files in the plan that are not frozen", () => {
		const plan = { files: ["src"], frozen: ["src/bench/**"] };
		expect(outsidePlan(plan, ["src/a.ts", "src/bench/b.ts", "package.json"])).toEqual([
			"src/bench/b.ts",
			"package.json",
		]);
	});
});

describe("/improve loop", () => {
	/** `scores` answers each measuring run in order, the uncounted first run included. */
	function loop(scores: number[], stop = new AbortController()) {
		const queue = [...scores];
		const ok: CommandRun = { ok: true, timedOut: false, seconds: 0.01, stdout: "" };
		const deps = {
			checkout: vi.fn(async () => {}),
			run: vi.fn(async (command: string) =>
				command === PLAN.measure ? { ...ok, stdout: `${queue.shift()}\n` } : ok,
			),
			attempt: vi.fn(async (base: string) => ({ summary: "cached it", commit: `${base}+` })),
			keep: vi.fn(async () => {}),
			onTry: vi.fn(),
		} satisfies ImproveDeps;
		return { deps, stop, run: (plan = PLAN) => runImproveLoop(plan, "base", deps, stop.signal) };
	}

	it("stops before any edit when the same code measures too unevenly", async () => {
		const h = loop([100, 100, 120, 90]);
		const result = await h.run();
		expect(result.ended).toBe("blocked");
		expect(result.reason).toContain("varies by 30%");
		expect(h.deps.attempt).not.toHaveBeenCalled();
	});

	it("keeps the earlier win when the user stops during a later try", async () => {
		const h = loop([100, 100, 100, 100, 80, 80, 80]);
		h.deps.attempt.mockImplementation(async base => {
			if (base !== "base") h.stop.abort();
			return { summary: "cached it", commit: `${base}+` };
		});
		const result = await h.run();
		expect(result).toMatchObject({ ended: "stopped", commit: "base+", before: 100, after: 80 });
		expect(h.deps.keep.mock.calls).toEqual([["base+"]] as never);
		expect(h.deps.onTry.mock.calls).toEqual([["Try 1: cached it, 20% better, kept"]]);
	});

	it("ends at the time limit without counting the unfinished try", async () => {
		const h = loop([100, 100, 100, 100]);
		h.deps.attempt.mockImplementation((_base: string, _tries?: unknown, signal?: AbortSignal) => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => reject(signal.reason));
			return promise;
		});
		const result = await h.run({ ...PLAN, minutes: 0.002 });
		expect(result).toMatchObject({ ended: "time", commit: "base", tries: [] });
		expect(h.deps.keep).not.toHaveBeenCalled();
	});
});

describe("/improve in a repository", () => {
	let temp: TempDir;
	let repo: string;
	let worktrees: string | undefined;

	beforeEach(async () => {
		temp = TempDir.createSync("@improve-");
		repo = path.join(temp.path(), "repo");
		worktrees = process.env.OMP_WORKTREE_DIR;
		process.env.OMP_WORKTREE_DIR = path.join(temp.path(), "wt");
		await fs.mkdir(path.join(repo, "bench"), { recursive: true });
		await Bun.write(path.join(repo, "app.txt"), `keep${"x".repeat(96)}`);
		await Bun.write(path.join(repo, "bench/data.txt"), "data");
		await $`git init -q -b main && git config user.email t@example.com && git config user.name T && git add -A && git commit -qm one`.cwd(
			repo,
		);
	});

	afterEach(() => {
		restoreEnvValue("OMP_WORKTREE_DIR", worktrees);
		temp.removeSync();
	});

	/** Stands in for the agents: the first answers with the plan, each later one edits its folder. */
	function agents(edits: ((folder: string) => Promise<unknown>)[]) {
		const { goal: _goal, ...plan } = PLAN;
		const folders: string[] = [];
		vi.spyOn(subagent, "runStructuredSubagent").mockImplementation(async ({ session }) => {
			folders.push(session.cwd);
			const edit = edits[folders.length - 2];
			if (edit) await edit(session.cwd);
			const data = folders.length === 1 ? plan : { summary: `idea ${folders.length - 1}` };
			return { result: { exitCode: 0, structuredOutput: { data } } } as never;
		});
		return folders;
	}

	const session = () => ({ cwd: repo, settings: Settings.isolated({}) }) as unknown as ToolSession;
	const write = (text: string) => (folder: string) => Bun.write(path.join(folder, "app.txt"), text);

	it("keeps a real win on a branch and discards a broken, an equal and a forbidden change", async () => {
		await Bun.write(path.join(repo, "app.txt"), "my unsaved work");
		const folders = agents([
			write("x"),
			write(`keep${"y".repeat(96)}`),
			folder => fs.rename(path.join(folder, "bench/data.txt"), path.join(folder, "app.txt")),
			write(`keep${"x".repeat(46)}`),
		]);
		const lines: string[] = [];
		let asked = "";
		const report = await runImprove(
			session(),
			PLAN.goal,
			{
				approve: async plan => {
					asked = plan;
					return true;
				},
				onTry: line => lines.push(line),
			},
			new AbortController().signal,
		);

		expect(asked).toContain("Your uncommitted changes are not included");
		expect(lines).toEqual([
			"Try 1: idea 1, the check failed, discarded",
			"Try 2: idea 2, no difference, discarded",
			"Try 3: idea 3, it changed bench/data.txt, which the plan does not allow, discarded",
			"Try 4: idea 4, 50% better, kept",
		]);
		expect(report).toContain("100 bytes before, 50 bytes after: 50% better.");
		expect(report).toContain("Branch: improve/make-it-smaller at ");
		expect(await $`git show improve/make-it-smaller:app.txt`.cwd(repo).text()).toBe(`keep${"x".repeat(46)}`);
		expect(await $`git log --format=%s main..improve/make-it-smaller`.cwd(repo).text()).toBe("idea 4\n");

		expect(await Bun.file(path.join(repo, "app.txt")).text()).toBe("my unsaved work");
		expect(await $`git status --short`.cwd(repo).text()).toBe(" M app.txt\n");
		expect(folders).not.toContain(repo);
		expect((await $`git worktree list`.cwd(repo).text()).trim().split("\n")).toHaveLength(1);
	});

	it("leaves nothing behind when the user says no", async () => {
		const folders = agents([]);
		const ui = { approve: async () => false, onTry: () => {} };
		expect(await runImprove(session(), PLAN.goal, ui, new AbortController().signal)).toBeUndefined();
		expect(folders).toHaveLength(1);
		expect(await $`git branch --list "improve/*"`.cwd(repo).text()).toBe("");
		expect((await $`git worktree list`.cwd(repo).text()).trim().split("\n")).toHaveLength(1);
	});
});
