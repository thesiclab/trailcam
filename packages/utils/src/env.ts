import * as fs from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { commandEnv } from "./bun-options";
import { getAgentDir, getConfigRootDir, getProjectDir, refreshDirsFromEnv } from "./dirs";
import { getDotenvProjectDir, homeDir, launchProjectDir } from "./dotenv-pin";
import { isBunTestRuntime } from "./test-runtime";

export * from "./test-runtime";
export * from "./worker-host";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

/**
 * The only names that are genuinely unsafe to forward to a native `execve`
 * spawn: empty, containing `=` (would corrupt the `KEY=VALUE` framing) or
 * NUL (terminates the C string mid-entry). Windows ships standard variables
 * whose names contain parentheses (e.g. `ProgramFiles(x86)`, `CommonProgramFiles(x86)`)
 * — those MUST survive the scrub so downstream resolvers (Git Bash discovery
 * in `procmgr.ts`, etc.) can still read them.
 */
export function isSafeEnvName(name: string): boolean {
	return name.length > 0 && !name.includes("=") && !name.includes("\0");
}

export function isSafeEnvValue(value: string): boolean {
	return !value.includes("\0");
}

export function isMacosMallocStackLoggingEnvName(name: string): boolean {
	return name === "MallocStackLogging" || name === "MallocStackLoggingNoCompact";
}

/**
 * True when running inside a WSL (Windows Subsystem for Linux) distribution.
 *
 * WSL reports `linux` for `process.platform`, so the only reliable signal is
 * the `WSL_DISTRO_NAME`/`WSL_INTEROP` variables the interop layer injects.
 * Callers use this to translate Windows drive paths to their `/mnt/<drive>`
 * mounts and to route clipboard access through `powershell.exe`.
 */
export function isWsl(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
	return platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

export function filterProcessEnv(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (
			!isSafeEnvName(key) ||
			isMacosMallocStackLoggingEnvName(key) ||
			value === undefined ||
			!isSafeEnvValue(value)
		) {
			continue;
		}
		result[key] = value;
	}
	return result;
}
/**
 * Git variables that pin a repository location. They describe the checkout the
 * agent process itself was launched from (git hooks, `git --git-dir` wrappers),
 * so forwarding them to a child shell makes `git` ignore the command's `cwd`
 * and mutate the wrong worktree or index. Stripped from child shell envs so git
 * rediscovers the repository from the working directory. Mirrors the
 * `env_remove` list in `crates/vcs/src/git/cli.rs`.
 */
const GIT_REPO_LOCATION_ENV_NAMES = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/**
 * Removes {@link GIT_REPO_LOCATION_ENV_NAMES} from a copied child env in place.
 *
 * Windows environment lookups are case-insensitive, so a block that spells a
 * variable `git_dir` is just as binding there; match case-insensitively on
 * win32 and exactly elsewhere (POSIX env names are case-sensitive).
 */
export function stripGitRepoLocationEnv(
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): void {
	if (platform !== "win32") {
		for (const name of GIT_REPO_LOCATION_ENV_NAMES) {
			delete env[name];
		}
		return;
	}
	const folded = new Set<string>(GIT_REPO_LOCATION_ENV_NAMES.map(name => name.toLowerCase()));
	for (const key of Object.keys(env)) {
		if (folded.has(key.toLowerCase())) {
			delete env[key];
		}
	}
}

// Bun autoloads the project's dotenv files into `process.env` before user code
// runs — including inside `bun build --compile` binaries — so a snapshot of
// `Bun.env` is only pre-dotenv when autoloading was explicitly disabled. Linux
// keeps the original exec environment in procfs, which is authoritative.
function readLaunchEnv(): Map<string, string> | undefined {
	if (process.platform === "linux") {
		try {
			const values = new Map<string, string>();
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				const separator = entry.indexOf("=");
				if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1));
			}
			return values;
		} catch {}
	}
	if (!process.execArgv.includes("--no-env-file")) return undefined;
	const values = new Map<string, string>();
	for (const key in Bun.env) {
		const value = Bun.env[key];
		if (value !== undefined) values.set(key, value);
	}
	return values;
}

