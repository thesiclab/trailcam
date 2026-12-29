import * as fs from "node:fs/promises";
import { expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { loadRoomConfig, setupRoomConfig } from "../../src/trailcam/room/config";

const digest = "a".repeat(64);

test("setup preserves operator changes and requires a digest and explicit loopback trust", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await expect(loadRoomConfig(file)).rejects.toThrow("Run /room setup");
	await setupRoomConfig(file);
	const config = await Bun.file(file).json();
	await expect(loadRoomConfig(file)).rejects.toThrow("inboundTokenSha256");
	const paired = { ...config, inboundTokenSha256: digest };
	await fs.writeFile(file, JSON.stringify(paired));
	await setupRoomConfig(file);
	await expect(loadRoomConfig(file)).rejects.toThrow("trustedLoopback");
	await fs.writeFile(file, JSON.stringify({ ...paired, trustedLoopback: true }));
	expect((await loadRoomConfig(file)).peer.url).toBe("http://127.0.0.1:15181/hermes-room/a2a");
});

test("rejects either legacy plaintext bearer without printing it", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	const config = { ...(await Bun.file(file).json()), inboundTokenSha256: digest, trustedLoopback: true };
	const token = "synthetic-room-secret-do-not-print";
	for (const legacy of [{ inboundToken: token }, { peer: { ...config.peer, token } }]) {
		await fs.writeFile(file, JSON.stringify({ ...config, ...legacy }));
		await expect(loadRoomConfig(file)).rejects.toThrow(/^Room configuration must not contain plaintext bearer tokens\./);
	}
});

test.skipIf(process.platform === "win32")("pairing requires an owner-only file", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	await fs.chmod(file, 0o644);
	await expect(loadRoomConfig(file)).rejects.toThrow("owner-only");
});

test("configuration cannot bypass the local room door", async () => {
	using tmp = TempDir.createSync("trailcam-room-config-");
	const file = tmp.join("room.json");
	await setupRoomConfig(file);
	const config = { ...(await Bun.file(file).json()), inboundTokenSha256: digest, trustedLoopback: true };
	for (const url of ["https://hermes.example.test/", "http://127.0.0.1:15181/another-door"]) {
		await fs.writeFile(file, JSON.stringify({ ...config, peer: { url } }));
		await expect(loadRoomConfig(file)).rejects.toThrow("numeric loopback HTTP Item 17 room door");
	}
});
