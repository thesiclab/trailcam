import { fileURLToPath } from "node:url";
import { isWorkerHostSelector } from "@thesiclab/trailcam-utils/worker-host";
import { resolveCliArgv } from "../cli-commands";
import { flagConsumesValue } from "../cli/flag-tables";
import { isNativeShell } from "../cli/native-shell";
import { extractProfileFlags } from "../cli/profile-bootstrap";

const extensionArg = `--extension=${fileURLToPath(new URL("./extension.ts", import.meta.url))}`;
const OPT_OUT: Readonly<Record<string, true>> = {
	"--no-extensions": true,
	"--no-tools": true,
	"--trusted-extension": true,
	"--help": true,
	"-h": true,
	"--version": true,
	"-v": true,
};

/** Add the bundled extension without changing the CLI's routing or explicit-only modes. */
export function withTrailcamExtension(argv: string[]): string[] {
	if (isNativeShell(argv[0]) || isWorkerHostSelector(argv[0])) return argv;
	try {
		const profile = extractProfileFlags(argv);
		if (profile.aliasName !== undefined || isWorkerHostSelector(profile.argv[0])) return argv;
		if (profile.argv[0] === "--license" || profile.argv[0] === "--smoke-test") return argv;
		const resolved = resolveCliArgv(profile.argv);
		if (!("argv" in resolved) || resolved.argv[0] !== "launch") return argv;

		const args = resolved.argv;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (arg === "--") break;
			const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
			if (arg === extensionArg || Object.hasOwn(OPT_OUT, equals === -1 ? arg : arg.slice(0, equals))) return argv;
			if (flagConsumesValue(arg, args[i + 1])) i++;
		}
		return [extensionArg, ...argv];
	} catch {
		// The CLI owns diagnostics for malformed profile flags.
		return argv;
	}
}

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
if (Bun.isMainThread && process.argv[1] === cli) {
	const argv = process.argv.slice(2);
	const launchArgs = withTrailcamExtension(argv);
	if (launchArgs !== argv) process.argv.splice(2, argv.length, ...launchArgs);
}