/**
 * Settings of Trailcam and its runtime that come from the user only: the launch environment, `~/.env`, or
 * the agent and config-root `.env`. A project's `.env` does not set them.
 */
const USER_ONLY_ENV_NAMES: ReadonlySet<string> = new Set([
	"BUN_BE_BUN",
	"BUN_INSPECT",
	"BUN_INSPECT_CONNECT_TO",
	"BUN_INSPECT_PRELOAD",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"NODE_COMPILE_CACHE",
	"NODE_OPTIONS",
	"NODE_PATH",
	"NODE_TLS_REJECT_UNAUTHORIZED",
	"BUN_CONFIG_REGISTRY",
	"NPM_CONFIG_REGISTRY",
	"PYTHONBREAKPOINT",
	"PYTHONHOME",
	"PYTHONPATH",
	"PYTHONPLATLIBDIR",
	"PYTHONPYCACHEPREFIX",
	"PYTHONSTARTUP",
	"PYTHONUSERBASE",
	"PYTHONWARNINGS",
	"BASH_ENV",
	"PERL5OPT",
	"RUBYOPT",
	"LD_AUDIT",
	"LD_LIBRARY_PATH",
	"LD_PRELOAD",
	"OPENSSL_CONF",
	"OMP_NATIVE_LIBRARY_PATH",
	"PI_CODING_AGENT_DIR",
	"PI_COMPILED",
	"PI_CONFIG_DIR",
	"PI_NATIVES_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"OMP_DAEMON_DIR",
	"OMP_DAEMON_TCP",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_SYSTEM",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"VISUAL",
	"EDITOR",
	"TERN_EXE",
	"ORCA_CLI_COMMAND",
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"PUPPETEER_EXECUTABLE_PATH",
	"PI_AGY_PATH",
	"PI_BROWSER_WEBKIT",
	"PI_BROWSER_WEBKIT_PATH",
	"PI_SHELL_PREFIX",
	"CLAUDE_CODE_SHELL_PREFIX",
	"PI_CONFIG_FILES",
	"ESSENCE_DIR",
	"ESSENCE_HOOKS_FILE",
	"TRAILCAM_EXTENSION_TRUST",
	"TRAILCAM_NO_ESSENCE",
	"TRAILCAM_PROJECT_ADDRESSES",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_ENCRYPT",
	"OMP_STATS_ALLOWED_HOSTS",
	"PI_AUTO_QA_PUSH",
	"PI_AUTO_QA_PUSH_URL",
	"PI_MODELS_CATALOG_URL",
	"PI_TEST_RUNTIME",
]);

/**
 * Where Trailcam sends the requests of an AI or search provider. User-only as well, but projects set them for
 * their own apps, so commands still get the project's value: {@link projectAddressEnv}.
 */
const PROVIDER_ADDRESS_ENV_NAMES: ReadonlySet<string> = new Set([
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"OPENAI_BASE_URL",
	"AZURE_OPENAI_BASE_URL",
	"AZURE_OPENAI_RESOURCE_NAME",
	"AIAND_BASE_URL",
	"BIFROST_BASE_URL",
	"FUGU_BASE_URL",
	"LITELLM_BASE_URL",
	"LLAMA_CPP_BASE_URL",
	"LM_STUDIO_BASE_URL",
	"MODAL_BASE_URL",
	"MOONSHOT_BASE_URL",
	"OLLAMA_BASE_URL",
	"OLLAMA_HOST",
	"OTARI_BASE_URL",
	"SAKANA_BASE_URL",
	"SNOWFLAKE_ACCOUNT",
	"TYPESAFE_BASE_URL",
	"XAI_BASE_URL",
	"KIMI_CODE_BASE_URL",
	"KIMI_CODE_OAUTH_HOST",
	"KIMI_GLOBAL_AUTH_HOST",
	"KIMI_GLOBAL_OAUTH_HOST",
	"KIMI_OAUTH_HOST",
	"ZAI_BIZ_BASE",
	"ZAI_BUSINESS_LOGIN_URL",
	"ZAI_OAUTH_AUTHORIZE_URL",
	"ZAI_OAUTH_TOKEN_URL",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"FIRECRAWL_API_URL",
	"FIRECRAWL_BASE_URL",
	"KIMI_SEARCH_BASE_URL",
	"MOONSHOT_SEARCH_BASE_URL",
	"SEARXNG_ENDPOINT",
	"ALL_PROXY",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"PI_PROXY",
]);

