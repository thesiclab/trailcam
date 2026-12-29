import { afterEach, beforeEach, expect, it } from "bun:test";
import { CollabGuestLink } from "../../src/collab/guest";
import { cleanupCollab, guestContext } from "../helpers/ucodingagen12";
import { FakeWebSocket, installInMemoryRelay } from "./helpers/in-memory-relay";

const ROOM = "AbCdEf123456_-Xy";
const KEY = Buffer.alloc(32, 7).toString("base64url");
let urls: string[];

beforeEach(() => {
	installInMemoryRelay();
	urls = [];
	globalThis.WebSocket = class extends FakeWebSocket {
		constructor(url: string) {
			super(url);
			urls.push(url.split("?")[0]!);
			// As a relay answers a guest whose room it does not have.
			this.readyState = FakeWebSocket.CLOSED;
			queueMicrotask(() => this.onclose?.({ code: 4004, reason: "" }));
		}
	} as unknown as typeof WebSocket;
});
afterEach(cleanupCollab);

const HINT = "If the host runs Trailcam 5 or older, join with its browser link instead";

it.each([
	[`https://my.omp.sh/#${ROOM}.${KEY}`, "wss://my.omp.sh", false],
	[`my.omp.sh/#${ROOM}.${KEY}`, "wss://my.omp.sh", false],
	[`https://my.omp.sh/#${ROOM}%23${KEY}`, "wss://my.omp.sh", false],
	[`https://my.omp.sh/#relay.example.com/r/${ROOM}.${KEY}`, "wss://relay.example.com", false],
	[`https://my.trailcam.sh/#${ROOM}.${KEY}`, "wss://my.trailcam.sh", true],
	[`${ROOM}.${KEY}`, "wss://my.trailcam.sh", true],
])("joins %s through %s", async (link, relay, hinted) => {
	const error: Error = await new CollabGuestLink(guestContext()).join(link).then(
		() => new Error("joined"),
		(reason: Error) => reason,
	);
	expect(urls).toEqual([`${relay}/r/${ROOM}`]);
	expect(error.message).toStartWith("no such room");
	expect(error.message.includes(HINT)).toBe(hinted);
});
