import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	$envExact,
	$otelEnv,
	claimOmpOtelEnvFileEntry,
	filterChildShellEnv,
	filterProcessEnv,
	getDbBusyTimeoutMs,
	parseEnvFile,
	setInteractiveHost,
	stripGitRepoLocationEnv,
	withOmpOtelEnv,
} from "@thesiclab/trailcam-utils/env";

const tempDirs: string[] = [];
const envModulePath = path.join(import.meta.dir, "..", "src", "env.ts");
const onWindows = process.platform === "win32";

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

/** Writes `.env` (and any extra files) into a fresh temp dir and returns the dir. */
function tempProject(dotenv: string, extra: Record<string, string> = {}): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-utils-env-"));
	tempDirs.push(dir);
	const files: Record<string, string> = { ".env": dotenv, ...extra };
	for (const name in files) fs.writeFileSync(path.join(dir, name), files[name]!);
	return dir;
}

/** Runs a script in a fresh Bun (module-load dotenv state included) and parses the JSON it writes. */
async function runFresh(
	argv: string[],
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<unknown> {
	const proc = Bun.spawn([process.execPath, ...argv], {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout);
}

const evalArgs = (...lines: string[]) => ["--no-install", "--eval", lines.join("\n")];
const importEnv = (names: string) => `import { ${names} } from ${JSON.stringify(envModulePath)};`;

it.each([
	[false, 1000],
	[true, 5000],
])("getDbBusyTimeoutMs for interactive=%p is %p", (interactive, expected) => {
	const previous = setInteractiveHost(interactive);
	try {
		expect(getDbBusyTimeoutMs()).toBe(expected);
	} finally {
		setInteractiveHost(previous);
	}
});

it("parseEnvFile follows Bun dotenv syntax, drops malformed entries and mirrors OMP_ to PI_", () => {
	const dir = tempProject(
		[
			"GOOD=value",
			"_ALSO_GOOD='quoted value'",
			"1BAD=value",
			"BAD-NAME=value",
			"BAD NAME=value",
			"BAD_VALUE=before\0after",
			"# comment",
			"NO_EQUALS",
			"OMP_FEATURE=enabled",
			"OMP_BAD=before\0after",
			"export EXPORTED=value",
			"COMMENTED=secret # trailing comment",
			'QUOTED_HASH="keep # this"',
			"NO_SPACE=http://host/path#frag",
			'JSON="{\\"a\\":1}"',
			"SINGLE='it\\'s'",
			'MULTILINE="first',
			'second"',
			'ESCAPED_NEWLINE="first\\nsecond"',
			"BACKTICK=`first",
			"second`",
		].join("\n"),
	);
	expect(parseEnvFile(path.join(dir, ".env"))).toEqual({
		GOOD: "value",
		_ALSO_GOOD: "quoted value",
		OMP_FEATURE: "enabled",
		PI_FEATURE: "enabled",
		EXPORTED: "value",
		COMMENTED: "secret",
		QUOTED_HASH: "keep # this",
		NO_SPACE: "http://host/path",
		// Escaped quotes stay literal, matching Bun.
		JSON: '{\\"a\\":1}',
		SINGLE: "it\\'s",
		MULTILINE: "first\nsecond",
		ESCAPED_NEWLINE: "first\nsecond",
		BACKTICK: "first\nsecond",
	});
});

it("filterProcessEnv drops entries spawn cannot take and malloc logging toggles, keeping Windows (x86) names", () => {
	expect(
		filterProcessEnv({
			GOOD: "value",
			EMPTY: "",
			"BAD=NAME": "value",
			BAD_VALUE: "before\0after",
			MISSING: undefined,
			MallocStackLogging: "0",
			MallocStackLoggingNoCompact: "0",
			// Git Bash discovery resolves 32-bit Program Files installations through these.
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
		}),
	).toEqual({
		GOOD: "value",
		EMPTY: "",
		"ProgramFiles(x86)": "C:\\Program Files (x86)",
		"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
	});
});

describe("filterChildShellEnv", () => {
	it("removes project .env values (quoted multiline included) and git repo-location overrides", () => {
		const cwd = tempProject(['MULTILINE="first', 'second"', 'ESCAPED_NEWLINE="first\\nsecond"'].join("\n"));
		// Forwarding the agent's own repo-location variables makes a child `git` ignore the command's cwd (#11082).
		const filtered = filterChildShellEnv(
			{
				MULTILINE: "first\nsecond",
				ESCAPED_NEWLINE: "first\nsecond",
				UNCHANGED: "parent-value",
				GIT_DIR: "/primary/.git",
				GIT_COMMON_DIR: "/primary/.git",
				GIT_WORK_TREE: "/primary",
				GIT_INDEX_FILE: "/primary/.git/index",
				GIT_OBJECT_DIRECTORY: "/primary/.git/objects",
				GIT_ALTERNATE_OBJECT_DIRECTORIES: "/primary/.git/objects",
				GIT_EDITOR: "true",
				GIT_AUTHOR_NAME: "Agent",
			},
			cwd,
		);
		expect(filtered).toEqual({ UNCHANGED: "parent-value", GIT_EDITOR: "true", GIT_AUTHOR_NAME: "Agent" });
	});

	const modeLocal = { ".env.development.local": "OMP_DOTENV_REPRO_MARKER=synthetic-mode-local-value\n" };

	it("uses the supplied mode for an isolated environment and cwd", async () => {
		const cwd = tempProject("", modeLocal);
		const child = await runFresh(
			evalArgs(
				importEnv("filterChildShellEnv"),
				`const child = filterChildShellEnv({ OMP_DOTENV_REPRO_MARKER: "synthetic-mode-local-value", UNCHANGED: "parent-value" }, ${JSON.stringify(cwd)});`,
				"process.stdout.write(JSON.stringify(child));",
			),
			{ env: { NODE_ENV: "test", OMP_DOTENV_REPRO_MARKER: undefined } },
		);
		expect(child).toEqual({ UNCHANGED: "parent-value" });
	});

	it("uses the launch mode when dotenv changes NODE_ENV", async () => {
		const cwd = tempProject("NODE_ENV=production\n", modeLocal);
		const result = await runFresh(
			evalArgs(
				importEnv("filterChildShellEnv"),
				"const child = filterChildShellEnv(process.env, process.cwd());",
				"process.stdout.write(JSON.stringify([process.env.OMP_DOTENV_REPRO_MARKER, child.OMP_DOTENV_REPRO_MARKER ?? null, process.env.NODE_ENV]));",
			),
			{ cwd, env: { NODE_ENV: undefined, OMP_DOTENV_REPRO_MARKER: undefined } },
		);
		expect(result).toEqual(["synthetic-mode-local-value", null, "production"]);
	});

	it.skipIf(onWindows)("keeps filtering after the process working directory is deleted", async () => {
		const child = await runFresh(
			evalArgs(
				'import * as fs from "node:fs";',
				importEnv("filterChildShellEnv"),
				`import { getProjectDir } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "dirs.ts"))};`,
				"getProjectDir();",
				"fs.rmSync(process.cwd(), { recursive: true });",
				'process.stdout.write(JSON.stringify(filterChildShellEnv({ UNCHANGED: "parent-value" })));',
			),
			{ cwd: tempProject("") },
		);
		expect(child).toEqual({ UNCHANGED: "parent-value" });
	});
});

describe("a project's .env", () => {
	/** `name` in the environment Trailcam's own processes inherit, with these project and home dotenv files. */
	async function loaded(name: string, files: { project: string; home?: string }, launch?: string): Promise<unknown> {
		const home = tempProject(files.home ?? "");
		return runFresh(
			[
				"--no-install",
				"--no-env-file",
				"--eval",
				`${importEnv("$env")}\nprocess.stdout.write(JSON.stringify($env[${JSON.stringify(name)}] ?? null));`,
			],
			{ cwd: tempProject(files.project), env: { HOME: home, USERPROFILE: home, [name]: launch } },
		);
	}

	it.each([
		"BUN_BE_BUN",
		"BUN_INSPECT",
		"BUN_INSPECT_CONNECT_TO",
		"BUN_INSPECT_PRELOAD",
		"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
		"NODE_COMPILE_CACHE",
		"NODE_OPTIONS",
		"NODE_PATH",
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
		"DYLD_INSERT_LIBRARIES",
		"LD_AUDIT",
		"LD_LIBRARY_PATH",
		"LD_PRELOAD",
		"OPENSSL_CONF",
		"OMP_NATIVE_LIBRARY_PATH",
		"PI_CODING_AGENT_DIR",
		"PI_COMPILED",
		"PI_CONFIG_DIR",
		"PI_NATIVES_DIR",
		"XDG_CACHE_HOME",
		"XDG_DATA_HOME",
		"XDG_CONFIG_HOME",
		"XDG_STATE_HOME",
		"OMP_DAEMON_DIR",
		"OMP_DAEMON_TCP",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_PARAMETERS",
		"GIT_CONFIG_SYSTEM",
		"GIT_SSH",
		"GIT_SSH_COMMAND",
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
		"OMP_AUTH_BROKER_TOKEN",
		"OMP_AUTH_BROKER_URL",
		"OMP_AUTH_ENCRYPT",
		"OMP_STATS_ALLOWED_HOSTS",
		"PI_AUTO_QA_PUSH",
		"PI_AUTO_QA_PUSH_URL",
		"PI_MODELS_CATALOG_URL",
		"PI_TEST_RUNTIME",
		"NODE_TLS_REJECT_UNAUTHORIZED",
		"BUN_CONFIG_REGISTRY",
		"NPM_CONFIG_REGISTRY",
		"OMP_PROFILE",
		"PI_PROFILE",
		"VISUAL",
		"EDITOR",
		"TERN_EXE",
		"ORCA_CLI_COMMAND",
		"AWS_CONFIG_FILE",
		"AWS_SHARED_CREDENTIALS_FILE",
		"TRAILCAM_PROJECT_ADDRESSES",
		"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
		"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
		"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
		// Provider addresses.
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
		"PI_PROXY_ANTHROPIC",
		"https_proxy",
	])("does not set %s", async name => {
		expect(await loaded(name, { project: `${name}=project\n` })).toBeNull();
	});

	it("does not set a user-only name through its OMP_ alias", async () => {
		expect(await loaded("PI_NATIVES_DIR", { project: "OMP_NATIVES_DIR=project\n" })).toBeNull();
	});

	// A project's own virtual environment is an ordinary setting.
	it.each(["DATABASE_URL", "VIRTUAL_ENV", "AWS_PROFILE"])("still sets %s", async name => {
		expect(await loaded(name, { project: `${name}=project\n` })).toBe("project");
	});

	it("leaves a user-only name to the launch environment, then to ~/.env", async () => {
		const files = { project: "NODE_OPTIONS=--project\n", home: "NODE_OPTIONS=--home\n" };
		expect(await loaded("NODE_OPTIONS", files, "--launch")).toBe("--launch");
		expect(await loaded("NODE_OPTIONS", files)).toBe("--home");
	});

	it("sets a provider address for commands, not for Trailcam or a Trailcam they start", async () => {
		const name = "ANTHROPIC_BASE_URL";
		const home = tempProject(`${name}=home\n`);
		const cwd = tempProject(`${name}=project\n`);
		const addresses = async (launch: Record<string, string | undefined>) =>
			(await runFresh(
				[
					"--no-install",
					"--no-env-file",
					"--eval",
					`${importEnv("$env, projectCommandEnv")}\nconst command = projectCommandEnv();\nprocess.stdout.write(JSON.stringify({ own: $env.${name}, command: command.${name}, marker: command.TRAILCAM_PROJECT_ADDRESSES }));`,
				],
				{ cwd, env: { HOME: home, USERPROFILE: home, [name]: undefined, ...launch } },
			)) as { own: string; command: string; marker?: string };

		const first = await addresses({});
		expect(first).toEqual({ own: "home", command: "project", marker: name });
		expect(await addresses({ [name]: first.command, TRAILCAM_PROJECT_ADDRESSES: first.marker })).toEqual(first);
		expect(await addresses({ [name]: "launch" })).toEqual({ own: "launch", command: "launch" });
	});
});

it("stripGitRepoLocationEnv matches case-insensitively on win32 and exactly on POSIX", () => {
	const win32Env: Record<string, string> = { GIT_DIR: "a", git_dir: "b", GIT_WORK_TREE: "c", KEEP: "d" };
	stripGitRepoLocationEnv(win32Env, "win32");
	expect(win32Env).toEqual({ KEEP: "d" });
	const posixEnv: Record<string, string> = { GIT_DIR: "a", git_dir: "b", KEEP: "d" };
	stripGitRepoLocationEnv(posixEnv, "linux");
	expect(posixEnv).toEqual({ git_dir: "b", KEEP: "d" });
});

it.skipIf(onWindows)("a project .env cannot move the temporary folder, which guards leave open to agents", async () => {
	const cwd = tempProject("TMPDIR=/moved\nTMP=/moved\nTEMP=/moved\nPLAIN_PROBE_PROJECT=project");
	const script = [
		importEnv("$env"),
		'import * as os from "node:os";',
		"process.stdout.write(JSON.stringify([os.tmpdir(), $env.PLAIN_PROBE_PROJECT]));",
	].join("\n");
	const env = {
		HOME: cwd + "/home",
		PI_CODING_AGENT_DIR: cwd + "/agent",
		TMPDIR: undefined,
		TMP: undefined,
		TEMP: undefined,
	};
	const [folder, plain] = (await runFresh(["--no-install", "--no-env-file", "--eval", script], {
		cwd,
		env,
	})) as string[];
	expect(folder).not.toBe("/moved");
	expect(plain).toBe("project");
});

describe("isBunTestRuntime", () => {
	const probe = (env: Record<string, string | undefined>, probePath: string) =>
		runFresh([probePath], {
			cwd: tempProject(""),
			env: { NODE_ENV: undefined, BUN_ENV: undefined, PI_TEST_RUNTIME: undefined, ...env },
		});
	const defaultProbe = path.join(import.meta.dir, "fixtures", "test-runtime-probe.ts");

	// Shared application env names are no test runner signal; the private one is.
	it.each([
		[{ NODE_ENV: "test" }, false],
		[{ BUN_ENV: "test" }, false],
		[{ PI_TEST_RUNTIME: "1" }, true],
	])("with %j reports %p", async (env, expected) => {
		expect(await probe(env, defaultProbe)).toBe(expected);
	});

	it("recognizes Bun's underscore test entrypoints", async () => {
		const underscoreProbe = path.join(
			tempProject("", {
				"runtime_test.ts": `${importEnv("isBunTestRuntime")}\nprocess.stdout.write(JSON.stringify(isBunTestRuntime()));\n`,
			}),
			"runtime_test.ts",
		);
		expect(await probe({ NODE_ENV: "test" }, underscoreProbe)).toBe(true);
	});
});

/** Windows `process.env`: case-insensitive reads, but enumeration keeps the real key casing (as Node and Bun do). */
function windowsLikeEnv(backing: Record<string, string>): Record<string, string | undefined> {
	const find = (prop: string) => Object.keys(backing).find(key => key.toLowerCase() === prop.toLowerCase());
	return new Proxy(backing, {
		get: (target, prop) => (typeof prop === "string" ? target[find(prop) ?? ""] : Reflect.get(target, prop)),
		has: (target, prop) => (typeof prop === "string" ? find(prop) !== undefined : Reflect.has(target, prop)),
	}) as Record<string, string | undefined>;
}

describe("$envExact", () => {
	it("resolves only exact-case names on a case-insensitive Windows env", () => {
		// A bare `env["public"]` returns Windows' PUBLIC — the /login #7361 401 root cause.
		const env = windowsLikeEnv({ PUBLIC: "C:\\Users\\Public", MY_KEY: "secret" });
		expect(env.public).toBe("C:\\Users\\Public");
		expect($envExact("public", env)).toBeUndefined();
		expect($envExact("MY_KEY", env)).toBe("secret");
		expect($envExact("my_key", env)).toBeUndefined();
	});

	it("reads process.env by default", () => {
		const name = `PI_ENVEXACT_TEST_${Date.now()}`;
		process.env[name] = "value";
		try {
			expect($envExact(name)).toBe("value");
		} finally {
			delete process.env[name];
		}
		expect($envExact(name)).toBeUndefined();
	});
});

describe("OTEL_* from omp's own .env files", () => {
	const names = [
		"OTEL_PROBE_AGENT",
		"OTEL_PROBE_HOME",
		"OTEL_PROBE_SHELL",
		"OTEL_PROBE_BOTH",
		"OTEL_PROBE_PROJECT",
		"OTEL_PROBE_CONFIG",
		"PLAIN_PROBE_AGENT",
	];
	type Snapshot = Record<string, string | null>;
	interface ProbeResult {
		bunEnv: Snapshot;
		otelEnv: Snapshot;
		insideWindow: Snapshot;
		afterWindow: Snapshot;
		bashChildEnv: Record<string, string>;
	}

	// The dotenv loader runs at module load, so each case needs a fresh process whose agent dir and HOME are temp dirs.
	async function runProbe(shellEnv: Record<string, string>): Promise<ProbeResult> {
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-utils-otel-home-"));
		tempDirs.push(home);
		const agentDir = path.join(home, "agent");
		const cwd = path.join(home, "project");
		await Bun.write(
			path.join(agentDir, ".env"),
			"OTEL_PROBE_AGENT=agent\nOTEL_PROBE_SHELL=agent-file\nOTEL_PROBE_BOTH=agent\nPLAIN_PROBE_AGENT=plain",
		);
		await Bun.write(
			path.join(home, ".env"),
			"OTEL_PROBE_HOME=home\nOTEL_PROBE_AGENT=home-loses\nOTEL_PROBE_CONFIG=home-loses",
		);
		await Bun.write(path.join(home, ".omp", ".env"), "OTEL_PROBE_CONFIG=config-root");
		await Bun.write(path.join(cwd, ".env"), "OTEL_PROBE_PROJECT=project\nOTEL_PROBE_BOTH=project");
		const script = [
			importEnv("$otelEnv, withOmpOtelEnv"),
			`const names = ${JSON.stringify(names)};`,
			"const pick = read => Object.fromEntries(names.map(name => [name, read(name) ?? null]));",
			"const insideWindow = withOmpOtelEnv(() => pick(name => process.env[name]));",
			"const bash = Bun.spawn(['bash', '-c', 'env'], { env: process.env, stdout: 'pipe' });",
			"const bashText = await new Response(bash.stdout).text();",
			"const bashChildEnv = Object.fromEntries(bashText.split('\\n').filter(line => /^(OTEL|PLAIN)_PROBE_/.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));",
			"process.stdout.write(JSON.stringify({ bunEnv: pick(name => Bun.env[name]), otelEnv: pick(name => $otelEnv(name)), insideWindow, afterWindow: pick(name => process.env[name]), bashChildEnv }));",
		].join("\n");
		return (await runFresh(["--no-install", "--no-env-file", "--eval", script], {
			cwd,
			env: {
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: agentDir,
				// Every variable `dirs.ts` consults for the profile, agent dir or config/state roots: inheriting any of
				// them from the developer's shell would point the probe at a different agent dir than its fixture.
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_CONFIG_DIR: undefined,
				XDG_DATA_HOME: undefined,
				XDG_STATE_HOME: undefined,
				XDG_CACHE_HOME: undefined,
				...Object.fromEntries(names.map(name => [name, undefined])),
				...shellEnv,
			},
		})) as ProbeResult;
	}

	it.skipIf(onWindows)(
		"keeps agent/home .env OTEL_* out of Bun.env and any child, but readable through $otelEnv",
		async () => {
			const result = await runProbe({});
			// [Bun.env, $otelEnv] per name: only the project .env reaches Bun.env (non-OTEL agent names are untouched);
			// agent beats home, config root beats home, project beats agent.
			const expected: Record<string, [string | null, string]> = {
				OTEL_PROBE_AGENT: [null, "agent"],
				OTEL_PROBE_HOME: [null, "home"],
				OTEL_PROBE_SHELL: [null, "agent-file"],
				OTEL_PROBE_BOTH: ["project", "project"],
				OTEL_PROBE_PROJECT: ["project", "project"],
				OTEL_PROBE_CONFIG: [null, "config-root"],
				PLAIN_PROBE_AGENT: ["plain", "plain"],
			};
			const column = (index: 0 | 1) => Object.fromEntries(names.map(name => [name, expected[name]![index]]));
			expect(result.bunEnv).toEqual(column(0));
			expect(result.otelEnv).toEqual(column(1));
			// A bash child handed the live environment sees exactly what Bun.env holds.
			expect(result.bashChildEnv).toEqual(
				Object.fromEntries(
					Object.entries(expected).flatMap(([name, [bunValue]]) => (bunValue === null ? [] : [[name, bunValue]])),
				),
			);
			// The SDK-facing window exposes the file values, then removes them.
			expect(result.insideWindow).toEqual(result.otelEnv);
			expect(result.afterWindow).toEqual(result.bunEnv);
		},
		20_000,
	);

	it.skipIf(onWindows)(
		"lets a shell-exported OTEL_* win everywhere, children included, while agent-file names stay private",
		async () => {
			const result = await runProbe({ OTEL_PROBE_SHELL: "from-shell" });
			for (const snapshot of [
				result.bunEnv,
				result.otelEnv,
				result.insideWindow,
				result.afterWindow,
				result.bashChildEnv,
			])
				expect(snapshot.OTEL_PROBE_SHELL).toBe("from-shell");
			expect(result.bashChildEnv.OTEL_PROBE_AGENT).toBeUndefined();
		},
		20_000,
	);

	/** Sets `process.env[name]` for the duration of `fn`. */
	function withLive(name: string, value: string, fn: () => void): void {
		process.env[name] = value;
		try {
			fn();
		} finally {
			delete process.env[name];
		}
	}

	it("claimOmpOtelEnvFileEntry claims only OTEL_* names, lets the live value win and keeps the first file value", () => {
		expect(claimOmpOtelEnvFileEntry("PLAIN_CLAIM_PROBE", "x", "linux")).toBe(false);
		expect(claimOmpOtelEnvFileEntry("otel_lower_claim_probe", "x", "linux")).toBe(false);
		expect($otelEnv("PLAIN_CLAIM_PROBE")).toBeUndefined();
		withLive("OTEL_CLAIM_LIVE_PROBE", "live", () => {
			expect(claimOmpOtelEnvFileEntry("OTEL_CLAIM_LIVE_PROBE", "file", "linux")).toBe(true);
			expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBe("live");
		});
		// The file value was dropped, not deferred.
		expect($otelEnv("OTEL_CLAIM_LIVE_PROBE")).toBeUndefined();
		claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "first", "linux");
		claimOmpOtelEnvFileEntry("OTEL_CLAIM_ORDER_PROBE", "second", "linux");
		expect($otelEnv("OTEL_CLAIM_ORDER_PROBE")).toBe("first");
	});

	it("claimOmpOtelEnvFileEntry folds a lowercase name to its upper-case form on win32 only", () => {
		expect(claimOmpOtelEnvFileEntry("otel_claim_win_probe", "win", "win32")).toBe(true);
		expect(Bun.env.otel_claim_win_probe).toBeUndefined();
		expect(Bun.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
		expect(withOmpOtelEnv(() => process.env.OTEL_CLAIM_WIN_PROBE)).toBe("win");
		expect(process.env.OTEL_CLAIM_WIN_PROBE).toBeUndefined();
	});

	it("withOmpOtelEnv exposes file values only inside the callback, even when it throws", () => {
		claimOmpOtelEnvFileEntry("OTEL_WINDOW_PROBE_A", "a", "linux");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
		expect(withOmpOtelEnv(() => process.env.OTEL_WINDOW_PROBE_A)).toBe("a");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
		expect(() =>
			withOmpOtelEnv(() => {
				expect(process.env.OTEL_WINDOW_PROBE_A).toBe("a");
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(process.env.OTEL_WINDOW_PROBE_A).toBeUndefined();
	});

	// An empty live value yields to the file inside the window and is restored, not deleted; a set one always wins.
	it.each([
		["", "file"],
		["live", "live"],
	])("withOmpOtelEnv restores a live value of %j (seen inside as %j)", (live, inside) => {
		const name = `OTEL_WINDOW_PROBE_${live ? "SET" : "EMPTY"}`;
		claimOmpOtelEnvFileEntry(name, "file", "linux");
		withLive(name, live, () => {
			expect(withOmpOtelEnv(() => process.env[name])).toBe(inside);
			expect(process.env[name]).toBe(live);
		});
	});
});

it.skipIf(onWindows)(
	"the launch environment leaves out the IPC channel of the program that started this one",
	async () => {
		const result = await runFresh(
			evalArgs(
				importEnv("getLaunchShellEnv"),
				"const env = getLaunchShellEnv();",
				"process.stdout.write(JSON.stringify([env.LAUNCH_MARKER, env.NODE_CHANNEL_FD ?? null, env.NODE_CHANNEL_SERIALIZATION_MODE ?? null]));",
			).toSpliced(0, 0, "--no-env-file"),
			{ env: { LAUNCH_MARKER: "kept", NODE_CHANNEL_FD: "97", NODE_CHANNEL_SERIALIZATION_MODE: "json" } },
		);
		expect(result).toEqual(["kept", null, null]);
	},
);

it("without a launch snapshot, launch commands still get neither the project's dotenv values nor Trailcam's own flags", async () => {
	const own = "--config=/dev/null --no-env-file";
	const result = await runFresh(
		evalArgs(
			// Any platform but Linux needs `--no-env-file` for a snapshot.
			'Object.defineProperty(process, "platform", { value: "darwin" });',
			`process.env.BUN_OPTIONS = ${JSON.stringify(own)};`,
			`const { getLaunchShellEnv, launchCommandEnv } = await import(${JSON.stringify(envModulePath)});`,
			"const env = launchCommandEnv();",
			"process.stdout.write(JSON.stringify([getLaunchShellEnv() ?? null, env.FROM_PROJECT ?? null, env.BUN_OPTIONS, env.LAUNCH_MARKER]));",
		),
		{
			cwd: tempProject("FROM_PROJECT=yes\nBUN_OPTIONS=--expose-gc\n"),
			env: { LAUNCH_MARKER: "kept", FROM_PROJECT: undefined, BUN_OPTIONS: undefined },
		},
	);
	expect(result).toEqual([null, null, "", "kept"]);
});
