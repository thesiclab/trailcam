import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { withFileLockSync } from "@thesiclab/trailcam-utils/file-lock";
import { writeFileAtomicallySync } from "../../utils/atomic-file";
import type { LearningInterval } from "./learning-slice";
import { type RecallObservation, recallBuckets } from "./recall-misses";
import { trustedDirectory } from "./trusted-path";

export const MAX_LEARNING_SPAN = 512;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;
const MAX_WORK = 2048;
const HASH_SIZE = 64;

export interface RangeRef extends LearningInterval {
	storeId: string;
	profileId: string;
	sessionId: string;
	branchId: string;
	locator: string;
	sourceId: string;
	revision: string;
	/** One authentication tag per admitted ordinal, including non-message entries. */
	proof: string;
}
export interface Work extends RangeRef {
	id: number;
	version: number;
	sent: number;
}
const invalidOutputFailures = {
	"invalid_output:content": true,
	"invalid_output:encoding": true,
	"invalid_output:finish_reason": true,
	"invalid_output:non_json": true,
	"invalid_output:request_hash": true,
	"invalid_output:response_state": true,
	"invalid_output:schema": true,
	"invalid_output:schema_version": true,
	"invalid_output:size": true,
} as const;
export type InvalidOutputFailure = keyof typeof invalidOutputFailures;

export type Failure =
	| InvalidOutputFailure
	| "invalid_source"
	| "message_too_large"
	| "provider_failure"
	| "invalid_output"
	| "consent_changed"
	| "conflict"
	| "unavailable"
	| "refused";
/** Where a run failed, kept with its failure so a failed row says why: `unavailable@route`. */
const failureStages = {
	consent: true,
	"source verification": true,
	"proposal.status": true,
	"proposal.approve": true,
	"proposal.cursors": true,
	queue: true,
	model: true,
	route: true,
	credential: true,
	"browse.list": true,
	"learning.remember": true,
	"proposal.prepare": true,
	context: true,
	prepare: true,
	wire: true,
	timeout: true,
	"dispatch claim": true,
	"dispatch re-verification": true,
	provider: true,
	preview: true,
	"proposal.record": true,
	"record re-verification": true,
} as const;
export type FailureStage = keyof typeof failureStages;
type FailureReason = Failure | `${Failure}@${FailureStage}`;
type State = "ready" | "attempted" | "failed" | "done" | "cancelled" | "quarantined";
/** A ready row with a reason keeps the bounds it was given: it never absorbs later captures. */
type Hold = "bounded" | "explicit_retry";
const holds: Record<Hold, true> = { bounded: true, explicit_retry: true };
const states: Record<State, true> = {
	ready: true,
	attempted: true,
	failed: true,
	done: true,
	cancelled: true,
	quarantined: true,
};
const failures: Record<Failure, true> = {
	...invalidOutputFailures,
	invalid_source: true,
	message_too_large: true,
	provider_failure: true,
	invalid_output: true,
	consent_changed: true,
	conflict: true,
	unavailable: true,
	refused: true,
};
function failureReason(reason: unknown): reason is FailureReason {
	if (typeof reason !== "string") return false;
	const at = reason.indexOf("@");
	return at < 0
		? Object.hasOwn(failures, reason)
		: Object.hasOwn(failures, reason.slice(0, at)) && Object.hasOwn(failureStages, reason.slice(at + 1));
}
const schema = {
	control:
		"CREATE TABLE control(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL, paused INTEGER NOT NULL, generation INTEGER NOT NULL) STRICT",
	work: "CREATE TABLE work(id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL DEFAULT 1, storeId TEXT NOT NULL,profileId TEXT NOT NULL,sessionId TEXT NOT NULL,branchId TEXT NOT NULL,locator TEXT NOT NULL,sourceId TEXT NOT NULL,revision TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,firstId TEXT NOT NULL,lastId TEXT NOT NULL,proof TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,sent INTEGER NOT NULL DEFAULT 0) STRICT",
};
const cols =
	"id,version,storeId,profileId,sessionId,branchId,locator,sourceId,revision,start,end,firstId,lastId,proof,sent";