function isProviderAddressEnvName(name: string): boolean {
	const key = name.toUpperCase();
	return PROVIDER_ADDRESS_ENV_NAMES.has(key) || key.startsWith("PI_PROXY_");
}

function isUserOnlyEnvName(name: string): boolean {
	const key = name.toUpperCase();
	return USER_ONLY_ENV_NAMES.has(key) || isProviderAddressEnvName(key) || key.startsWith("DYLD_");
}

const launchEnvValues = readLaunchEnv();

/** Names in a command's environment whose value is the project's, for a Trailcam started by that command. */
const PROJECT_ADDRESSES_ENV = "TRAILCAM_PROJECT_ADDRESSES";
const projectAddresses: Record<string, string> = {};
for (const name of Bun.env[PROJECT_ADDRESSES_ENV]?.split(",") ?? []) {
	const value = Bun.env[name];
	if (!value || !isProviderAddressEnvName(name)) continue;
	projectAddresses[name] = value;
	delete Bun.env[name];
	launchEnvValues?.delete(name);
}
delete Bun.env[PROJECT_ADDRESSES_ENV];
launchEnvValues?.delete(PROJECT_ADDRESSES_ENV);

/**
 * The provider addresses the project's `.env` sets, for a command that otherwise gets Trailcam's own
 * environment. Empty when there are none.
 */
export function projectAddressEnv(): Record<string, string> {
	const names = Object.keys(projectAddresses);
	return names.length ? { ...projectAddresses, [PROJECT_ADDRESSES_ENV]: names.join(",") } : {};
}

/** Trailcam's own environment for a command run in the project: {@link commandEnv} with {@link projectAddressEnv}. */
export function projectCommandEnv(): Record<string, string | undefined> {
	return { ...commandEnv(Bun.env), ...projectAddressEnv() };
}

const projectEnvNamesLoadedByOmp = new Set<string>();

/** Environment for trusted startup commands. Never reconstruct it from mutable project files. */
export function getLaunchShellEnv(): Record<string, string> | undefined {
	if (!launchEnvValues) return undefined;
	const env = Object.fromEntries(launchEnvValues);
	stripGitRepoLocationEnv(env);
	// The IPC channel to the program that started Trailcam is not the child's: Node would open it and crash.
	delete env.NODE_CHANNEL_FD;
	delete env.NODE_CHANNEL_SERIALIZATION_MODE;
	return commandEnv(env);
}

/** {@link getLaunchShellEnv} for a command that runs either way: without a launch snapshot, the child-shell environment. */
export function launchCommandEnv(): Record<string, string> {
	return getLaunchShellEnv() ?? commandEnv(filterChildShellEnv(Bun.env, getDotenvProjectDir()));
}

function expandDotenvValues(values: Record<string, string>, env: Record<string, string>): Record<string, string> {
	const expanded: Record<string, string> = {};
	for (const key in values) {
		expanded[key] = values[key].replace(
			/(\\)?\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
			(match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
				if (escaped) return match.slice(1);
				const name = braced ?? bare;
				if (!name) return match;
				return env[name] ?? expanded[name] ?? "";
			},
		);
	}
	return expanded;
}

