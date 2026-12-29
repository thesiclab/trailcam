/**
 * `bun cli.js`, which older profile aliases and some hosts run, skips the arguments of the entry's shebang.
 * The entries import this first: it starts the process over with them, once, under the environment as
 * launched. What Bun read from the working directory before this line stays behind in the old process.
 *
 * Windows cannot replace a process; there the supervisor hands the arguments to terminal sessions.
 */
import * as path from "node:path";
import { ENTRY_BUN_ARGS } from "@thesiclab/trailcam-utils/bun-options";
import { isWorkerHostSelector } from "@thesiclab/trailcam-utils/worker-host";
import { replaceProcess, runtimeFlagsForRespawn } from "./restart-supervisor";

/** The npm bundle is one file, so there the entry is this module. */
const ENTRIES = [
	import.meta.path,
	path.resolve(import.meta.dir, "../cli.ts"),
	path.resolve(import.meta.dir, "../trailcam-entry.ts"),
];

if (
	Bun.isMainThread &&
	process.platform !== "win32" &&
	!Bun.isStandaloneExecutable &&
	ENTRIES.includes(Bun.main) &&
	!ENTRY_BUN_ARGS.every(arg => process.execArgv.includes(arg)) &&
	!isWorkerHostSelector(process.argv[2])
) {
	try {
		// A flag given at the start comes last, so it wins.
		replaceProcess([...ENTRY_BUN_ARGS, ...runtimeFlagsForRespawn(process.execArgv), ...process.argv.slice(1)]);
	} catch {
		process.stderr.write(
			`error: Trailcam could not restart Bun with the arguments it needs. Start it with: bun ${ENTRY_BUN_ARGS.join(" ")} ${process.argv[1]}\n`,
		);
		process.exit(1);
	}
}
