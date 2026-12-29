import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UserMessage } from "@thesiclab/trailcam-ai";
import type { SessionEntry, SessionHeader, SessionMessageEntry } from "../../src/session/session-entries";
import type { ReadonlySessionManager } from "../../src/session/session-manager";
import { serializeTitleSlot } from "../../src/session/session-title-slot";
import { JournalLimitError, readLearningRange, SessionFloor } from "../../src/trailcam/essence/learning-journal";
import { LearningQueue, type Work } from "../../src/trailcam/essence/learning-queue";
import { type LearningMessage, learningSlices } from "../../src/trailcam/essence/learning-slice";

const revision = "journal-test";
const key = "f".repeat(64);
const timestamp = new Date(0).toISOString();
const MiB = 1024 * 1024;
let root: string;

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tc-learning-journal-")));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function record(entry: SessionEntry | SessionHeader): string {
	return JSON.stringify(entry) + "\n";
}

function journal() {
	const locator = path.join(root, "session.jsonl");
	const header: SessionHeader = { type: "session", id: "session", version: 3, cwd: root, timestamp };
	const prefix = serializeTitleSlot({ updatedAt: timestamp }) + record(header);
	fs.writeFileSync(locator, prefix, { mode: 0o600 });
	const entries: SessionEntry[] = [];
	const manager = {
		getSessionFile: () => locator,
		getHeader: () => header,
		getSessionId: () => header.id,
		getEntries: () => entries,
		getBranch: () => entries,
	} as ReadonlySessionManager;
	const queue = new LearningQueue(root, key);
	queue.bind(revision);
	return {
		locator,
		prefix,
		entries,
		queue,
		floor: () => new SessionFloor(manager, queue.captureGeneration(revision)),
		capture: (floor: SessionFloor) => floor.capture(manager, queue, "store", "profile", revision, key),
		append<T extends SessionEntry>(entry: T): T {
			fs.appendFileSync(locator, record(entry));
			entries.push(entry);
			return entry;
		},
	};
}

function user(
	id: string,
	parentId: string | null,
	content: string,
	fields?: Partial<UserMessage>,
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", attribution: "user", timestamp: 0, content, ...fields },
	};
}

function result(id: string, parentId: string, text: string): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 0,
		},
	};
}

function read(w: Work, signal = new AbortController().signal): Promise<SessionEntry[]> {
	return readLearningRange(w, key, signal);
}

// The released proof authenticates one visible projection (or null) per absolute branch ordinal.
function legacyTag(w: Work, ordinal: number, entry: SessionEntry, projection: LearningMessage | null): string {
	return new Bun.CryptoHasher("sha256", key)
		.update(
			JSON.stringify([
				w.revision,
				w.storeId,
				w.profileId,
				w.sessionId,
				w.branchId,
				w.locator,
				w.sourceId,
				ordinal,
				entry.id,
				entry.parentId,
				projection,
			]),
		)
		.digest("hex");
}

