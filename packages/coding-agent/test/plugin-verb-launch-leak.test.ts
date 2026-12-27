import { expect, test } from "bun:test";
import { resolveCliArgv } from "../src/cli-commands";

// Documented plugin verbs must not become prompts, but ordinary prose must (#2935, #4845).
test.each([
	[["list"], "list"],
	[["remove"], "uninstall"],
	[["marketplace"], "marketplace"],
	[["marketplace", "add", "xyz"], "marketplace"],
	[["discover"], "discover"],
	[["upgrade"], "upgrade"],
	[["enable"], "enable"],
	[["disable"], "disable"],
	[["enable", "--scope", "project", "code-review@claude-plugins-official"], "enable"],
] as const)("redirects %j to its documented plugin command", (args, action) => {
	const result = resolveCliArgv([...args]);
	expect(result).not.toHaveProperty("argv");
	expect(result).toMatchObject({ error: expect.stringContaining(`trailcam plugin ${action}`) });
});

test.each(
	[
		["list", "all", "my files"],
		["remove", "the unused import"],
		["upgrade", "the deps"],
		["marketplace", "research", "for me"],
	].map(args => [args] as const),
)("preserves prose as launch input: %j", args => {
	expect(resolveCliArgv(args)).toEqual({ argv: ["launch", ...args] });
});

test.each([["plugins"], ["plugins", "list"]].map(args => [args] as const))("dispatches the plugins alias: %j", args => {
	expect(resolveCliArgv(args)).toEqual({ argv: args });
});

test("uninstall is Trailcam's own command, not a plugin redirect", () => {
	expect(resolveCliArgv(["uninstall"])).toEqual({ argv: ["uninstall"] });
});
