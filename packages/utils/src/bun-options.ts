/**
 * Trailcam's own `BUN_OPTIONS`: they keep a project's bunfig and dotenv files out of every Bun process
 * that is Trailcam itself. The `trailcam` launcher and `trailcam-entry.ts` append them to the user's value,
 * and `process.env` keeps them, so workers, the daemon, restarts and forks inherit them.
 *
 * Commands run for the user or the agent must not: they start under {@link commandEnv}. A Trailcam process
 * that starts under a command's environment gets the flags as arguments instead ({@link protectedCmd}).
 *
 * No imports: `trailcam-entry.ts` loads this before the CLI.
 */
export const OWN_BUN_ARGS: readonly string[] = ["--config=/dev/null", "--no-env-file"];
const OWN_BUN_OPTIONS = OWN_BUN_ARGS.join(" ");

function isProtected(options: string | undefined): options is string {
	return options?.endsWith(OWN_BUN_OPTIONS) ?? false;
}

/** The user's `BUN_OPTIONS` with Trailcam's own appended, once. */
export function protectedBunOptions(options: string | undefined): string {
	if (isProtected(options)) return options;
	return options ? `${options} ${OWN_BUN_OPTIONS}` : OWN_BUN_OPTIONS;
}

/**
 * `env` for a command run for the user or the agent: `BUN_OPTIONS` as the user set it. Without a value of
 * theirs it is empty, not absent: the native shell and PTY lay this over the process's own environment, so
 * an absent name would bring Trailcam's value back. Bun reads an empty value as none.
 */
export function commandEnv<T extends Record<string, string | undefined>>(env: T): T {
	const options = env.BUN_OPTIONS;
	if (!isProtected(options)) return env;
	return { ...env, BUN_OPTIONS: options.slice(0, -OWN_BUN_OPTIONS.length - 1) };
}

/**
 * `cmd` (Bun, then a Trailcam entry) with this process's protection as arguments, for a start under
 * {@link commandEnv}. Arguments win over the user's `BUN_OPTIONS`. A compiled binary (no entry argument to
 * run) loads no bunfig or dotenv file and would read the flags as its own.
 */
export function protectedCmd(cmd: readonly string[], compiled: boolean): string[] {
	if (compiled || !isProtected(process.env.BUN_OPTIONS)) return [...cmd];
	return [cmd[0]!, ...OWN_BUN_ARGS, ...cmd.slice(1)];
}
