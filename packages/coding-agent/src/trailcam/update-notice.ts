import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isSemver, TRAILCAM_PACKAGE, TRAILCAM_VERSION } from "./version";

export const TRAILCAM_REGISTRY = "https://registry.npmjs.org";
/** How often a running session checks again after the launch check. */
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 1_500;

type RegistryRequest = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchTrailcamVersion(request: RegistryRequest = fetch): Promise<string> {
	const response = await request(`${TRAILCAM_REGISTRY}/${TRAILCAM_PACKAGE.replace("/", "%2F")}/latest`, {
		credentials: "omit",
		redirect: "error",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Trailcam registry returned HTTP ${response.status}`);
	const manifest: unknown = await response.json();
	if (!manifest || typeof manifest !== "object" || !("version" in manifest) || !isSemver(manifest.version)) {
		throw new Error("Trailcam registry returned an invalid version");
	}
	return manifest.version;
}

export function trailcamUpdateMessage(version: string): string | undefined {
	if (Bun.semver.order(version, TRAILCAM_VERSION) > 0) return `Trailcam ${version} is out: run trailcam update`;
}

export function realpath(p: string): string {
	try {
		return fsSync.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/** Bun's global install directory, which holds the global `package.json` and `node_modules`. */
export function bunGlobalDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
	return env.BUN_INSTALL_GLOBAL_DIR || path.join(env.BUN_INSTALL || path.join(home, ".bun"), "install", "global");
}

/** Whether the running entry file lives in Bun's global `node_modules`. */
export function isBunGlobalEntry(entry: string, bunGlobal: string): boolean {
	const relative = path.relative(realpath(path.join(bunGlobal, "node_modules")), realpath(entry));
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

interface InstallOptions {
	/** The running Trailcam entry file (`Bun.main`). */
	entry: string;
	/** The Bun running Trailcam. */
	bun: string;
	npm: string | undefined;
	force: boolean;
	env?: NodeJS.ProcessEnv;
	home?: string;
}

/**
 * The command that installs Trailcam's `latest` with the manager that owns the running copy.
 * Installing a Bun copy with npm leaves the Bun copy first on PATH, on the old version.
 */
export function trailcamInstallArgs({
	entry,
	bun,
	npm,
	force,
	env = process.env,
	home = os.homedir(),
}: InstallOptions): string[] {
	const latest = `${TRAILCAM_PACKAGE}@latest`;
	const registry = `--registry=${TRAILCAM_REGISTRY}`;
	if (isBunGlobalEntry(entry, bunGlobalDir(env, home))) {
		// `--registry` overrides bunfig and .npmrc; `--no-cache` skips a stale `latest` manifest.
		return [bun, "add", "--global", "--no-cache", registry, latest, ...(force ? ["--force"] : [])];
	}
	if (!npm) throw new Error("npm not found in PATH; install npm to update Trailcam.");
	// npm prefers a configured `@scope:registry` over `--registry`, so pin both to the registry `--check` reads.
	const scope = TRAILCAM_PACKAGE.slice(0, TRAILCAM_PACKAGE.indexOf("/"));
	return [
		npm,
		"install",
		"--global",
		latest,
		registry,
		`--${scope}:registry=${TRAILCAM_REGISTRY}`,
		...(force ? ["--force"] : []),
	];
}

/**
 * One registry check that shows each newer release once: `notify` gets the notice the first time a
 * version newer than the running one, and than any already shown, comes back. Failures are silent.
 */
export function createTrailcamUpdateCheck(
	notify: (notice: string) => void,
	request: RegistryRequest = fetch,
): () => Promise<void> {
	let shown = TRAILCAM_VERSION;
	return async () => {
		try {
			const version = await fetchTrailcamVersion(request);
			if (Bun.semver.order(version, shown) <= 0) return;
			shown = version;
			notify(trailcamUpdateMessage(version)!);
		} catch {
			// The notice must not interrupt a session on an offline system; the next check tries again.
		}
	};
}

interface CheckOptions {
	/** A terminal launch of the `trailcam` command (not print, protocol or piped runs). */
	interactive: boolean;
	/** The Check for Updates setting, read before every check so turning it off stops them. */
	enabled: () => boolean;
	notify: (notice: string) => void;
	env?: NodeJS.ProcessEnv;
	request?: RegistryRequest;
}

/**
 * Check the registry now, in the background, and every {@link UPDATE_CHECK_INTERVAL_MS} after it,
 * showing each newer release once in this session. Never installs anything. Returns a stop.
 */
export function startTrailcamUpdateChecks({
	interactive,
	enabled,
	notify,
	env = process.env,
	request = fetch,
}: CheckOptions): () => void {
	if (!interactive || env.CI !== undefined || env.TRAILCAM_NO_UPDATE_CHECK === "1") return () => {};
	const check = createTrailcamUpdateCheck(notify, request);
	const run = (): void => {
		if (enabled()) void check();
	};
	run();
	const timer = setInterval(run, UPDATE_CHECK_INTERVAL_MS);
	// The checks never keep the process alive on their own.
	timer.unref();
	return () => clearInterval(timer);
}