export function validLearningId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER - 1): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function validRef(r: RangeRef): boolean {
	return (
		[r.storeId, r.profileId, r.sessionId, r.branchId, r.revision, r.firstId, r.lastId, r.sourceId].every(
			validLearningId,
		) &&
		typeof r.locator === "string" &&
		r.locator.length <= 4096 &&
		!/[\p{Cc}\p{Cf}]/u.test(r.locator) &&
		path.isAbsolute(r.locator) &&
		path.normalize(r.locator) === r.locator &&
		r.locator.endsWith(".jsonl") &&
		integer(r.start, 0) &&
		integer(r.end, r.start) &&
		r.end - r.start < MAX_LEARNING_SPAN &&
		(r.start !== r.end || r.firstId === r.lastId) &&
		typeof r.proof === "string" &&
		r.proof.length === (r.end - r.start + 1) * HASH_SIZE &&
		/^[0-9a-f]+$/.test(r.proof)
	);
}

/** SQLite is a bounded snapshot, not reopened by pathname (including for sidecars). The profile-private
 * queue lock orders each read/modify/publish across processes. A possibly transmitted row never returns to ready. */
export class LearningQueue {
	readonly #dir: string;
	readonly #file: string;
	readonly #seal: string;
	readonly #recall: string;
	readonly #identity: string;
	constructor(
		profileDir: string,
		readonly key: string,
	) {
		if (!trustedDirectory(profileDir)) throw new Error("unsafe_queue");
		this.#dir = path.join(profileDir, "essence-learning");
		fs.mkdirSync(this.#dir, { mode: 0o700, recursive: true });
		const dir = fs.lstatSync(this.#dir, { bigint: true });
		if (!dir.isDirectory() || dir.uid !== BigInt(process.getuid!()) || (dir.mode & 0o777n) !== 0o700n)
			throw new Error("unsafe_queue");
		this.#identity = `${dir.dev}:${dir.ino}`;
		this.#file = path.join(this.#dir, "queue.v2.sqlite");
		this.#recall = path.join(this.#dir, "recall-counts.v1.json");
		// Keep the latest seal and lock outside the replaceable queue directory.
		this.#seal = path.join(profileDir, "essence-learning.seal");
	}
	#checkLock() {
		const st = fs.lstatSync(`${this.#seal}.lock`, { throwIfNoEntry: false });
		if (st && (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600))
			throw new Error("unsafe_queue");
		return st;
	}
	#checkDirectory(): void {
		const dir = fs.lstatSync(this.#dir, { bigint: true });
		if (
			!trustedDirectory(this.#dir) ||
			`${dir.dev}:${dir.ino}` !== this.#identity ||
			dir.uid !== BigInt(process.getuid!()) ||
			(dir.mode & 0o777n) !== 0o700n
		)
			throw new Error("unsafe_queue");
	}
	#snapshot(): Buffer | undefined {
		const seal = fs.lstatSync(this.#seal, { throwIfNoEntry: false });
		if (fs.lstatSync(`${this.#seal}.quarantined`, { throwIfNoEntry: false })) throw new Error("unsafe_queue");
		const deadline = performance.now() + 500;
		let fd: number;
		try {
			fd = fs.openSync(this.#file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		} catch (err) {
			if (isEnoent(err) && !seal) return;
			throw err;
		}
		try {
			const before = fs.fstatSync(fd, { bigint: true });
			if (
				!before.isFile() ||
				before.nlink !== 1n ||
				before.uid !== BigInt(process.getuid!()) ||
				(before.mode & 0o777n) !== 0o600n ||
				before.size < 100n ||
				before.size > BigInt(MAX_QUEUE_BYTES)
			)
				throw new Error("unsafe_queue");
			const bytes = Buffer.allocUnsafe(Number(before.size));
			let offset = 0;
			while (offset < bytes.length) {
				if (performance.now() > deadline) throw new Error("unsafe_queue");
				const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
				if (!n) throw new Error("unsafe_queue");
				offset += n;
			}
			const after = fs.fstatSync(fd, { bigint: true });
			const named = fs.lstatSync(this.#file, { bigint: true });
			if (
				before.size !== after.size ||
				before.ctimeNs !== after.ctimeNs ||
				named.ino !== after.ino ||
				named.dev !== after.dev
			)
				throw new Error("unsafe_queue");
			// Serialized rollback-mode database only; never deserialize a WAL-mode or foreign format.
			if (bytes.toString("latin1", 0, 16) !== "SQLite format 3\0" || bytes[18] !== 1 || bytes[19] !== 1)
				throw new Error("unsafe_queue");
			const data = bytes.subarray(0, -32);
			const signature = new Bun.CryptoHasher("sha256", this.key).update(data).digest();
			const sealFd = fs.openSync(
				this.#seal,
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
			);
			try {
				const st = fs.fstatSync(sealFd);
				const head = Buffer.alloc(33);
				if (
					!seal ||
					!st.isFile() ||
					st.nlink !== 1 ||
					st.uid !== process.getuid?.() ||
					(st.mode & 0o777) !== 0o600 ||
					st.size !== 32 ||
					st.ino !== seal.ino ||
					st.dev !== seal.dev ||
					fs.readSync(sealFd, head, 0, head.length, 0) !== 32 ||
					!timingSafeEqual(signature, head.subarray(0, 32))
				)
					throw new Error("unsafe_queue");
			} finally {
				fs.closeSync(sealFd);
			}
			if (!timingSafeEqual(signature, bytes.subarray(-32))) throw new Error("unsafe_queue");
			return data;
		} finally {
			fs.closeSync(fd);
		}
	}
	#access<T>(fn: (db: Database) => T, afterPublish?: () => void): T {
		this.#checkDirectory();
		const priorLock = this.#checkLock();
		return withFileLockSync(
			this.#seal,
			() => {
				this.#checkDirectory();
				const lock = this.#checkLock();
				if (!lock || (priorLock && (priorLock.dev !== lock.dev || priorLock.ino !== lock.ino)))
					throw new Error("unsafe_queue");
				let bytes: Buffer | undefined;
				try {
					bytes = this.#snapshot();
				} catch (err) {
					// Freeze this queue in place. Never rename or remove a locator from untrusted work.
					this.#checkDirectory();
					writeFileAtomicallySync(`${this.#seal}.quarantined`, "Unsafe learning queue; no work was used.\n");
					throw err;
				}
				const db =
					typeof bytes === "undefined"
						? new Database(":memory:", { strict: true })
						: Database.deserialize(bytes, { strict: true });
				try {
					db.exec("PRAGMA trusted_schema=OFF");
					if (!bytes) db.exec(`${schema.control}; ${schema.work};`);
					else {
						const objects = db
							.query<{ name: string; type: string; sql: string }, []>(
								"SELECT name,type,sql FROM sqlite_schema WHERE name != 'sqlite_sequence' LIMIT 3",
							)
							.all();
						if (
							objects.length !== 2 ||
							new Set(objects.map(o => o.name)).size !== 2 ||
							!objects.every(
								o =>
									o.type === "table" &&
									Object.hasOwn(schema, o.name) &&
									schema[o.name as keyof typeof schema] === o.sql,
							)
						)
							throw new Error("invalid_queue_schema");
					}
					const control = db.query("SELECT * FROM control LIMIT 2").all();
					if (
						control.length > 1 ||
						control.some(
							c =>
								!isRecord(c) ||
								c.singleton !== 1 ||
								!validLearningId(c.revision) ||
								(c.paused !== 0 && c.paused !== 1) ||
								!integer(c.generation, 1),
						)
					)
						throw new Error("invalid_queue_control");
					const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM work").get();
					if (!count || !integer(count.n, 0, MAX_WORK)) throw new Error("queue_limit");
					const result = fn(db);
					if (db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n) {
						const snapshot = db.serialize();
						const signature = new Bun.CryptoHasher("sha256", this.key).update(snapshot).digest();
						if (snapshot.byteLength + signature.length > MAX_QUEUE_BYTES) throw new Error("queue_limit");
						this.#checkDirectory();
						writeFileAtomicallySync(this.#file, Buffer.concat([snapshot, signature]));
						// A crash between the two publishes is quarantined, not replayed.
						writeFileAtomicallySync(this.#seal, signature);
						for (const dir of [this.#dir, path.dirname(this.#seal)]) {
							const fd = fs.openSync(
								dir,
								fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY,
							);
							try {
								fs.fsyncSync(fd);
							} finally {
								fs.closeSync(fd);
							}
						}
						// The work is durable first: a crash can lose a count, never repeat a claim to recover it.
						afterPublish?.();
					}
					return result;
				} finally {
					db.close();
				}
			},
			{ retries: 4, retryDelayMs: 25 },
		);
	}
	bind(revision: string): void {
		if (!validLearningId(revision)) throw new Error("invalid_queue_control");
		this.#access(db => {
			db.run("DELETE FROM work WHERE revision != ?", [revision]);
			db.run(
				"INSERT INTO control VALUES(1,?,0,1) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision, generation=generation+1 WHERE revision != excluded.revision",
				[revision],
			);
		});
	}
	/** Under the profile lock, before a new destination is saved. Leave the original
	 * journal proofs and sent marks intact. No old ready row may drain on the new route. */
	holdForChoice(revision: string): void {
		this.#access(db => {
			if (!db.run("UPDATE control SET generation=generation+1 WHERE revision=?", [revision]).changes)
				throw new Error("consent_changed");
			db.run(
				"UPDATE work SET state='failed',reason='consent_changed',version=version+1 WHERE revision=? AND state='ready' AND sent=0",
				[revision],
			);
		});
	}
	captureGeneration(revision: string): number | undefined {
		return this.#access(
			db =>
				db
					.query<{ generation: number }, [string]>("SELECT generation FROM control WHERE revision=? AND paused=0")
					.get(revision)?.generation,
		);
	}
	active(revision: string): boolean {
		return this.captureGeneration(revision) !== undefined;
	}
	/** True only when the person paused this revision; an unknown revision is neither active nor paused. */
	paused(revision: string): boolean {
		return this.#access(db => db.query("SELECT 1 FROM control WHERE revision=? AND paused=1").get(revision) !== null);
	}
	#rows(db: Database, where: string, args: string[], limit = MAX_WORK): Work[] {
		const rows = db
			.query<Work & { state: State; reason: FailureReason | Hold | null }, string[]>(
				`SELECT ${cols},state,reason FROM work WHERE ${where} ORDER BY id LIMIT ${limit}`,
			)
			.all(...args);
		return rows.filter(w => {
			const valid =
				validRef(w) &&
				integer(w.id, 1) &&
				integer(w.version, 1) &&
				(w.sent === 0 || w.sent === 1) &&
				Object.hasOwn(states, w.state) &&
				(w.state === "failed"
					? failureReason(w.reason)
					: w.state === "ready"
						? w.reason === null || Object.hasOwn(holds, w.reason)
						: w.reason === null) &&
				(w.state !== "ready" || w.sent === 0) &&
				(w.state !== "attempted" || w.sent === 1);
			if (!valid && w.state !== "quarantined" && integer(w.id, 1))
				db.run("UPDATE work SET state='quarantined',reason=NULL WHERE id=?", [w.id]);
			return valid;
		});
	}
	enqueue(ref: RangeRef, idAt: (n: number) => string, generation?: number): void {
		if (!validRef(ref)) throw new Error("invalid_source");
		this.#access(db => {
			if (
				!db
					.query("SELECT 1 FROM control WHERE revision=? AND paused=0 AND (? IS NULL OR generation=?)")
					.get(ref.revision, generation ?? null, generation ?? null)
			)
				return;
			const rows = this.#rows(db, "revision=? AND storeId=? AND profileId=? AND sessionId=? AND branchId=?", [
				ref.revision,
				ref.storeId,
				ref.profileId,
				ref.sessionId,
				ref.branchId,
			]);
			const previous = rows.reduce<Work | undefined>((best, w) => (!best || w.end > best.end ? w : best), undefined);
			if (previous && previous.end >= ref.end) return;
			const start = previous ? Math.max(ref.start, previous.end + 1) : ref.start;
			const proof = ref.proof.slice((start - ref.start) * HASH_SIZE);
			if (
				previous &&
				start === previous.end + 1 &&
				ref.end - previous.start < MAX_LEARNING_SPAN &&
				ref.locator === previous.locator &&
				ref.sourceId === previous.sourceId
			) {
				const changed = db.run(
					"UPDATE work SET end=?,lastId=?,proof=?,version=version+1 WHERE id=? AND state='ready' AND reason IS NULL",
					[ref.end, ref.lastId, previous.proof + proof, previous.id],
				);
				if (changed.changes) return;
			}
			this.#insert(db, { ...ref, start, firstId: idAt(start), proof });
		});
	}
	/** Unlike forward-only capture, catch-up can fill gaps before retained work.
	 * Every retained interval is covered, regardless of its state or eligibility for retry. */
	enqueueCatchUp(ref: RangeRef, idAt: (n: number) => string): number {
		if (!validRef(ref)) throw new Error("invalid_source");
		return this.#access(db => {
			if (!db.query("SELECT 1 FROM control WHERE revision=? AND paused=0").get(ref.revision))
				throw new Error("Learning is no longer active; run catch-up again.");
			const covered = db
				.query<{ start: number; end: number }, [string, string, string, string, string, number, number]>(
					"SELECT start,end FROM work WHERE revision=? AND storeId=? AND profileId=? AND sessionId=? AND branchId=? AND start<=? AND end>=? ORDER BY start",
				)
				.all(ref.revision, ref.storeId, ref.profileId, ref.sessionId, ref.branchId, ref.end, ref.start);
			let start = ref.start;
			let inserted = 0;
			const insertThrough = (end: number) => {
				if (start > end) return;
				this.#insert(db, {
					...ref,
					start,
					end,
					firstId: idAt(start),
					lastId: idAt(end),
					proof: ref.proof.slice((start - ref.start) * HASH_SIZE, (end - ref.start + 1) * HASH_SIZE),
				});
				inserted++;
			};
			for (const row of covered) {
				if (!integer(row.start, 0) || !integer(row.end, row.start)) throw new Error("invalid_source");
				insertThrough(row.start - 1);
				start = Math.max(start, row.end + 1);
			}
			insertThrough(ref.end);
			return inserted;
		});
	}
	#insert(db: Database, ref: RangeRef, reason: Hold | null = null): void {
		if (
			!validRef(ref) ||
			(db.query<{ n: number }, []>("SELECT count(*) AS n FROM work").get()?.n ?? MAX_WORK) >= MAX_WORK
		)
			throw new Error("queue_limit");
		db.run(
			"INSERT INTO work(storeId,profileId,sessionId,branchId,locator,sourceId,revision,start,end,firstId,lastId,proof,state,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'ready',?)",
			[
				ref.storeId,
				ref.profileId,
				ref.sessionId,
				ref.branchId,
				ref.locator,
				ref.sourceId,
				ref.revision,
				ref.start,
				ref.end,
				ref.firstId,
				ref.lastId,
				ref.proof,
				reason,
			],
		);
	}
	next(revision: string): Work | null {
		return this.list(revision, "ready", 1)[0] ?? null;
	}
	list(revision: string, state: "ready" | "attempted" | "failed" = "ready", limit = MAX_WORK): Work[] {
		return this.#access(db => {
			// A malformed head must not hide a well-formed next row.
			return this.#rows(db, "revision=? AND state=?", [revision, state], limit === 1 ? MAX_WORK : limit).slice(
				0,
				limit,
			);
		});
	}
	/** Only an eligibility check may use these rows; structural validity is not journal proof. */
	quarantined(revision: string, storeId: string, profileId: string): Work[] {
		return this.#access(db =>
			this.#rows(
				db,
				"revision=? AND storeId=? AND profileId=? AND state='quarantined' AND reason IS NULL AND sent=0",
				[revision, storeId, profileId],
			),
		);
	}
	/** Done rows only mark how far a stream was captured: keep the furthest one, so a long session's
	 * learned ranges (each with its proof) do not fill the queue. Cancelled rows keep their sent marks. */
	#prune(db: Database): void {
		db.run(
			"DELETE FROM work WHERE state='done' AND EXISTS(SELECT 1 FROM work o WHERE o.revision=work.revision AND o.storeId=work.storeId AND o.profileId=work.profileId AND o.sessionId=work.sessionId AND o.branchId=work.branchId AND (o.end>work.end OR (o.end=work.end AND o.id>work.id)))",
		);
	}
	split(work: Work, intervals: readonly LearningInterval[]): void {
		this.#access(db => {
			if (!this.#transition(db, work, "ready", "done")) return;
			let end = work.start - 1;
			for (const i of intervals) {
				if (i.start <= end || i.end > work.end || i.end < i.start) throw new Error("invalid_source");
				end = i.end;
				this.#insert(
					db,
					{
						...work,
						...i,
						proof: work.proof.slice((i.start - work.start) * HASH_SIZE, (i.end - work.start + 1) * HASH_SIZE),
					},
					"bounded",
				);
			}
			this.#prune(db);
		});
	}
	#transition(db: Database, w: Work, from: State, to: State, reason: FailureReason | Hold | null = null): boolean {
		return (
			db.run(
				"UPDATE work SET state=?,reason=?,version=version+1,sent=CASE WHEN ?='attempted' THEN 1 ELSE sent END WHERE id=? AND version=? AND revision=? AND state=? AND sent=? AND storeId=? AND profileId=? AND sessionId=? AND branchId=? AND locator=? AND sourceId=? AND start=? AND end=? AND firstId=? AND lastId=? AND proof=? AND (state!='quarantined' OR reason IS NULL) AND EXISTS(SELECT 1 FROM control WHERE revision=? AND paused=0)",
				[
					to,
					reason,
					to,
					w.id,
					w.version,
					w.revision,
					from,
					w.sent,
					w.storeId,
					w.profileId,
					w.sessionId,
					w.branchId,
					w.locator,
					w.sourceId,
					w.start,
					w.end,
					w.firstId,
					w.lastId,
					w.proof,
					w.revision,
				],
			).changes === 1
		);
	}
	/** Count only on the durable claim: a preview, stale worker or retry cannot add another observation. */
	#claim(w: Work, state: "done" | "attempted", misses?: readonly RecallObservation[]): boolean {
		return this.#access(
			db => {
				if (!this.#transition(db, w, "ready", state)) return false;
				if (state === "done") this.#prune(db);
				return true;
			},
			misses?.length ? () => recallBuckets(this.#recall, w.revision, misses) : undefined,
		);
	}
	attempt(w: Work, misses?: readonly RecallObservation[]): Work | undefined {
		return this.#claim(w, "attempted", misses) ? { ...w, sent: 1, version: w.version + 1 } : undefined;
	}
	finishCorrections(w: Work, misses: readonly RecallObservation[]): boolean {
		return this.#claim(w, "done", misses);
	}
	recallTrend(revision: string) {
		return this.#access(db => {
			if (db.query("SELECT 1 FROM control WHERE revision=?").get(revision))
				return recallBuckets(this.#recall, revision);
		});
	}
	current(w: Work, state: "attempted" | "failed" | "ready" | "quarantined" = "attempted"): boolean {
		return this.#access(
			db =>
				!!db
					.query(
						"SELECT 1 FROM work JOIN control ON control.revision=work.revision WHERE id=? AND version=? AND work.revision=? AND state=? AND sent=? AND storeId=? AND profileId=? AND sessionId=? AND branchId=? AND locator=? AND sourceId=? AND start=? AND end=? AND firstId=? AND lastId=? AND proof=? AND (state!='quarantined' OR reason IS NULL) AND paused=0",
					)
					.get(
						w.id,
						w.version,
						w.revision,
						state,
						w.sent,
						w.storeId,
						w.profileId,
						w.sessionId,
						w.branchId,
						w.locator,
						w.sourceId,
						w.start,
						w.end,
						w.firstId,
						w.lastId,
						w.proof,
					),
		);
	}
	/** A failure keeps the stage it happened in, when known; an invalid source is quarantined instead. */
	finish(w: Work, from: "ready" | "attempted" | "failed", reason?: Failure, stage?: FailureStage): boolean {
		return this.#access(db => {
			const done = this.#transition(
				db,
				w,
				from,
				reason === "invalid_source" ? "quarantined" : reason ? "failed" : "done",
				reason === "invalid_source" || !reason ? null : stage ? `${reason}@${stage}` : reason,
			);
			if (done && !reason) this.#prune(db);
			return done;
		});
	}
	pause(revision: string, paused: boolean): void {
		this.#access(db => {
			db.run("UPDATE control SET paused=?, generation=generation+1 WHERE revision=?", [Number(paused), revision]);
			if (paused)
				db.run(
					"UPDATE work SET version=version+1 WHERE revision=? AND (state IN ('ready','attempted') OR (state='quarantined' AND sent=0))",
					[revision],
				);
		});
	}
	cancel(revision: string): number {
		return this.#access(
			db =>
				db.run(
					"UPDATE work SET state='cancelled',reason=NULL,version=version+1 WHERE revision=? AND (state IN ('ready','attempted','failed') OR (state='quarantined' AND sent=0))",
					[revision],
				).changes,
		);
	}
	/** A caller retrying a quarantine must have just re-proved this exact row against its journal. */
	retry(w: Work, from: "failed" | "quarantined" = "failed"): boolean {
		return w.sent === 0 && this.#access(db => this.#transition(db, w, from, "ready", "explicit_retry"));
	}
	counts(revision: string): { state: string; reason: string | null; count: number }[] {
		return this.#access(db =>
			db
				.query<{ state: string; reason: string | null; count: number }, [string]>(
					"SELECT state,reason,count(*) AS count FROM work WHERE revision=? GROUP BY state,reason",
				)
				.all(revision)
				.map(r =>
					Object.hasOwn(states, r.state) &&
					(r.reason === null || failureReason(r.reason) || Object.hasOwn(holds, r.reason))
						? r
						: { state: "invalid_queue", reason: null, count: r.count },
				),
		);
	}
}