test("capture and legacy proof replay admit a large tool-heavy journal and its split ranges after growth", async () => {
	const j = journal();
	j.append(user("baseline", null, "Not captured"));
	const floor = j.floor();
	const first = { role: "user", text: "Visible café 😀\nquoted" } as const;
	const last = { role: "user", text: "Keep this decision" } as const;
	j.append(user("first", "baseline", "Hidden expanded paste", { richText: [first.text] }));
	const output = "status: all checks passed\n".repeat(25_000);
	let tail = "first";
	for (let i = 0; i < 28; i++) tail = j.append(result(`output-${i}`, tail, output)).id;
	j.append(user("last", tail, last.text));
	expect(fs.statSync(j.locator).size).toBeGreaterThan(16 * MiB);
	j.capture(floor);
	const [w] = j.queue.list(revision);
	expect([w.start, w.end, w.firstId, w.lastId]).toEqual([1, 30, "first", "last"]);
	const proof = j.entries
		.slice(w.start, w.end + 1)
		.map((entry, i) => legacyTag(w, i + w.start, entry, i === 0 ? first : i === w.end - w.start ? last : null))
		.join("");
	expect(w.proof).toBe(proof);
	const originals = await read({ ...w, proof });
	expect([...learningSlices(originals, w.start, w.end)]).toEqual([
		{ start: w.start, end: w.end, firstId: "first", lastId: "last", messages: [first, last] },
	]);
	const toolOrdinal = originals[w.start + 1];
	expect(toolOrdinal).toMatchObject({ id: "output-0", message: { role: "toolResult", content: [] } });

	j.queue.split(w, [
		{ start: w.start, end: w.start, firstId: "first", lastId: "first" },
		{ start: w.start + 1, end: w.end, firstId: "output-0", lastId: "last" },
	]);
	j.append(result("late-output", "last", output));
	j.append(user("current", "late-output", "New conversation"));
	j.capture(floor);
	const pending = j.queue.list(revision);
	expect(pending.map(({ firstId, lastId }) => [firstId, lastId])).toEqual([
		["first", "first"],
		["output-0", "last"],
		["current", "current"],
	]);
	for (const [i, work] of pending.entries()) {
		const entries = await read(work);
		const [slice] = learningSlices(entries, work.start, work.end);
		expect(slice).toMatchObject({ messages: [[first], [last], [{ role: "user", text: "New conversation" }]][i] });
	}
});

