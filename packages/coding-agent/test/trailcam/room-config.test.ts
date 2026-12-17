import * as fs from "node:fs/promises";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadRoomConfig, setupRoomConfig } from "../../src/trailcam/room/config";

const outbound = "r".repeat(64);

test("pairing setup preserves tokens and requires separate credentials", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await expect(loadRoomConfig(file)).rejects.toThrow("Run /room setup");
	await setupRoomConfig(file);
	const config = await Bun.file(file).json();
	await setupRoomConfig(file);
	expect(await Bun.file(file).json()).toEqual(config);
	await fs.writeFile(file, JSON.stringify({ ...config, peer: { ...config.peer, token: config.inboundToken } }));
	await expect(loadRoomConfig(file)).rejects.toThrow("Set two different bearer tokens");
	const paired = { ...config, peer: { ...config.peer, token: outbound } };
	await fs.writeFile(file, JSON.stringify(paired));
	await expect(loadRoomConfig(file)).rejects.toThrow("trustedLoopback");
	await fs.writeFile(file, JSON.stringify({ ...paired, trustedLoopback: true }));
	expect((await loadRoomConfig(file)).peer.url).toBe("http://127.0.0.1:9900/");
});

test("a private HTTPS peer still needs explicit trust for the reverse HTTP listener", async () => {
	using tmp = TempDir.createSync("trailcam-room-trust-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	const config = await Bun.file(file).json();
	config.peer = { url: "https://hermes.example.test/", token: outbound };
	for (const trustedLoopback of [undefined, "true", false]) {
		await fs.writeFile(file, JSON.stringify({ ...config, trustedLoopback }));
		await expect(loadRoomConfig(file)).rejects.toThrow("trustedLoopback");
	}
	await fs.writeFile(file, JSON.stringify({ ...config, trustedLoopback: true }));
	expect((await loadRoomConfig(file)).peer.url).toBe(config.peer.url);
});

test.skipIf(process.platform === "win32")("pairing refuses credentials readable by other users", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	const config = await Bun.file(file).json();
	await fs.writeFile(file, JSON.stringify({ ...config, peer: { ...config.peer, token: outbound } }));
	await fs.chmod(file, 0o644);
	await expect(loadRoomConfig(file)).rejects.toThrow("owner-only");
});

test("invalid URLs and aliases do not echo pasted pairing credentials", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	const config = await Bun.file(file).json();
	await fs.writeFile(
		file,
		JSON.stringify({ ...config, peerAlias: "both", peer: { ...config.peer, token: outbound } }),
	);
	await expect(loadRoomConfig(file)).rejects.toThrow("'both' is reserved");
	await fs.writeFile(
		file,
		JSON.stringify({ ...config, peer: { url: `http://example.test/${outbound}`, token: outbound } }),
	);
	await expect(loadRoomConfig(file)).rejects.toThrow(
		/^peer\.url must be a numeric loopback HTTP or a private HTTPS A2A endpoint, without credentials, query or fragment\.$/,
	);
});
