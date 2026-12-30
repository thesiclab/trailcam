import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import item17 from "../../../../extensions/item17/index";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import type { ExtensionCommandContext } from "../../src/extensibility/extensions/types";
import { EventBus } from "../../src/utils/event-bus";

const site = { approvalOrigin: "https://approval.example.org", guard: [process.execPath] };
const fixed = "literal prefix ; $(not-evaluated)";
async function bind(settings: object) {
	return loadExtensionFromFactory(
		pi => item17(pi, { siteText: JSON.stringify(settings) }),
		import.meta.dir,
		new EventBus(),
		new ExtensionRuntime(),
	);
}

async function operator(dir: string) {
	const logfile = path.join(dir, "calls.jsonl");
	const dispatcher = [process.execPath, path.join(import.meta.dir, "fixtures/item17-hermes.ts"), logfile, fixed];
	const extension = await bind({ ...site, hermesDispatcher: dispatcher });
	const command = extension.commands.get("hermes");
	if (!command) throw new Error("Missing operator command");
	expect(command.localOperatorOnly).toBe(true);
	return {
		extension,
		async run(args: string, overrides: object = {}) {
			const notices: string[] = [];
			await command.handler(args, {
				agent: { kind: "main" },
				mode: "tui",
				hasUI: true,
				sessionManager: { getSessionId: () => "test" },
				ui: { notify: (text: string) => notices.push(text) },
				...overrides,
			} as unknown as ExtensionCommandContext);
			return notices;
		},
		async calls(): Promise<{ argv: string[]; input: string; cwd: string; emptyEnv: boolean }[]> {
			const log = Bun.file(logfile);
			if (!(await log.exists())) return [];
			return (await log.text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
		},
	};
}

test("Hermes is opt-in to a valid site and a fixed absolute dispatcher argv", async () => {
	for (const dispatcher of [
		undefined,
		null,
		[],
		"'/bin/echo' '$1'",
		["relative"],
		["/bin/echo", 42],
		["/bin/echo", "bad\0arg"],
	]) {
		expect((await bind({ ...site, hermesDispatcher: dispatcher })).commands.has("hermes")).toBe(false);
	}
	expect(
		(await bind({ ...site, approvalOrigin: "http://invalid", hermesDispatcher: [process.execPath] })).commands.has(
			"hermes",
		),
	).toBe(false);
});

test("only the main TUI can dispatch; invalid roles, prompts and receipts never spawn", async () => {
	using tmp = TempDir.createSync("hermes-reject-");
	const op = await operator(tmp.path());
	for (const ctx of [
		{ agent: { kind: "sub" } },
		{ mode: "rpc" },
		{ mode: "print" },
		{ mode: "json" },
		{ hasUI: false },
	]) {
		expect(await op.run("researcher question", ctx)).toEqual([]);
	}
	for (const args of [
		"",
		"researcher",
		"other prompt",
		"constructor payload",
		"receipt unknown sid aid",
		"receipt researcher sid",
		"receipt bug-repro sid a/b",
		"receipt researcher sid aid extra",
		`receipt researcher ${"s".repeat(129)} aid`,
	]) {
		expect(await op.run(args)).toEqual([expect.stringContaining("Usage: /hermes")]);
	}
	expect(await op.run(`researcher ${"é".repeat(120 * 1024 + 1)}`)).toEqual([expect.stringContaining("240 KiB")]);
	expect(await op.calls()).toEqual([]);
});

test("all three roles use the legacy create argv, independent IDs and literal stdin", async () => {
	using tmp = TempDir.createSync("hermes-submit-");
	const op = await operator(tmp.path());
	const prompt = "--admission not-an-option\n$(literal); 'quoted'";
	const roles = ["researcher", "bug-repro", "release-verify"];
	for (const role of roles)
		expect(await op.run(`${role} ${prompt}`)).toEqual([
			expect.stringContaining(`/hermes receipt ${role} session_1 admission-2`),
			`Hermes (${role}):\nfixture answer`,
		]);
	const calls = await op.calls();
	const uuid = expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
	expect(calls).toEqual(
		roles.map(role => ({
			argv: [fixed, `hermes-role-${role}`, "--create", uuid, "--submission", uuid, "--wait"],
			input: prompt,
			cwd: "/",
			emptyEnv: true,
		})),
	);
	expect(new Set(calls.flatMap(({ argv }) => [argv[3], argv[5]])).size).toBe(6);
});

test("partial settlement retains the receipt; recovering makes just one lookup with empty stdin", async () => {
	using tmp = TempDir.createSync("hermes-receipt-");
	const op = await operator(tmp.path());
	for (const role of ["researcher", "bug-repro", "release-verify"]) {
		const recovery = `receipt ${role} session_1 admission-2`;
		expect((await op.run(`${role} partial`)).at(-1)).toContain(`/hermes ${recovery}`);
		expect(await op.run(recovery)).toEqual([`Hermes (${role}):\nfixture answer`]);
		expect((await op.calls()).at(-1)).toEqual({
			argv: [fixed, `hermes-role-${role}`, "--session", "session_1", "--admission", "admission-2"],
			input: "",
			cwd: "/",
			emptyEnv: true,
		});
	}
	expect(await op.calls()).toHaveLength(6);
});

test("unknown admission, oversized output and failed turns never print a false answer or retry", async () => {
	using tmp = TempDir.createSync("hermes-failure-");
	const op = await operator(tmp.path());
	const [message] = await op.run("researcher no admission");
	const [{ argv }] = await op.calls();
	expect(message).toBe(
		`Hermes did not confirm admission. Do not resubmit blindly. Request: ${argv[3]}; submission: ${argv[5]}.`,
	);
	expect(await op.run("release-verify bad receipt")).toEqual([expect.stringContaining("Do not resubmit blindly")]);
	const lookup = "receipt researcher session_1 missing";
	expect(await op.run(lookup)).toEqual([expect.stringContaining(`/hermes ${lookup}`)]);
	expect((await op.run("researcher oversized reply")).at(-1)).toContain("did not confirm");
	expect((await op.run("researcher failure")).at(-1)).toBe("Hermes turn settled without an answer (failed).");
	expect(await op.calls()).toHaveLength(5);
});

test("only this submission's admission and this receipt's terminal response count", async () => {
	using tmp = TempDir.createSync("hermes-correlate-");
	const op = await operator(tmp.path());
	for (const prompt of ["wrong submission", "wrong admission session"]) {
		expect(await op.run(`researcher ${prompt}`)).toEqual([expect.stringContaining("Do not resubmit blindly")]);
	}
	for (const prompt of [
		"wrong settlement session",
		"wrong settlement admission",
		"blank response",
		"missing response",
	]) {
		expect((await op.run(`researcher ${prompt}`)).at(-1)).toContain(
			"Recover without resubmitting: /hermes receipt researcher session_1 admission-2",
		);
	}
	// The dispatcher returns a well-formed settlement for session_1, not for this lookup's session.
	expect(await op.run("receipt researcher different admission-2")).toEqual([
		expect.stringContaining("Recover without resubmitting: /hermes receipt researcher different admission-2"),
	]);
});

test("a switch after admission leaves the old UI its receipt and does not deliver into the next chat", async () => {
	using tmp = TempDir.createSync("hermes-switch-");
	const op = await operator(tmp.path());
	const admitted = Promise.withResolvers<void>();
	const notices: string[] = [];
	const run = op.run("researcher hold after admission", {
		ui: {
			notify: (text: string) => {
				notices.push(text);
				admitted.resolve();
			},
		},
	});
	await admitted.promise;
	for (const handler of op.extension.handlers.get("session_before_switch") ?? []) await handler({}, {});
	await run;
	expect(notices).toEqual([expect.stringContaining("/hermes receipt researcher session_1 admission-2")]);
	expect(await op.calls()).toHaveLength(1);
});
