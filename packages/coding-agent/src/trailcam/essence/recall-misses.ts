import * as fs from "node:fs";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { writeFileAtomicallySync } from "../../utils/atomic-file";
import type { LearningMessage } from "./learning-slice";

// A direct, complete correction, either opening the turn or following the person's own sentence.
const correction =
	/(?:^|(?<=[.!?])(?: +| *\r?\n))(?:no[,!] +)?(?:you should already (?:know|remember) (?:this|that)|i(?:['’]ve)? already told you (?:this|that)|we(?:['’]ve)? already (?:covered|discussed) (?:this|that)|(?:this|that) should already be in (?:a|your) landscape(?: for you)?)(?: (?:before|by now))?(?:$| *[.!?,:;—–-]+(?=\s|$)\s*|\r?\n+)/i;
// Err on the side of not counting reported speech, examples and quoted blocks.
const framed = /["“”`<>\n]|(?:^|\s)['‘]|\b(?:example|suppose|imagine|quote|quoted|prompt|says?|said|phrase)\b/i;

/** The signal itself isn't a fact. Keep any separate statement the person actually supplied for normal Learning. */
export function separateRecallCorrections(slice: readonly LearningMessage[]) {
	const messages: LearningMessage[] = [];
	const topics: { source: LearningMessage; text: string }[] = [];
	let previous = "";
	for (const m of slice) {
		const match = m.role === "user" && correction.exec(m.text.trimEnd());
		if (!match || framed.test(m.text.slice(0, match.index))) {
			messages.push(m);
			if (m.role === "user") previous = framed.test(m.text) ? "" : m.text;
			continue;
		}
		const before = m.text.slice(0, match.index).trim();
		let after = m.text.slice(match.index + match[0].length).trim();
		// Repeating the correction in the same turn is still one observation, not a lesson.
		for (let next = correction.exec(after); next?.index === 0; next = correction.exec(after))
			after = after.slice(next[0].length).trim();
		const text = [before, after].filter(Boolean).join(" ");
		topics.push({ source: m, text: text || previous });
		if (text) messages.push({ role: "user", text });
		previous = text;
	}
	return { messages, topics };
}

export type RecallObservation = { day: number; matched: boolean };

/** Read (or add to) two weeks of local observations under the queue lock. Old clients ignore this file.
 * A missing observation must never interrupt Learning. A damaged or unsafe file is left alone. */
export function recallBuckets(file: string, revision: string, add?: readonly RecallObservation[]) {
	const today = Math.floor(Date.now() / 86_400_000);
	const days: [day: number, total: number, matched: number][] = [];
	try {
		let fd: number | undefined;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
			const st = fs.fstatSync(fd);
			if (
				!st.isFile() ||
				st.nlink !== 1 ||
				st.uid !== process.getuid?.() ||
				(st.mode & 0o777) !== 0o600 ||
				st.size > 4096
			)
				return null;
			const bytes = Buffer.alloc(st.size + 1);
			if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== st.size) return null;
			const data: unknown = JSON.parse(bytes.toString("utf8", 0, st.size));
			if (!isRecord(data) || typeof data.revision !== "string" || !Array.isArray(data.days) || data.days.length > 14)
				return null;
			for (const row of data.days) {
				if (
					!Array.isArray(row) ||
					row.length !== 3 ||
					!row.every(v => Number.isSafeInteger(v) && v >= 0) ||
					row[2] > row[1]
				)
					return null;
				if (revision === data.revision && row[0] > today - 14 && row[0] <= today)
					days.push([row[0], row[1], row[2]]);
			}
		} catch (err) {
			if (!isEnoent(err)) return null;
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
		let changed = false;
		for (const { day, matched } of add ?? []) {
			if (!Number.isSafeInteger(day) || day <= today - 14 || day > today) continue;
			changed = true;
			const bucket = days.find(d => d[0] === day);
			if (bucket) {
				bucket[1]++;
				bucket[2] += Number(matched);
			} else days.push([day, 1, Number(matched)]);
		}
		if (changed) writeFileAtomicallySync(file, JSON.stringify({ revision, days }));
		if (!days.length) return;
		const trend = { recent: 0, prior: 0, matched: 0 };
		for (const [day, total, matched] of days) {
			if (day <= today - 7) trend.prior += total;
			else {
				trend.recent += total;
				trend.matched += matched;
			}
		}
		return trend;
	} catch {
		return null;
	}
}
