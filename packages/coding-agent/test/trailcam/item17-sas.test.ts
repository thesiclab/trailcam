import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	operatorSasReading, parseSasLength, sampleSas, sasLine, sasNotice, sasReading, watchSas,
} from "../../../../extensions/item17/sas";

const locked = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
const active = (secondsLeft: number) =>
	JSON.stringify({ mode: "active", seconds_left: secondsLeft, valid_for_ms: 4999 });

test("Sas lengths accept whole minutes or hours and omission uses the framework default", () => {
	expect(parseSasLength()).toBeUndefined();
	expect(["30m", "2H", "90"].map(parseSasLength)).toEqual([30, 120, 90]);
	for (const invalid of ["0", "-1", "0.5h", "2d", "9007199254740992", "10m\n"])
		expect(parseSasLength(invalid)).toBeNull();
});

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
	const watch = watchSas(
		line => lines.push(line),
		async () => {
			const wire = replies.shift();
			if (wire === undefined) done.resolve();
			return wire ?? "";
		},
		1,
	);
	await done.promise;
	watch.stop();
	expect(lines.map(l => l.replace(/\d\d:\d\d/, "HH:MM"))).toEqual([
		"Sas Mode is ON (until HH:MM)",
		"Sas Mode is OFF",
		"Sas Mode is ON (until HH:MM)",
	]);
});

test("public expiry tolerates one second of rounding and warns once per lease, even after a short renewal", async () => {
	const lines: string[] = [];
	const warnings: string[] = [];
	const until = Math.floor(Date.now() / 1000) + 540;
	const lease = { v: 1, ok: true, on: true, min_minutes: 10, default_minutes: 60, max_minutes: 240 };
	const readings = [
		{ v: 1, ok: true, on: true, until },
		{ ...lease, until },
		{ ...lease, until: until + 1 },
		{ ...lease, until: until + 30 },
		{ ...lease, until: until + 29 },
		{ ...lease, on: false, until: null },
	];
	const done = Promise.withResolvers<void>();
	const watch = watchSas(line => lines.push(line), async () => {
		const reading = readings.shift();
		if (!reading) done.resolve();
		return operatorSasReading(reading);
	}, 1, line => warnings.push(line));
	try {
		await done.promise;
		expect(lines).toEqual([
			sasLine({ on: true, until: until * 1000 }),
			sasLine({ on: true, until: (until + 30) * 1000 }),
			"Sas Mode is OFF",
		]);
		expect(warnings).toHaveLength(2);
		expect(warnings.every(line => line.includes("/sas renew to extend."))).toBe(true);
	} finally {
		watch.stop();
	}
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
