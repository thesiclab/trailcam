import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { parseSasLength, sampleSas, sasLine, sasNotice, sasReading, watchSas } from "../../../../extensions/item17/sas";

const locked = JSON.stringify({ mode: "locked", seconds_left: null, valid_for_ms: 4999 });
const active = (secondsLeft: number) =>
	JSON.stringify({ mode: "active", seconds_left: secondsLeft, valid_for_ms: 4999 });

test("optional Sas lengths use whole positive minutes or hours", () => {
	expect(parseSasLength()).toBeUndefined();
	expect(parseSasLength("90")).toBe(90);
	expect(parseSasLength("30m")).toBe(30);
	expect(parseSasLength("4h")).toBe(240);
	for (const invalid of ["0m", "-1h", "1.5h", "1h30m", "1w", "9007199254740992"])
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
		{ pollMs: 1 },
	);
	await done.promise;
	watch.stop();
	expect(lines.map(l => l.replace(/\d\d:\d\d/, "HH:MM"))).toEqual([
		expect.stringContaining("Sas Mode is ON (until HH:MM). For the operator's authorized request"),
		"Sas Mode is OFF",
		expect.stringContaining("Sas Mode is ON (until HH:MM). For the operator's authorized request"),
	]);
});

test("a desk receipt and its status update announce one renewal and reset the ten-minute warning", async () => {
	const firstEnd = new Date(2026, 11, 11, 17, 21, 0).getTime();
	const renewedEnd = firstEnd + 60 * 60_000;
	let at = firstEnd - 601_000;
	const lines: string[] = [];
	const done = Promise.withResolvers<void>();
	const steps = [
		() => active(601),
		() => {
			at = firstEnd - 600_000;
			return active(600);
		},
		() => active(600),
		() => {
			watch.beginTouch();
			watch.endTouch(true, renewedEnd);
			return active(600); // this poll was already in flight
		},
		() => active(600), // the broker can still be reporting the previous lease
		() => active(4200),
		() => {
			at = renewedEnd - 600_000;
			return active(600);
		},
		() => active(600),
	];
	const watch = watchSas(
		line => lines.push(line),
		async () => {
			const step = steps.shift();
			if (!step) done.resolve();
			return step?.() ?? "";
		},
		{ pollMs: 1, clock: () => at, warning: line => lines.push(line) },
	);
	await done.promise;
	watch.stop();
	expect(lines).toEqual([
		expect.stringContaining("Sas Mode is ON (until 17:21). For the operator's authorized request"),
		"Sas Mode ends at 17:21 (10 min). /sas renew to extend.",
		expect.stringContaining("Sas Mode is ON (until 18:21). For the operator's authorized request"),
		"Sas Mode ends at 18:21 (10 min). /sas renew to extend.",
	]);
});

test("while a touch is pending the shown state follows the status socket and the chat hears of it afterwards", async () => {
	const lines: string[] = [];
	let wire = active(3600);
	let polled = Promise.withResolvers<void>();
	const watch = watchSas(
		line => lines.push(line),
		async () => {
			polled.resolve();
			return wire;
		},
		{ pollMs: 1 },
	);
	const nextPolls = async () => {
		for (let i = 0; i < 3; i++) {
			polled = Promise.withResolvers<void>();
			await polled.promise;
		}
	};
	await watch.status();
	expect(watch.current()?.on).toBe(true);
	watch.beginTouch();
	wire = locked;
	await nextPolls();
	expect(watch.current()).toEqual({ on: false });
	wire = "";
	await nextPolls();
	expect(watch.current()).toBeUndefined();
	expect(lines).toHaveLength(1);
	wire = locked;
	watch.endTouch(false);
	await nextPolls();
	watch.stop();
	expect(lines).toEqual([expect.stringContaining("Sas Mode is ON"), "Sas Mode is OFF"]);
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
