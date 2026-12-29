import { errorMessage, getActiveProfile, getAgentDir, untilAborted } from "@thesiclab/trailcam-utils";
import { getLaunchShellEnv } from "@thesiclab/trailcam-utils/env";
import type { ModelRegistry } from "../config/model-registry";
import { OLLAMA_PROVIDER_ID } from "../config/ollama-address";
import { findScopedSettings, Settings } from "../config/settings";
import type { ExtensionAPI } from "../extensibility/extensions/types";
import { checkDoctorEssence } from "./doctor-essence";
import { checkDoctorBridge, checkDoctorInbox, checkDoctorKiosk } from "./doctor-local";
import { type DoctorProvider, inspectDoctorProvider } from "./doctor-provider";
import { type DoctorResult, doctorExitCode, formatDoctor, ok, problem, shellArg } from "./doctor-result";
import { type DoctorSource, checkDoctorTrust, walkDoctorSources } from "./doctor-trust";
import { describeInstall, findTrailcamInstalls, removeCommand } from "./installs";
import { launchHome, trustDisabled } from "./trust-store";
import { fetchTrailcamVersion } from "./update-notice";
import { TRAILCAM_VERSION } from "./version";

export { type DoctorResult, doctorExitCode, formatDoctor };

type Request = (url: string, init: RequestInit) => Promise<Response>;
const TIMEOUT_MS = 1_500;

export interface DoctorEnvironment {
	agentDir: string;
	home: string;
	cwd: string;
	entry?: string;
	profile?: string;
	processEnv?: NodeJS.ProcessEnv;
	version?: string;
	request?: Request;
	trustOff?: boolean;
	/** `/doctor` only: whether the Item 17 extension registered its commands in this session. */
	item17Loaded?: boolean;
	settings?: Settings;
	registry?: ModelRegistry;
	inspectProvider?: () => Promise<DoctorProvider | undefined>;
	walkSources?: () => Promise<readonly DoctorSource[]>;
	/** `--extension` paths this session was started with. */
	explicitExtensions?: readonly string[];
}

