import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEexist, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { RoomPeer } from "./transport";

export interface RoomConfig {
	localAlias: string;
	peerAlias: string;
	listenPort: number;
	inboundToken: string;
	peer: RoomPeer;
}

export const roomConfigPath = () => path.join(getAgentDir(), "room.json");
const aliasPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const tokenPattern = /^[A-Za-z0-9_-]{32,256}$/;

export async function setupRoomConfig(file: string): Promise<boolean> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const config = {
		trustedLoopback: false,
		localAlias: "local",
		peerAlias: "hermes",
		listenPort: 8766,
		inboundToken: randomBytes(32).toString("hex"),
		peer: { url: "http://127.0.0.1:9900", token: "" },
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
	const { localAlias, peerAlias, listenPort, inboundToken, peer } = data;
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
	if (
		typeof inboundToken !== "string" ||
		!tokenPattern.test(inboundToken) ||
		typeof peer.token !== "string" ||
		!tokenPattern.test(peer.token) ||
		inboundToken === peer.token
	) {
		throw new RoomConfigError(
			"Set two different bearer tokens (32–256 letters, numbers, hyphens or underscores) in room.json.",
		);
	}
	let url: URL | undefined;
	try {
		if (typeof peer.url === "string") url = new URL(peer.url);
	} catch {
		// Never print a URL supplied in the config (it may accidentally contain a secret).
	}
	if (
		!url ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.href.includes(inboundToken) ||
		url.href.includes(peer.token) ||
		(url.protocol !== "https:" && (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)))
	) {
		throw new RoomConfigError(
			"peer.url must be a numeric loopback HTTP or a private HTTPS A2A endpoint, without credentials, query or fragment.",
		);
	}
	// Even with an HTTPS peer, stock Hermes calls our loopback HTTP listener in reverse.
	if (data.trustedLoopback !== true) {
		throw new RoomConfigError(
			"Room off: loopback HTTP does not authenticate the listening process. Set trustedLoopback to true only on trusted hosts. See trailcam://room.md.",
		);
	}
	return { localAlias, peerAlias, listenPort, inboundToken, peer: { url: url.href, token: peer.token } };
}
