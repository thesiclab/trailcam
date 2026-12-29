import * as fs from "node:fs";
import { connect } from "node:net";
import * as path from "node:path";
import type { ExtensionUIContext } from "@thesiclab/trailcam-coding-agent";
import { isRecord } from "./api";
import type { Queue } from "./indicator";

type Select = NonNullable<ExtensionUIContext["selectLocal"]>;
type Notify = ExtensionUIContext["notify"];
type Door = (line: string, signal: AbortSignal) => Promise<unknown>;

const verb = /^gate-cancel q[0-9]{14}-[0-9a-f]{8}$/;
const maxAnswer = 64 * 1024;
const keep = "Keep waiting";
const unconfirmed = "Item 17: cancel not confirmed. Check /approvals before trying again.";

/**
 * The socket must belong to someone else, and every folder above it too, writable by its owner only, so neither this
 * terminal's user nor another local user can put a different listener at the configured path. (The socket itself
 * may be open to everyone: the adapter decides by the kernel-named uid.)
 */
export function trustedDoor(door: string) {
	const uid = process.getuid?.();
	let p = door;
	for (;;) {
		const s = fs.lstatSync(p);
		const ok = p === door ? s.isSocket() : s.isDirectory() && (s.mode & 0o022) === 0;
		if (!ok || s.uid === uid) throw new Error("Untrusted agent door path");
		const parent = path.dirname(p);
		if (parent === p) return;
		p = parent;
	}
}

/**
 * One cancel verb to the adapter's agent door, one JSON line back. The door is a Unix socket: the kernel names this
 * terminal's uid to the adapter, so a job identity under another uid cannot use it.
 */
export async function agentDoor(
	door: string,
	line: string,
	signal: AbortSignal,
	trust: (door: string) => void = trustedDoor,
): Promise<unknown> {
	if (!verb.test(line)) throw new Error("Unsupported door verb");
	trust(door);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
	deadline.throwIfAborted();
	const answer = Promise.withResolvers<Buffer>();
	const sock = connect({ path: door });
	const abort = () => sock.destroy(new Error("Door call aborted"));
	deadline.addEventListener("abort", abort, { once: true });
	const chunks: Buffer[] = [];
	let size = 0;
	sock.on("connect", () => sock.write(`${line}\n`));
	sock.on("data", (chunk: Buffer) => {
		const end = chunk.indexOf(0x0a);
		const part = end >= 0 ? chunk.subarray(0, end) : chunk;
		size += part.byteLength;
		if (size > maxAnswer) {
			sock.destroy(new Error("Oversize door answer"));
			return;
		}
		chunks.push(part);
		if (end >= 0) answer.resolve(Buffer.concat(chunks));
	});
	sock.on("error", answer.reject);
	sock.on("close", () => answer.reject(new Error("Door closed without an answer")));
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await answer.promise));
	} finally {
		deadline.removeEventListener("abort", abort);
		sock.destroy();
	}
}

type Outcome = "cancelled" | "already" | "refused";

/** Cancel one request; a reply that does not name this request with a boolean `already` is not a receipt. */
async function cancelOne(door: Door, id: string): Promise<Outcome> {
	const reply = await door(`gate-cancel ${id}`, AbortSignal.timeout(5000));
	if (isRecord(reply) && typeof reply.error === "string" && Object.keys(reply).length === 1) return "refused";
	if (
		!isRecord(reply) ||
		reply.v !== 1 ||
		reply.ok !== true ||
		reply.request !== id ||
		reply.state !== "refused" ||
		typeof reply.already !== "boolean"
	)
		throw new Error("Invalid cancel receipt");
	return reply.already ? "already" : "cancelled";
}

/**
 * Cancel one waiting request, or every request the operator was shown, after a local confirmation. A cancel only
 * ends requests (the requester sees them refused); it never approves anything, so no key is asked for. Each request
 * is cancelled by its own ID, so a request that arrives after the selector opened is never included. Nothing is
 * retried.
 */
export async function cancelRequests(
	select: Select,
	notify: Notify,
	door: Door | undefined,
	origin: string,
	queue: Queue | undefined,
	pick: { id?: string; named?: boolean; all?: boolean },
	signal: AbortSignal,
): Promise<void> {
	if (!queue || Date.now() / 1000 - queue.at > 60) {
		notify("Item 17: approval state unavailable. Nothing cancelled.", "warning");
		return;
	}
	const reviews = queue.reviews;
	const named = pick.named && pick.id ? reviews.find(r => r.id === pick.id) : undefined;
	if (pick.named && !named) {
		notify(`Item 17: ${pick.id} no longer waits. Nothing cancelled.`, "info");
		return;
	}
	if (!reviews.length) {
		notify("Item 17: nothing waits for approval.", "info");
		return;
	}
	if (!door) {
		notify(`Item 17: cancel from an enrolled device on the approval page: ${origin}/`, "info");
		return;
	}
	const one = pick.all ? undefined : (named ?? reviews.find(r => r.id === pick.id) ?? reviews[0]);
	const shown = reviews.map(r => r.id);
	// Request text is untrusted: it goes into descriptions, which the selector renders literally, never into labels.
	const allLabel = `Cancel the ${shown.length} shown`;
	const choices = [
		...(one ? [{ label: `Cancel ${one.id}`, description: `${one.who} · ${one.operation}` }] : []),
		...(!one || shown.length > 1
			? [{ label: allLabel, description: "Requests that arrive after this list are not included." }]
			: []),
		keep,
	];
	const picked = await select(
		"Item 17 · Cancel waiting approval\nThe requester sees it refused at once and may ask again. Nothing is approved.",
		choices,
		{ signal, hostOnly: true },
	);
	if (!picked || picked === keep || signal.aborted) return;
	const ids = picked === allLabel ? shown : one && picked === `Cancel ${one.id}` ? [one.id] : [];
	if (!ids.length) return;
	// After dispatch the adapter can commit even if the selector closes; each receipt has its own deadline.
	const counts = { cancelled: 0, already: 0, refused: 0 };
	try {
		for (const id of ids) counts[await cancelOne(door, id)]++;
	} catch {
		notify(unconfirmed, "warning");
		return;
	}
	if (ids.length === 1) {
		notify(
			counts.cancelled
				? `Item 17: cancelled ${ids[0]}.`
				: counts.already
					? `Item 17: ${ids[0]} no longer waits.`
					: `Item 17: ${ids[0]} could not be cancelled (approved, in delivery or expired).`,
			counts.refused ? "warning" : "info",
		);
		return;
	}
	const left = counts.already + counts.refused;
	notify(
		`Item 17: cancelled ${counts.cancelled} of ${ids.length}${left ? `; ${left} no longer waited or could not be cancelled` : ""}.`,
		"info",
	);
}