/** `GET <address without /v1>/api/tags`, as `/login` → Ollama checks it. */
async function probeOllama(
	baseUrl: string,
	headers: Record<string, string> | undefined,
	signal: AbortSignal,
	request: Request,
): Promise<void> {
	const url = `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/api/tags`;
	const response = await request(url, { headers, signal, redirect: "error" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const body: unknown = await response.json();
	if (!body || typeof body !== "object" || !("models" in body)) throw new Error("not an Ollama model list");
}

async function checkVersion(version: string, request: Request): Promise<DoctorResult> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	try {
		const latest = await untilAborted(signal, () =>
			fetchTrailcamVersion((url, init) => request(url, { ...init, signal })),
		);
		const order = Bun.semver.order(latest, version);
		if (order > 0) return problem(`Trailcam ${latest} is out (you have ${version})`, "trailcam update");
		return ok(
			order === 0 ? `Trailcam ${version} is the latest` : `Trailcam ${version} is newer than npm latest (${latest})`,
		);
	} catch {
		return problem(
			`Trailcam could not reach the npm registry${signal.aborted ? " (timed out after 1.5 s)" : ""}`,
			"check the network",
		);
	}
}

/** One `trailcam` on PATH is OK; more than one means updates may miss the copy the shell runs. */
function checkInstalls(processEnv: NodeJS.ProcessEnv, home: string): DoctorResult[] {
	const [first, ...others] = findTrailcamInstalls(processEnv, home);
	if (!first) return [];
	if (!others.length) return [ok(`One Trailcam on PATH: ${describeInstall(first)}`)];
	return [
		problem(
			`Trailcam is installed ${others.length + 1} times; your shell runs ${describeInstall(first)}`,
			others.map(other => removeCommand(other) ?? `remove ${other.bin} by hand`).join("; "),
		),
	];
}

async function checkProvider(
	inspect: () => Promise<DoctorProvider | undefined>,
	request: Request,
): Promise<DoctorResult> {
	let provider: DoctorProvider | undefined;
	try {
		provider = await inspect();
	} catch (error) {
		return problem(`Could not inspect the default model: ${errorMessage(error)}`, "review the default with /model");
	}
	if (!provider) return problem("No default model is available", "/model or trailcam login");
	const fix = `trailcam login ${shellArg(provider.provider)}`;
	if (provider.provider !== OLLAMA_PROVIDER_ID) {
		return provider.hasAuth
			? ok(`${provider.provider} has authentication`)
			: problem(`${provider.provider} has no authentication`, fix);
	}
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	const { baseUrl, headers } = provider;
	if (!baseUrl) return problem("Ollama has no saved address", fix);
	try {
		await untilAborted(signal, () => probeOllama(baseUrl, headers, signal, request));
		return ok("Ollama answered at its configured address");
	} catch (error) {
		const reason = signal.aborted ? "timed out after 1.5 s" : errorMessage(error);
		return problem(`Ollama did not answer at its configured address (${reason})`, fix);
	}
}

export async function runDoctor(env: DoctorEnvironment): Promise<DoctorResult[]> {
	const { agentDir, cwd, home, request = fetch, version = TRAILCAM_VERSION } = env;
	const settings =
		env.inspectProvider && env.walkSources
			? undefined
			: Promise.resolve().then(() => env.settings ?? Settings.loadReadOnly({ agentDir, cwd }));
	const results = await Promise.all([
		checkVersion(version, request),
		checkInstalls(env.processEnv ?? {}, home),
		checkProvider(
			env.inspectProvider ?? (async () => inspectDoctorProvider((await settings)!, agentDir, env.registry)),
			request,
		),
		Promise.resolve().then(() =>
			checkDoctorEssence({
				home,
				cwd,
				profile: env.profile,
				entry: env.entry ?? Bun.main,
				processEnv: env.processEnv ?? {},
			}),
		),
		checkDoctorTrust({
			home,
			cwd,
			trustOff: env.trustOff ?? env.processEnv?.TRAILCAM_EXTENSION_TRUST === "off",
			item17Loaded: env.item17Loaded,
			processEnv: env.processEnv ?? {},
			walk:
				env.walkSources ??
				(async () =>
					walkDoctorSources({
						home,
						cwd,
						agentDir,
						settings: (await settings)!,
						explicit: env.explicitExtensions,
					})),
		}),
		checkDoctorBridge(agentDir),
		checkDoctorKiosk(agentDir),
		checkDoctorInbox(agentDir),
	]);
	return results.flat();
}

export function localDoctorEnvironment(cwd = process.cwd()): DoctorEnvironment {
	return {
		cwd,
		agentDir: getAgentDir(),
		home: launchHome,
		profile: getActiveProfile(),
		processEnv: getLaunchShellEnv() ?? process.env,
		trustOff: trustDisabled,
	};
}

/** The `--extension` / `-e` paths in the command line that started this session. */
function launchExtensions(argv: readonly string[] = process.argv): string[] {
	const paths: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if ((arg === "--extension" || arg === "-e") && argv[i + 1]) paths.push(argv[++i]);
		else if (arg.startsWith("--extension=")) paths.push(arg.slice("--extension=".length));
	}
	return paths;
}

export function doctor(pi: ExtensionAPI): void {
	pi.registerCommand("doctor", {
		description: "Check Trailcam's setup and suggest fixes without making changes",
		icon: "trailcam",
		handler: async (_args, ctx) => {
			if (ctx.agent.kind !== "main") return;
			const results = await runDoctor({
				...localDoctorEnvironment(ctx.cwd),
				settings: findScopedSettings(ctx.cwd),
				registry: ctx.modelRegistry,
				explicitExtensions: launchExtensions(),
				item17Loaded: pi
					.getCommands()
					.some(command => command.source === "extension" && command.name === "approvals"),
			});
			ctx.ui.notify(formatDoctor(results), doctorExitCode(results) === 0 ? "info" : "warning");
		},
	});
}
