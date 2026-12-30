// Inert dispatcher: record the wire in the test directory. No network, tools or jobs.
import { appendFileSync, readFileSync } from "node:fs";

const [log, ...argv] = process.argv.slice(2);
const input = await Bun.stdin.text();
// The launch environment, not values the interpreter might add to its own process.env.
const emptyEnv =
	process.platform === "linux" ? !readFileSync("/proc/self/environ").length : !process.env.HOME && !process.env.PATH;
appendFileSync(log, `${JSON.stringify({ argv, input, cwd: process.cwd(), emptyEnv })}\n`);
const emit = (frame: object) => console.log(JSON.stringify(frame));
const ids = { session_id: "session_1", admission_id: "admission-2" };
if (input === "no admission") {
	console.error("private error details");
	process.exitCode = 1;
} else if (input === "bad receipt") {
	emit({ phase: "admission", ...ids, admission_id: "not a valid id" });
} else if (argv.includes("--admission") && argv.at(-1) !== ids.admission_id) {
	process.exitCode = 1;
} else {
	emit({ phase: "session", session_id: ids.session_id });
	if (argv.includes("--submission"))
		emit({
			phase: "admission",
			...ids,
			session_id: input === "wrong admission session" ? "other" : ids.session_id,
			submission_id: input === "wrong submission" ? "other" : argv[argv.indexOf("--submission") + 1],
			status: "queued",
		});
	if (input === "hold after admission") await Bun.sleep(30_000); // killed by session switch in the test
	if (input === "partial") process.stdout.write('{"phase":');
	else if (input === "failure") {
		emit({ phase: "settlement", ...ids, status: "terminal", outcome: "failed" });
		process.exitCode = 1;
	} else {
		const answer = input === "oversized reply" ? "x".repeat(4 * 1024 * 1024 + 1) : "fixture answer";
		emit({
			phase: "settlement",
			...ids,
			session_id: input === "wrong settlement session" ? "other" : ids.session_id,
			admission_id: input === "wrong settlement admission" ? "other" : ids.admission_id,
			status: "terminal",
			outcome: "completed",
			result: input === "missing response" ? {} : { final_response: input === "blank response" ? " " : answer },
		});
	}
}
