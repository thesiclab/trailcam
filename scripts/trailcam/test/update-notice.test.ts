import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
	createTrailcamUpdateCheck,
	fetchTrailcamVersion,
	startTrailcamUpdateChecks,
	UPDATE_CHECK_INTERVAL_MS,
} from "../../../packages/coding-agent/src/trailcam/update-notice";
import { version as installed } from "../../../trailcam.version.json" with { type: "json" };

const major = Number(installed.split(".")[0]);
const newer = `${major + 1}.0.0`;
const newest = `${major + 2}.0.0`;
const notice = (version: string) => `Trailcam ${version} is out: run trailcam update`;

/** A fake npm registry: answers `latest` with whatever `version` holds now, and counts requests. */
function registry(version: string) {
	const fake = {
		version,
		requests: 0,
		offline: false,
		request: async () => {
			fake.requests++;
			if (fake.offline) throw new Error("offline");
			return Response.json({ version: fake.version });
		},
	};
	return fake;
}

test("requests only the public latest endpoint and disallows credentials and redirects", async () => {
	await fetchTrailcamVersion(async (url, init) => {
		expect(url).toBe("https://registry.npmjs.org/@thesiclab%2Ftrailcam/latest");
		expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
		expect(init.method ?? "GET").toBe("GET");
		expect(init.headers).toBeUndefined();
		return Response.json({ version: newer });
	});
});

test("a stalled registry request times out", async () => {
	await expect(
		fetchTrailcamVersion(async (_url, { signal }) => {
			const response = Promise.withResolvers<Response>();
			if (!signal) throw new Error("No request deadline");
			signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
			return response.promise;
		}),
	).rejects.toMatchObject({ name: "TimeoutError" });
}, 4_000);

test.each([
	[newer, [notice(newer)]],
	["0.0.0", []],
	[installed, []],
	[`${installed}+build`, []],
	[`${installed}-rc.1`, []],
	["999.0.0\nuntrusted text", []],
] as const)("registry version %j yields the expected notices", async (version, expected) => {
	const shown: string[] = [];
	await createTrailcamUpdateCheck(message => shown.push(message), registry(version).request)();
	expect(shown).toEqual([...expected]);
});

test("each newer release is shown once per session, and a later one again", async () => {
	const fake = registry(newer);
	const shown: string[] = [];
	const check = createTrailcamUpdateCheck(message => shown.push(message), fake.request);
	await check();
	await check();
	expect(shown).toEqual([notice(newer)]);
	fake.version = installed;
	await check();
	fake.version = newer;
	await check();
	expect(shown).toEqual([notice(newer)]);
	fake.version = newest;
	await check();
	await check();
	expect(shown).toEqual([notice(newer), notice(newest)]);
	expect(fake.requests).toBe(6);
});

test("an offline check is silent and the next one still finds the release", async () => {
	const fake = registry(newer);
	fake.offline = true;
	const shown: string[] = [];
	const check = createTrailcamUpdateCheck(message => shown.push(message), fake.request);
	await check();
	expect(shown).toEqual([]);
	fake.offline = false;
	await check();
	expect(shown).toEqual([notice(newer)]);
});

describe("scheduled checks", () => {
	let stop: () => void = () => {};
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		stop();
		jest.useRealTimers();
	});

	test("shows the launch check's notice in the session right away, with the update command", async () => {
		const shown = Promise.withResolvers<string>();
		stop = startTrailcamUpdateChecks({
			interactive: true,
			enabled: () => true,
			notify: shown.resolve,
			env: {},
			request: registry(newer).request,
		});
		expect(await shown.promise).toBe(notice(newer));
	});

	test("checks at launch, then every 30 minutes, and stops when the setting is turned off", () => {
		const fake = registry(newer);
		let enabled = true;
		stop = startTrailcamUpdateChecks({
			interactive: true,
			enabled: () => enabled,
			notify: () => {},
			env: {},
			request: fake.request,
		});
		expect(fake.requests).toBe(1);
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS - 1);
		expect(fake.requests).toBe(1);
		jest.advanceTimersByTime(1);
		expect(fake.requests).toBe(2);
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 2);
		expect(fake.requests).toBe(4);
		enabled = false;
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 3);
		expect(fake.requests).toBe(4);
		enabled = true;
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS);
		expect(fake.requests).toBe(5);
		stop();
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 3);
		expect(fake.requests).toBe(5);
	});

	test.each([
		["non-terminal launch", { interactive: false }],
		["setting disabled", { enabled: () => false }],
		["environment opt-out", { env: { TRAILCAM_NO_UPDATE_CHECK: "1" } }],
		["CI", { env: { CI: "" } }],
	] as const)("%s never requests metadata", (_label, options) => {
		const fake = registry(newer);
		stop = startTrailcamUpdateChecks({
			interactive: true,
			enabled: () => true,
			notify: () => {},
			env: {},
			request: fake.request,
			...options,
		});
		jest.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS * 4);
		expect(fake.requests).toBe(0);
	});
});