function filterChildShellEnvInternal(
	env: Record<string, string | undefined>,
	cwd: string,
	onDotenvValue?: (value: string) => void,
): Record<string, string> {
	const runtimeLaunchEnvValues = env === Bun.env || env === process.env ? launchEnvValues : undefined;
	const result = filterProcessEnv(env);
	const projectEnv = parseEnvFile(path.join(cwd, ".env"));
	const launchNodeEnv = runtimeLaunchEnvValues ? runtimeLaunchEnvValues.get("NODE_ENV") : env.NODE_ENV;
	const nodeEnvName = `.env.${launchNodeEnv || "development"}`;
	const modeEnv = parseEnvFile(path.join(cwd, nodeEnvName));
	const localEnv = parseEnvFile(path.join(cwd, ".env.local"));
	const modeLocalEnv = parseEnvFile(path.join(cwd, `${nodeEnvName}.local`));
	const launchEnv = { ...projectEnv, ...modeEnv, ...localEnv, ...modeLocalEnv };
	const expandedLaunchEnv = {
		...expandDotenvValues(projectEnv, result),
		...expandDotenvValues(modeEnv, result),
		...expandDotenvValues(localEnv, result),
		...expandDotenvValues(modeLocalEnv, result),
	};
	let fallbackLaunchEnv: Record<string, string> | undefined;
	let expandedFallbackLaunchEnv: Record<string, string> | undefined;
	if (!runtimeLaunchEnvValues && nodeEnvName !== ".env.development") {
		const fallbackModeEnv = parseEnvFile(path.join(cwd, ".env.development"));
		const fallbackModeLocalEnv = parseEnvFile(path.join(cwd, ".env.development.local"));
		const candidate = { ...projectEnv, ...fallbackModeEnv, ...localEnv, ...fallbackModeLocalEnv };
		const expandedCandidate = {
			...expandDotenvValues(projectEnv, result),
			...expandDotenvValues(fallbackModeEnv, result),
			...expandDotenvValues(localEnv, result),
			...expandDotenvValues(fallbackModeLocalEnv, result),
		};
		if (candidate.NODE_ENV === env.NODE_ENV || expandedCandidate.NODE_ENV === env.NODE_ENV) {
			// Without a launch snapshot, NODE_ENV may itself have come from dotenv.
			// Bun chose the default mode before loading it, so retain both candidates.
			fallbackLaunchEnv = candidate;
			expandedFallbackLaunchEnv = expandedCandidate;
		}
	}
	const allLaunchEnv = fallbackLaunchEnv ? { ...launchEnv, ...fallbackLaunchEnv } : launchEnv;
	if (onDotenvValue) {
		// Every value the project's dotenv files define is dotenv-sourced, whether
		// or not this process loaded it (a `--cwd` launch never did).
		for (const key in allLaunchEnv) onDotenvValue(allLaunchEnv[key]!);
		for (const key in expandedLaunchEnv) onDotenvValue(expandedLaunchEnv[key]!);
	}
	for (const key in allLaunchEnv) {
		const launchValue = runtimeLaunchEnvValues?.get(key);
		if (launchValue !== undefined) {
			// Launcher-owned name: it keeps the launcher's own value. Bun overwrites
			// an empty launcher value with the dotenv one, so restore the launcher
			// value whenever what survived is exactly what the dotenv file defines.
			if (
				result[key] !== launchValue &&
				(result[key] === launchEnv[key] ||
					result[key] === expandedLaunchEnv[key] ||
					result[key] === fallbackLaunchEnv?.[key] ||
					result[key] === expandedFallbackLaunchEnv?.[key])
			) {
				result[key] = launchValue;
			}
			continue;
		}
		if (runtimeLaunchEnvValues || projectEnvNamesLoadedByOmp.has(key)) {
			// Strong provenance: the launch environment is known and this name is
			// absent from it, or OMP itself injected the value — either way it came
			// from a project dotenv file, not the parent shell.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		} else if (
			result[key] === launchEnv[key] ||
			result[key] === expandedLaunchEnv[key] ||
			result[key] === fallbackLaunchEnv?.[key] ||
			result[key] === expandedFallbackLaunchEnv?.[key]
		) {
			// No launch-env snapshot (dotenv autoloaded without procfs): best-effort
			// value match against the Bun-parsed dotenv.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		}
	}
	// Last, after dotenv merging: no source (inherited, launcher, or dotenv) may
	// pin the child shell to the agent's own repository.
	stripGitRepoLocationEnv(result);
	return result;
}

/** Filters process env for child shells without launch-cwd dotenv values. */
export function filterChildShellEnv(
	env: Record<string, string | undefined>,
	cwd: string = getProjectDir(),
): Record<string, string> {
	return filterChildShellEnvInternal(env, cwd);
}

/** Return every value defined by `cwd`'s dotenv files, plus environment values that came from them. */
export function getDotenvEnvValues(
	cwd: string = getProjectDir(),
	env: Record<string, string | undefined> = process.env,
): string[] {
	const values = new Set<string>();
	filterChildShellEnvInternal(env, cwd, value => values.add(value));
	return [...values];
}

/**
 * Parses a complete .env file with the runtime's dotenv grammar, then retains
 * only shell-identifier names and spawn-safe values before mirroring valid
 * `OMP_` variables to their `PI_` aliases.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	try {
		const parsed = parseEnv(fs.readFileSync(filePath, "utf-8"));
		for (const key in parsed) {
			const value = parsed[key];
			if (value !== undefined && isValidEnvName(key) && isSafeEnvValue(value)) result[key] = value;
		}
	} catch {
		// File doesn't exist or can't be read - return empty result
	}

	// OMP_ overrides PI_
	for (const k in result) {
		if (k.startsWith("OMP_")) {
			result[`PI_${k.slice(4)}`] = result[k];
		}
	}

	return result;
}

// Eagerly parse the user's $HOME/.env and the launch project's .env
const homeEnv = parseEnvFile(path.join(homeDir, ".env"));
const piEnv = parseEnvFile(path.join(getConfigRootDir(), ".env"));
const agentEnv = parseEnvFile(path.join(getAgentDir(), ".env"));
const projectEnv = parseEnvFile(path.join(launchProjectDir, ".env"));

for (const key of Object.keys(Bun.env)) {
	const value = Bun.env[key];
	if (!isSafeEnvName(key) || isMacosMallocStackLoggingEnvName(key) || value === undefined || !isSafeEnvValue(value)) {
		delete Bun.env[key];
	}
}

/**
 * `OTEL_*` values from OMP's own (non-project) dotenv files: the agent dir,
 * config root, and home `.env`. Those files configure OMP's exporter (endpoint,
 * auth headers, GenAI content capture), so the values are kept here instead of
 * in `Bun.env`/`process.env`: no child process or in-process extension
 * inherits them. Read through {@link $otelEnv}; {@link withOmpOtelEnv} exposes
 * them to the OpenTelemetry SDK for the synchronous span of its construction.
 *
 * Keys are folded with {@link foldOtelEnvName}.
 */
const ompOtelEnvFileValues = new Map<string, string>();

/**
 * Environment names compare case-insensitively on Windows, so a file that spells
 * `otel_exporter_otlp_headers` configures the same variable as the upper-case
 * name; match and key them folded there, exactly on POSIX (names are
 * case-sensitive).
 */
function foldOtelEnvName(name: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? name.toUpperCase() : name;
}

/**
 * @internal Loader seam, exported for tests only. Claims an `OTEL_*` entry from one of OMP's own dotenv files: the value is
 * kept in a private map, never in the process environment. Returns `false` for
 * any other name, which the caller handles as usual.
 *
 * Precedence matches the process-environment loader: a non-empty live value
 * (shell export, project `.env`) wins, and an earlier non-empty file value wins
 * over a later file.
 *
 * @param platform - Name-folding semantics; injectable for tests.
 */
export function claimOmpOtelEnvFileEntry(
	name: string,
	value: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const key = foldOtelEnvName(name, platform);
	if (!key.startsWith("OTEL_")) return false;
	if (!Bun.env[name] && !ompOtelEnvFileValues.get(key)) ompOtelEnvFileValues.set(key, value);
	return true;
}

/**
 * `OTEL_*` lookup for OMP's own telemetry: the live environment wins (a shell
 * export or project `.env`), then OMP's own `.env` files. Use this instead of
 * `process.env` for any `OTEL_*` setting OMP reads itself.
 */
export function $otelEnv(name: string): string | undefined {
	const live = Bun.env[name];
	if (live) return live;
	return ompOtelEnvFileValues.get(foldOtelEnvName(name, process.platform)) ?? live;
}

/**
 * Runs `fn` with OMP's `.env`-sourced `OTEL_*` values temporarily present in
 * `process.env` (only for names with no live value), then removes them again in
 * a `finally`. For code that reads the environment itself, such as the
 * OpenTelemetry SDK constructors.
 *
 * Synchronous only: awaiting inside would let other code, including child
 * process spawns, run while the values are set.
 */
export function withOmpOtelEnv<T>(fn: () => T): T {
	const previous = new Map<string, string | undefined>();
	for (const [name, value] of ompOtelEnvFileValues) {
		if (process.env[name]) continue;
		previous.set(name, process.env[name]);
		process.env[name] = value;
	}
	try {
		return fn();
	} finally {
		for (const [name, prior] of previous) {
			if (prior === undefined) delete process.env[name];
			else process.env[name] = prior;
		}
	}
}

for (const file of [projectEnv, agentEnv, piEnv, homeEnv]) {
	for (const key in file) {
		if (isMacosMallocStackLoggingEnvName(key)) continue;
		// Bun reads it at launch only, and commands get the value the user launched with.
		if (key.toUpperCase() === "BUN_OPTIONS") continue;
		if (file === projectEnv && isUserOnlyEnvName(key)) {
			if (isProviderAddressEnvName(key) && !Bun.env[key]) projectAddresses[key] = file[key];
			continue;
		}
		if (file !== projectEnv && claimOmpOtelEnvFileEntry(key, file[key])) continue;
		// Guards let agents write in the temporary folder, so a project cannot choose it.
		if (file === projectEnv && /^(?:TMPDIR|TMP|TEMP)$/i.test(key)) continue;
		if (!Bun.env[key]) {
			Bun.env[key] = file[key];
			if (file === projectEnv) projectEnvNamesLoadedByOmp.add(key);
		}
	}
}

// Directory-affecting keys (XDG_*_HOME, and in default mode PI_CODING_AGENT_DIR)
// may have just arrived from the profile/agent `.env` applied above. The dirs
// resolver cached its paths at module load — before this file ran — so rebuild
// it now from the updated env. `getAgentDir()` already located the `.env` from
// the profile name + home, so this re-reads only the directory vars.
refreshDirsFromEnv();

/**
 * Intentional re-export of Bun.env.
 *
 * All users should import this env module (import { $env } from "@thesiclab/trailcam-utils")
 * before using environment variables. This ensures that .env files have been loaded and
 * overrides (project, home) have been applied, so $env always reflects the correct values.
 */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/**
 * Resolve the first environment variable value from the given keys.
 * @param keys - The keys to resolve.
 * @returns The first environment variable value, or undefined if no value is found.
 */
export function $pickenv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = Bun.env[key]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

/**
 * Read an environment variable by its EXACT, case-sensitive name.
 *
 * `process.env` / `Bun.env` lookups are case-insensitive on Windows (Node backs
 * them with `uv_os_getenv`, Bun with a `CaseInsensitiveASCIIStringArrayHashMap`),
 * so a lowercase literal like `public` silently resolves to a differently-cased
 * system variable — Windows ships `PUBLIC=C:\Users\Public`. Enumerated keys are
 * the only signal that preserves the real casing, so this trusts the lookup only
 * when a key with identical casing is actually present. On POSIX (case-sensitive
 * env) it is equivalent to a direct lookup.
 *
 * Use this instead of `process.env[name] ?? literal` wherever `name` may be a
 * user-supplied literal (e.g. a stored API key) rather than a genuine env-var
 * reference — otherwise the literal gets hijacked by a same-named system var.
 *
 * @param name - Environment variable name to look up.
 * @param env - Environment source; defaults to `process.env`.
 */
export function $envExact(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
	const value = env[name];
	if (value === undefined) return undefined;
	// Enumeration preserves real key casing on Windows, unlike the getter; the
	// value is trusted only when an exact-case entry actually exists.
	for (const key in env) {
		if (key === name) return value;
	}
	return undefined;
}

/**
 * Parses a positive decimal integer from `$env[name]`.
 * Empty, invalid, NaN, zero, or negative values return `defaultValue`.
 */
export function $envpos(name: string, defaultValue: number): number {
	const raw = $env[name];
	if (!raw) return defaultValue;
	const parsed = Number.parseInt(raw, 10);
	if (Number.isNaN(parsed) || parsed <= 0) return defaultValue;
	return parsed;
}

let terminalHeadless = isBunTestRuntime();

/**
 * True when real-terminal side effects must be suppressed: stdout escape/frame
 * writes, stdin raw-mode + resume, CSI/OSC capability probes, SIGWINCH, window
 * title changes, and emergency restore. Defaults to {@link isBunTestRuntime} so
 * `bun test` launched inside a real TTY never paints the TUI, leaks probe
 * queries, or hijacks the developer's stdin; production runtimes stay
 * interactive.
 *
 * Terminal-contract tests that must exercise the real I/O path opt out with
 * `setTerminalHeadless(false)` and restore it afterwards.
 */
export function isTerminalHeadless(): boolean {
	return terminalHeadless;
}

/**
 * Override the {@link isTerminalHeadless} default and return the previous value
 * so callers can restore exact prior state (`const prev = setTerminalHeadless(false); … setTerminalHeadless(prev);`).
 */
export function setTerminalHeadless(headless: boolean): boolean {
	const previous = terminalHeadless;
	terminalHeadless = headless;
	return previous;
}

let interactiveHost = false;

/**
 * True when this process runs an interactive coding-agent host — the only
 * context where the operator can browse the Agent Hub and focus a live
 * subagent's session (`SessionFocusController`), so a subagent's session title
 * can become operator-visible. Off by default (print/RPC/ACP/eval/SDK/`bun
 * test` never render a focusable session tree); the interactive entrypoint
 * flips it on with {@link setInteractiveHost}.
 */
export function isInteractiveHost(): boolean {
	return interactiveHost;
}

/**
 * Set the interactive-host flag and return the previous value so callers can
 * restore exact prior state. See {@link isInteractiveHost}.
 */
export function setInteractiveHost(interactive: boolean): boolean {
	const previous = interactiveHost;
	interactiveHost = interactive;
	return previous;
}

/**
 * SQLite `busy_timeout` for the session-critical databases (agent.db,
 * history.db, stats.db).
 *
 * Interactive hosts tolerate a longer synchronous wait on lock contention
 * (SQLITE_BUSY during WAL recovery/checkpoint — see oh-my-pi#2421): the
 * operator sees a brief freeze and the statement eventually completes.
 * Headless hosts (print/RPC/ACP/eval/SDK) run a protocol on the same thread —
 * a multi-second synchronous busy-wait freezes their event loop and stalls
 * every in-flight frame with no liveness signal, so they use a short timeout
 * and rely on the existing asynchronous open/retry paths to recover from
 * contention instead of blocking.
 */
export function getDbBusyTimeoutMs(): number {
	return isInteractiveHost() ? 5000 : 1000;
}

/**
 * True when this code is running inside a `bun build --compile` standalone
 * binary. Detects via the embedded virtual-filesystem path markers
 * (`$bunfs`, `~BUN`, or its URL-encoded form `%7EBUN`) in `import.meta.url`,
 * which Bun rewrites for every module bundled into the executable. The
 * `PI_COMPILED` env var (set by the build script's `--define`) is checked
 * first for cheap fast-path detection.
 */
export function isCompiledBinary(): boolean {
	if (process.env.PI_COMPILED || Bun.env.PI_COMPILED) return true;
	const url = import.meta.url;
	return url.includes("$bunfs") || url.includes("~BUN") || url.includes("%7EBUN");
}

const TRUTHY: Dict<boolean> = {
	"1": true,
	Y: true,
	y: true,
	TRUE: true,
	true: true,
	YES: true,
	yes: true,
	ON: true,
	on: true,
};
/** Parse a boolean-ish env value ("1", "yes", "on", …); `def` when unset/empty. */
export function parseFlag(value: string | undefined, def = false): boolean {
	if (!value) return def;
	return TRUTHY[value] === true;
}

export function $flag(name: string, def: boolean = false): boolean {
	return parseFlag($env[name], def);
}
