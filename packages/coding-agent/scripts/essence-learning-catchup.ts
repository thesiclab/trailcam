/**
 * Queue Essence learning ranges missed since a cutoff. Run with Trailcam closed.
 *
 * 1. Save the possibly sent ranges to exclude them from the catch-up plan:
 *      bun scripts/essence-learning-catchup.ts --export-sent ~/essence-sent.json
 * 2. In Trailcam, /essence → Learning → Change learning consent. Quit Trailcam.
 * 3. Plan, confirm, queue:
 *      bun scripts/essence-learning-catchup.ts --companion <essence-protocol.py> --sent ~/essence-sent.json \
 *        --since 2026-12-14T04:50:00Z SESSION.jsonl...
 * 4. Start Trailcam: learning sends the ranges on idle, with the grant's policy.
 *
 * Undo: /essence → Learning → Cancel queued ranges drops everything not yet sent; /essence → Changes undoes a saved change.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import { EssenceClient } from "../src/trailcam/essence/client";
import { EssenceProfile } from "../src/trailcam/essence/consent";
import { applyCatchUp, planCatchUp, type SentRange, sentRanges } from "../src/trailcam/essence/learning-catchup";
import { LearningQueue } from "../src/trailcam/essence/learning-queue";
import { launchHome } from "../src/trailcam/trust-store";

const { values: opt, positionals: sessions } = parseArgs({
	allowPositionals: true,
	options: {
		companion: { type: "string" },
		since: { type: "string" },
		sent: { type: "string" },
		"export-sent": { type: "string" },
	},
});
const profile = new EssenceProfile(launchHome, getActiveProfile(), process.cwd());
const dir = path.dirname(profile.file);

if (opt["export-sent"]) {
	const rows = sentRanges(path.join(dir, "essence-learning", "queue.v2.sqlite"));
	fs.writeFileSync(opt["export-sent"], JSON.stringify(rows), { mode: 0o600 });
	console.log(`Saved ${rows.length} possibly sent ranges to ${opt["export-sent"]}.`);
	process.exit(0);
}
if (!opt.companion || !opt.since || !opt.sent || !sessions.length)
	throw new Error("--companion, --since, --sent and at least one session file are required");
const since = Date.parse(opt.since);
if (Number.isNaN(since)) throw new Error("--since must be an ISO date");
const companion = opt.companion;
const consent = profile.read();
if (consent?.mode !== "fresh" || !consent.learning) throw new Error("Learning is not on for this profile.");
const grant = consent.learning;
const client = new EssenceClient(async request => {
	const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion], {
		cwd: path.resolve(companion, "../.."),
		env: { LC_ALL: "C" },
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
		stderr: "ignore",
	});
	const reply = await new Response(child.stdout).json();
	await child.exited;
	return reply;
});
const sent: SentRange[] = JSON.parse(fs.readFileSync(opt.sent, "utf8"));
const queue = await withFileLock(profile.file, async () => new LearningQueue(dir, profile.learningKey()));
const paused = "Learning is paused, so nothing was queued. /essence → Learning → Resume turns it back on.";
if (queue.paused(grant.revision)) {
	console.error(paused);
	process.exit(1);
}
console.log(`Planning: ${sessions.length} sessions, ${sent.length} possibly sent ranges, entries after ${opt.since}.`);
const plan = await planCatchUp({
	client,
	store: consent.path,
	grant,
	profileId: profile.name,
	key: queue.key,
	sessions,
	since,
	sent,
});
const tally = (xs: { status: string }[]) =>
	Object.entries(Object.groupBy(xs, x => x.status))
		.map(([s, v]) => `${v!.length} ${s}`)
		.join(", ") || "none";
console.log(`Possibly sent ranges, never queued again: ${tally(plan.sent)}.`);
console.log(`Missed ranges: ${tally(plan.ranges)}. Only "unseen" ones are queued.`);
console.log(
	`Only uncovered entries from ${plan.ranges.filter(r => r.status === "unseen").length} unseen ranges will be queued for ${grant.provider}/${grant.id}.`,
);
console.log("Undo: /essence → Learning → Cancel queued ranges, or undo a saved change in /essence → Changes.");
if (prompt("Queue them? [y/N]")?.trim().toLowerCase() !== "y") process.exit(1);
const result = await withFileLock(profile.file, async () => {
	if (JSON.stringify(profile.read()) !== JSON.stringify(consent))
		return "Profile consent changed, so nothing was queued. Run catch-up again.";
	if (queue.paused(grant.revision)) return paused;
	return applyCatchUp(queue, plan);
});
if (typeof result === "string") {
	console.error(result);
	process.exit(1);
}
console.log(`Queued ${result} ranges. Start Trailcam to learn them.`);
