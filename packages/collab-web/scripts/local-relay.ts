/**
 * Offline stand-in for the public collab relay (`wss://my.trailcam.sh`).
 *
 * Speaks the exact relay contract the real clients expect:
 * - `GET /r/<roomId>?role=host|guest` upgrades to a WebSocket.
 * - A host sends `Authorization: Bearer <host secret>`; without one the relay answers 400.
 *   The same secret replaces the old connection; a different one is closed with 4009.
 * - A guest joining a missing room is rejected with close 4004.
 * - Host binary frames: envelope peerId 0 broadcasts to every guest, peerId N
 *   targets that guest only — forwarded unchanged either way.
 * - Guest binary frames: the first 4 envelope bytes are rewritten to the
 *   sender's peerId, then forwarded to the host.
 * - TEXT control to the host: `{"t":"peer-joined","peer":N}` / `{"t":"peer-left","peer":N}`.
 * - Host disconnect: TEXT `{"t":"room-closed"}` to every guest, then close 4001
 *   and the room is garbage-collected.
 *
 * The relay never sees plaintext: payloads stay sealed end to end.
 */
import { rewriteEnvelopePeer, unpackEnvelope } from "../src/lib/link";

const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})$/;

const HOST_AUTH_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

const DEFAULT_PORT = 7466;

interface SocketData {
	roomId: string;
	role: "host" | "guest";
	/** Assigned on open for guests; the host stays 0. */
	peerId: number;
	/** Hash of the host's secret; empty for guests. */
	secretHash: string;
}

type RelaySocket = Bun.ServerWebSocket<SocketData>;

interface Room {
	host: RelaySocket;
	guests: Map<number, RelaySocket>;
	nextPeerId: number;
}

export interface LocalRelay {
	/** ws://localhost:<port> — append `/r/<roomId>?role=…` to connect. */
	url: string;
	/** Closes every room and stops the server. Idempotent. */
	stop(): void;
}

export function startLocalRelay(port = 0): LocalRelay {
	const rooms = new Map<string, Room>();
	/** Room id to its host's secret hash, kept until the relay stops. */
	const owners = new Map<string, string>();

	const server = Bun.serve({
		port,
		fetch(req, srv): Response | undefined {
			const url = new URL(req.url);
			const match = ROOM_PATH_RE.exec(url.pathname);
			const role = url.searchParams.get("role");
			if (!match || (role !== "host" && role !== "guest")) {
				return new Response("not found", { status: 404 });
			}
			const secret = HOST_AUTH_RE.exec(req.headers.get("Authorization") ?? "")?.[1];
			if (role === "host" && !secret) return new Response("a host secret is required", { status: 400 });
			const secretHash = role === "host" ? Bun.SHA256.hash(secret!, "hex") : "";
			const data: SocketData = { roomId: match[1]!, role, peerId: 0, secretHash };
			if (srv.upgrade(req, { data })) return undefined;
			return new Response("websocket upgrade required", { status: 426 });
		},
		websocket: {
			open(ws: RelaySocket): void {
				const { roomId, role, secretHash } = ws.data;
				if (role === "host") {
					if ((owners.get(roomId) ?? secretHash) !== secretHash) {
						ws.close(4009, "a host is already connected for this room");
						return;
					}
					owners.set(roomId, secretHash);
					const old = rooms.get(roomId);
					if (old) {
						closeGuests(old);
						old.host.close(4009, "replaced by a newer connection of this host");
					}
					rooms.set(roomId, { host: ws, guests: new Map(), nextPeerId: 1 });
					return;
				}
				const room = rooms.get(roomId);
				if (!room) {
					ws.close(4004, "no such room");
					return;
				}
				const peerId = room.nextPeerId++;
				ws.data.peerId = peerId;
				room.guests.set(peerId, ws);
				room.host.send(JSON.stringify({ t: "peer-joined", peer: peerId }));
			},
			message(ws: RelaySocket, message: string | Buffer): void {
				if (typeof message === "string") return; // clients never send TEXT
				const room = rooms.get(ws.data.roomId);
				if (!room) return;
				if (ws.data.role === "host") {
					const envelope = unpackEnvelope(message);
					if (!envelope) return;
					if (envelope.peerId === 0) {
						for (const guest of room.guests.values()) guest.send(message);
					} else {
						room.guests.get(envelope.peerId)?.send(message);
					}
					return;
				}
				if (message.byteLength < 4) return;
				rewriteEnvelopePeer(message, ws.data.peerId);
				room.host.send(message);
			},
			close(ws: RelaySocket): void {
				const { roomId, role, peerId } = ws.data;
				const room = rooms.get(roomId);
				if (!room) return;
				if (role === "host") {
					// Rejected or replaced host: the live room is not ours to tear down.
					if (room.host !== ws) return;
					rooms.delete(roomId);
					closeGuests(room);
					room.guests.clear();
					return;
				}
				if (room.guests.delete(peerId)) {
					room.host.send(JSON.stringify({ t: "peer-left", peer: peerId }));
				}
			},
		},
	});

	return {
		url: `ws://localhost:${server.port}`,
		stop(): void {
			for (const room of rooms.values()) {
				closeGuests(room);
				room.host.close(1001, "relay shutting down");
			}
			rooms.clear();
			server.stop(true);
		},
	};
}
/** Tells every guest of `room` it closed, then closes their sockets. */
function closeGuests(room: Room): void {
	const closure = JSON.stringify({ t: "room-closed" });
	for (const guest of room.guests.values()) {
		guest.send(closure);
		guest.close(4001, "room closed");
	}
}

/** The `--port N` / `--port=N` flag (default 7466); exits with `<script>: invalid --port` when out of range. */
export function parsePortFlag(argv: readonly string[], script: string, minPort: number): number {
	let raw: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--port") raw = argv[i + 1];
		else if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
	}
	if (raw === undefined) return DEFAULT_PORT;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < minPort || port > 65_535) {
		console.error(`${script}: invalid --port ${raw}`);
		process.exit(1);
	}
	return port;
}

if (import.meta.main) {
	const relay = startLocalRelay(parsePortFlag(Bun.argv.slice(2), "local-relay", 0));
	let stopping = false;
	const shutdown = (): void => {
		if (stopping) return;
		stopping = true;
		relay.stop();
		process.exit(0);
	};
	console.log(`local collab relay listening on ${relay.url}`);
	console.log("connect with /r/<roomId>?role=host|guest; Ctrl+C stops the relay");
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
