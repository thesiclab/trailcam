import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sampleSas, sasLine, sasNotice, sasReading, watchSas } from "../../../../extensions/item17/sas";

const locked = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
const active = (secondsLeft: number) =>
	JSON.stringify({ mode: "active", seconds_left: secondsLeft, valid_for_ms: 4999 });

test("only a complete status reply reads as Sas Mode on or off", () => {
	const at = new Date(2026, 11, 11, 17, 21, 0).getTime();
	expect(sasReading(locked, at)).toEqual({ on: false });
	expect(sasReading(active(3600), at)).toEqual({ on: true, until: at + 3600_000 });
	expect(sasLine(sasReading(active(3600), at)!)).toBe("Sas Mode is ON (until 18:21)");
	expect(sasLine({ on: false })).toBe("Sas Mode is OFF");
	for (const wire of [
		"",
		'{"mode":"locked"',
		JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 0 }),
		JSON.stringify({ mode: "locked", seconds_left: 10, valid_for_ms: 4999 }),
		JSON.stringify({ mode: "active", seconds_left: 0, valid_for_ms: 4999 }),
		JSON.stringify({ mode: "active", seconds_left: 86401, valid_for_ms: 4999 }),
		JSON.stringify({ mode: "sas", seconds_left: 60, valid_for_ms: 4999 }),
	])
		expect(sasReading(wire, at)).toBeUndefined();
});

test("the model hears each change once, a renewal, and an already-on start, but not an off start", () => {
	const on = { on: true, until: 1_000_000 } as const;
	expect(sasNotice(undefined, { on: false })).toBeUndefined();
	expect(sasNotice(undefined, on)).toStartWith("Sas Mode is ON");
	expect(sasNotice({ on: false }, on)).toStartWith("Sas Mode is ON");
	expect(sasNotice(on, { ...on, until: on.until + 1500 })).toBeUndefined(); // poll jitter
	expect(sasNotice(on, { ...on, until: on.until + 3_000_000 })).toStartWith("Sas Mode is ON");
	expect(sasNotice(on, { on: false })).toBe("Sas Mode is OFF");
	expect(sasNotice({ on: false }, { on: false })).toBeUndefined();
});

test("the watcher reports on/off/on through an unreadable gap without repeating itself", async () => {
	const replies = [locked, locked, active(3600), "", active(3599), locked, "", locked, active(1800)];
	const lines: string[] = [];
	const done = Promise.withResolvers<void>();
	const stop = watchSas(
		line => lines.push(line),
		async () => {
			const wire = replies.shift();
			if (wire === undefined) done.resolve();
			return wire ?? "";
		},
		1,
	);
	await done.promise;
	stop();
	expect(lines.map(l => l.replace(/\d\d:\d\d/, "HH:MM"))).toEqual([
		expect.stringContaining("Sas Mode is ON (until HH:MM). For the operator's authorized request"),
		"Sas Mode is OFF",
		expect.stringContaining("Sas Mode is ON (until HH:MM). For the operator's authorized request"),
	]);
});

test.skipIf(process.platform !== "linux")(
	"reads one reply from the status socket; a missing socket reads nothing",
	async () => {
		using temp = TempDir.createSync("item17-sas-");
		const socket = path.join(temp.path(), "status.sock");
		expect(await sampleSas(socket)).toBe("");
		using _server = Bun.listen({
			unix: socket,
			socket: {
				open(s) {
					s.end(active(60));
				},
				data() {},
			},
		});
		expect(sasReading(await sampleSas(socket))?.on).toBe(true);
	},
);
