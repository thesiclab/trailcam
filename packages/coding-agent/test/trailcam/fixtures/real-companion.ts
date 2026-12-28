import { expect } from "bun:test";
import * as path from "node:path";
import type { WireRequest } from "../../../src/trailcam/essence/client";

/** Set to a companion checkout's scripts/essence-protocol.py to run the tests that need a real companion. */
export const companion = process.env.ESSENCE_TEST_COMPANION;

export async function realCompanion(request: WireRequest): Promise<unknown> {
	const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion!], {
		cwd: path.resolve(companion!, "../.."),
		env: { LC_ALL: "C" },
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
		stderr: "ignore",
	});
	const output = await new Response(child.stdout).json();
	expect(await child.exited).toBe(0);
	return output;
}