test("full record and snapshot limits are distinguished from integrity failures", async () => {
	const j = journal();
	const floor = j.floor();
	j.append(user("first", null, "Learn this"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	const overhead = Buffer.byteLength(record(result("exact", "first", ""))) - 1;
	j.append(result("exact", "first", "x".repeat(2 * MiB - overhead)));
	expect((await read(w))[w.start].id).toBe("first");
	j.append(result("oversized", "exact", "x".repeat(2 * MiB)));
	const oversized = read(w);
	await expect(oversized).rejects.toBeInstanceOf(JournalLimitError);
	await expect(oversized).rejects.toMatchObject({ code: "record_bytes" });
});

test("replay accepts messages with and without the person's own words marked, and rejects a malformed mark", async () => {
	const j = journal();
	const floor = j.floor();
	j.append(user("old", null, "Typed in an older version"));
	j.append(user("command", "old", "COMMAND PROMPT", { typed: "in two parts" }));
	j.append(user("repeat", "command", "Check the oven", { typed: "" }));
	j.append(user("last", "repeat", "Keep this decision"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	const [slice] = learningSlices(await read(w), w.start, w.end);
	expect(slice).toMatchObject({
		messages: ["Typed in an older version", "in two parts", "Keep this decision"].map(text => ({
			role: "user",
			text,
		})),
	});
	j.append(user("bad", "last", "x", { typed: 1 as unknown as string }));
	await expect(read(w)).rejects.toThrow("invalid_source");
});

test("capture and replay keep working past 32,768 entries, reading only what was appended", async () => {
	const j = journal();
	const floor = j.floor();
	j.append(user("first", null, "Learn this"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	let parentId = "first";
	let records = "";
	for (let i = 1; i < 40_000; i++) {
		const id = `entry-${i}`;
		const entry: SessionEntry = { type: "custom", customType: "marker", id, parentId, timestamp };
		j.entries.push(entry);
		records += record(entry);
		parentId = id;
	}
	fs.appendFileSync(j.locator, records);
	expect((await read(w))[w.start].id).toBe("first");
	j.append(user("later", parentId, "Later decision"));
	j.capture(floor);
	const later = j.queue.list(revision).at(-1)!;
	expect([later.start, later.firstId]).toEqual([40_000, "later"]);
	expect((await read(later))[later.end].id).toBe("later");
	expect((await read(w))[w.start].id).toBe("first");
});

test("a reused journal index still catches a rewrite, a truncation or a replaced last record", async () => {
	const j = journal();
	const floor = j.floor();
	const a = j.append(user("first", null, "Original decision"));
	const tool = j.append(result("tool", a.id, "Output that is never sent"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	expect((await read(w))[w.start].id).toBe("first");
	const original = fs.readFileSync(j.locator);
	// Same length, same last record: the range itself is re-read and its proof checked.
	fs.writeFileSync(j.locator, original.toString().replace("Original decision", "Modified decision"));
	await expect(read(w)).rejects.toThrow("invalid_source");
	fs.writeFileSync(j.locator, original);
	expect((await read(w))[w.start].id).toBe("first");
	// The last indexed record changed: the whole journal is scanned again and the dangling parent is found.
	fs.writeFileSync(
		j.locator,
		original.toString().replace(record(tool), record({ ...tool, parentId: "gone" }).replace("never", "NEVER")),
	);
	await expect(read(w)).rejects.toThrow("invalid_source");
	fs.writeFileSync(j.locator, original);
	expect((await read(w))[w.start].id).toBe("first");
	fs.truncateSync(j.locator, original.length - 10);
	await expect(read(w)).rejects.toThrow("invalid_source");
});

test("replay rejects changed visible text and non-visible ordinals, and honors the replayed active leaf", async () => {
	const j = journal();
	const floor = j.floor();
	const a = j.append(user("first", null, "Original decision"));
	const tool = j.append(result("tool", a.id, "This output is never sent"));
	const b = j.append(user("last", tool.id, "Second decision"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	const rewrite = (...entries: SessionEntry[]) => fs.writeFileSync(j.locator, j.prefix + entries.map(record).join(""));

	rewrite(user(a.id, null, "Modified decision"), tool, b);
	await expect(read(w)).rejects.toThrow("invalid_source");
	rewrite(a, { ...tool, id: "changed" }, { ...b, parentId: "changed" });
	await expect(read(w)).rejects.toThrow("invalid_source");

	rewrite(a, tool, b);
	const invalidToolTag = w.proof.slice(0, 64) + (w.proof[64] === "0" ? "1" : "0") + w.proof.slice(65);
	await expect(read({ ...w, proof: invalidToolTag })).rejects.toThrow("invalid_source");
	const fork = j.append({ ...user("sibling", a.id, "Other branch"), activeLeafId: b.id });
	expect((await read(w))[w.end].id).toBe(b.id);
	j.append(user("new-leaf", fork.id, "Now on the other branch"));
	await expect(read(w)).rejects.toThrow("invalid_source");
});

test("older ranges still reject malformed trailing records and an unsafe or replaced source", async () => {
	const j = journal();
	const floor = j.floor();
	j.append(user("first", null, "Learn this"));
	j.capture(floor);
	const [w] = j.queue.list(revision);
	const size = fs.statSync(j.locator).size;
	fs.appendFileSync(j.locator, record(result("dangling", "nonexistent", "No such parent")));
	await expect(read(w)).rejects.toThrow("invalid_source");
	fs.truncateSync(j.locator, size);
	const invalidUtf8 = Buffer.from(record(result("bad-utf8", "first", "OUTPUT")));
	invalidUtf8[invalidUtf8.indexOf("OUTPUT")] = 0xff;
	fs.appendFileSync(j.locator, invalidUtf8);
	await expect(read(w)).rejects.toThrow();
	fs.truncateSync(j.locator, size);

	const alias = path.join(root, "alias.jsonl");
	fs.linkSync(j.locator, alias);
	await expect(read(w)).rejects.toThrow("invalid_source");
	fs.unlinkSync(alias);
	fs.chmodSync(j.locator, 0o660);
	await expect(read(w)).rejects.toThrow("invalid_source");
	fs.chmodSync(j.locator, 0o600);
	await expect(read(w, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });

	fs.renameSync(j.locator, alias);
	fs.symlinkSync(alias, j.locator);
	await expect(read(w)).rejects.toThrow();
	fs.unlinkSync(j.locator);
	fs.copyFileSync(alias, j.locator);
	await expect(read(w)).rejects.toThrow("invalid_source");
});
