import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEexist, isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { roomDoorEndpoint, type RoomPeer } from "./transport";

export interface RoomConfig {
	localAlias: string;
	peerAlias: string;
	listenPort: number;
	inboundTokenSha256: string;
	peer: RoomPeer;
}

export const roomConfigPath = () => path.join(getAgentDir(), "room.json");
const aliasPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export async function setupRoomConfig(file: string): Promise<boolean> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const config = {
		trustedLoopback: false,
		localAlias: "local",
		peerAlias: "hermes",
		listenPort: 8766,
		inboundTokenSha256: "",
		peer: { url: "http://127.0.0.1:15181/hermes-room/a2a" },
	};
	try {
		await fs.writeFile(file, `${JSON.stringify(config, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
		return true;
	} catch (error) {
		if (isEexist(error)) return false;
		throw error;
	}
}

export class RoomConfigError extends Error {}

export async function loadRoomConfig(file: string): Promise<RoomConfig> {
	let data: unknown;
	try {
		const handle = await fs.open(
			file,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
				throw new RoomConfigError("room.json must be a regular, owner-only file (mode 0600).");
			}
			if (stat.size > 8192) throw new RoomConfigError("room.json is too large.");
			try {
				data = JSON.parse(await handle.readFile("utf8"));
			} catch {
				throw new RoomConfigError("Cannot read room.json as JSON. Check its syntax in a private editor.");
			}
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof RoomConfigError) throw error;
		throw new RoomConfigError(
			isEnoent(error) ? "No room pairing. Run /room setup first." : "Cannot open your private room.json file.",
		);
	}
	if (!isRecord(data) || !isRecord(data.peer)) throw new RoomConfigError("Invalid room.json. See trailcam://room.md.");
	const { localAlias, peerAlias, listenPort, inboundTokenSha256, peer } = data;
	if ("inboundToken" in data || "token" in peer) {
		throw new RoomConfigError("Room configuration must not contain plaintext bearer tokens. See trailcam://room.md.");
	}
	if (
		typeof localAlias !== "string" ||
		!aliasPattern.test(localAlias) ||
		typeof peerAlias !== "string" ||
		!aliasPattern.test(peerAlias) ||
		localAlias === peerAlias ||
		localAlias === "both" ||
		peerAlias === "both"
	) {
		throw new RoomConfigError(
			"Choose distinct lowercase aliases (letters, numbers, hyphens or underscores); 'both' is reserved.",
		);
	}
	if (typeof listenPort !== "number" || !Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
		throw new RoomConfigError("listenPort must be between 1024 and 65535.");
	}
	if (typeof inboundTokenSha256 !== "string" || !digestPattern.test(inboundTokenSha256)) {
		throw new RoomConfigError("Set inboundTokenSha256 to the lowercase SHA-256 digest of the inbound bearer.");
	}
	const url = typeof peer.url === "string" ? roomDoorEndpoint(peer.url) : undefined;
	if (!url) {
		throw new RoomConfigError("peer.url must be a numeric loopback HTTP Item 17 room door (/hermes-room/a2a).");
	}
	// Stock Hermes calls our loopback HTTP listener in reverse.
	if (data.trustedLoopback !== true) {
		throw new RoomConfigError(
			"Room off: loopback HTTP does not authenticate the listening process. Set trustedLoopback to true only on trusted hosts. See trailcam://room.md.",
		);
	}
	return { localAlias, peerAlias, listenPort, inboundTokenSha256, peer: { url: url.href } };
}
