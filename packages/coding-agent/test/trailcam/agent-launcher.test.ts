import { describe, expect, test } from "bun:test";
import { resolveCliArgv } from "../../src/cli-commands";
import { shouldLaunchAgent } from "../../src/trailcam/agent-launcher";

const config = { v: 1, human: "alex" };
const terminal = { uid: 1000, username: "alex", stdinTty: true, stdoutTty: true };

function decide(argv: string[]): boolean {
	const resolved = resolveCliArgv(argv);
	return "argv" in resolved && shouldLaunchAgent(config, resolved.argv, terminal);
}

describe("the configured human's Trailcam launcher", () => {
	test("uses the agent for the default launch, also with interactive arguments", () => {
		expect(decide([])).toBe(true);
		expect(decide(["launch", "--workshop", "review this"])).toBe(true);
		expect(decide(["--", "--mode=rpc"])).toBe(true);
	});

	test("leaves maintenance, one-shot flags and protocol routes alone even with a TTY", () => {
		const excluded = [
			["setup"],
			["update"],
			["item17", "prepare"],
			["door", "doctor"],
			["seal"],
			["move", "repo"],
			["--help"],
			["launch", "-h"],
			["--version"],
			["--license"],
			["--smoke-test"],
			["--print", "hello"],
			["-p", "hello"],
			["--mode=rpc"],
			["--mode", "text"],
			["--mode"],
			["--rpc"],
			["acp"],
			["launch", "--acp"],
			["--acp-terminal-auth"],
			["--export", "session.jsonl"],
		];
		for (const argv of excluded) expect(decide(argv)).toBe(false);
	});

	test("requires a configured human, both TTYs, and no escape hatch", () => {
		for (const invalid of [undefined, null, {}, "invalid JSON", { v: 2, human: "alex" }]) {
			expect(shouldLaunchAgent(invalid, ["launch"], terminal)).toBe(false);
		}
		for (const context of [
			{ ...terminal, uid: 0 },
			{ ...terminal, username: "agent" },
			{ ...terminal, stdinTty: false },
			{ ...terminal, stdoutTty: false },
			{ ...terminal, asMe: "1" },
		]) {
			expect(shouldLaunchAgent(config, ["launch"], context)).toBe(false);
		}
	});
});
