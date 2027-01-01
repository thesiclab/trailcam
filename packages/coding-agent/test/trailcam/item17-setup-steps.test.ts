import { expect, test } from "bun:test";
import { setupLogNotice, setupNotice, setupStep } from "../../src/trailcam/item17-setup-steps";

const at = (screen: string, data: Record<string, unknown> = {}, log: string[] = []) => ({
	seq: 1,
	screen,
	data,
	log,
	final: false,
});
const PRIVATE = "private-marker";

test("no step tells the agent a path, a name, an address or a log line", () => {
	const data = {
		items: [{ ok: false, label: PRIVATE, sub: PRIVATE }],
		detail: [PRIVATE],
		findings: [{ path: `~/${PRIVATE}/.env`, line: 2, type: PRIVATE }],
		version: PRIVATE,
		prefix: PRIVATE,
		hostname: PRIVATE,
		listen: PRIVATE,
		text: PRIVATE,
		undo: PRIVATE,
		note: PRIVATE,
		machine: PRIVATE,
		what: PRIVATE,
		tailscale: true,
		keys: 3,
	};
	for (const screen of [
		"loading",
		"welcome",
		"check",
		"plan",
		"refresh",
		"password",
		"password-elsewhere",
		"working",
		"tested",
		"connect",
		"resume",
		"keys",
		"keys-terminal",
		"phone",
		"done",
		"no-admin",
		"failed",
		"half-done",
		"undone",
		"stopped",
		"unsupported",
		"error",
		"a-later-step",
	]) {
		const state = { ...at(screen, data, [`==> 1/5 ${PRIVATE}`]), notice: PRIVATE };
		expect(setupNotice(state)).not.toContain(PRIVATE);
	}
});

test("the user sees where keys are, and the agent gets only how many of each kind", () => {
	const keys = at("keys", {
		findings: [
			{ path: "~/shop/.env", line: 2, type: "environment" },
			{ path: "~/blog/.env", line: 1, type: "environment" },
			{ path: "~/.ssh/id_ed25519", line: null, type: "ssh-private-key" },
		],
	});
	expect(setupStep(keys).text).toContain("• ~/shop/.env:2  service key");
	const notice = setupNotice(keys);
	expect(notice).toContain("3 found: 2 × service key, 1 × SSH key.");
	expect(notice).not.toMatch(/shop|blog|id_ed25519/);
});

test("the log reaches the agent only through its own notice", () => {
	const failed = at("failed", { what: "install" }, ["==> 1/5 checked", "port is taken"]);
	expect(setupNotice(failed)).not.toContain("port is taken");
	expect(setupLogNotice(failed)).toContain("port is taken");
});

test("a computer that is not ready cannot continue, and an unknown step offers no answer", () => {
	const ids = (state: ReturnType<typeof at>) => setupStep(state).choices.map(({ id }) => id);
	expect(ids(at("check", { ready: false, items: [] }))).toEqual(["again", "no"]);
	expect(ids(at("check", { ready: true, items: [] }))).toEqual(["yes", "again", "no"]);
	expect(ids(at("a-later-step"))).toEqual(["close"]);
});

test("the last step counts one key as one key, for the user and the agent", () => {
	for (const [keys, words] of [
		[1, "1 key is left in plain files."],
		[2, "2 keys are left in plain files."],
	] as const) {
		const done = at("done", { keys });
		expect(setupStep(done).text.join("\n")).toContain(words);
		expect(setupNotice(done)).toContain(words);
	}
});

test("when setup dies while root may still work, the panel does not say that nothing changed", () => {
	const words = (data: Record<string, unknown>) =>
		setupStep(at("error", { text: "Setup ended.", ...data })).text.join(" ");
	expect(words({ unfinished: true })).not.toContain("Nothing more was changed");
	expect(words({ unfinished: true })).toContain("may still be finishing");
	expect(words({})).toContain("Nothing more was changed");
});
