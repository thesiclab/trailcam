import * as path from "node:path";
import {
	classifyInstall,
	describeInstall,
	duplicateInstallReport,
	findTrailcamInstalls,
	removeCommand,
	type TrailcamInstall,
} from "./installs";
import { TRAILCAM_REGISTRY } from "./update-notice";
import { isSemver, TRAILCAM_PACKAGE, TRAILCAM_VERSION } from "./version";

const RELEASES = "https://github.com/thesiclab/trailcam/releases/download";
const RELEASES_API = "https://api.github.com/repos/thesiclab/trailcam/releases?per_page=50";
const RC = /^\d+\.\d+\.\d+-rc\.\d+$/;

/** What to install: an npm registry spec or a GitHub release tarball. */
export interface UpdateSource {
	/** `@thesiclab/trailcam@latest`, `@thesiclab/trailcam@1.3.3`, or a tarball URL. */
	spec: string;
	/** For the plan line: "the latest release", "1.3.3", "release candidate 1.3.5-rc.1", "the nightly". */
	label: string;
	/** The rc version, when it is known before installing. */
	version?: string;
}

export interface ChannelRequest {
	rc: boolean;
	/** `--rc <version>`. */
	rcVersion?: string;
	nightly: boolean;
	/** `--version <version>`. */
	version?: string;
}

type Request = (url: string, init: RequestInit) => Promise<Response>;

export function rcSource(version: string): UpdateSource {
	const bare = version.replace(/^v/, "");
	if (!RC.test(bare)) throw new Error(`${version} is not a release candidate version like 1.3.5-rc.1.`);
	return { spec: `${RELEASES}/v${bare}/trailcam-${bare}.tgz`, label: `release candidate ${bare}`, version: bare };
}

/** The newest `vX.Y.Z-rc.N` GitHub prerelease. */
export async function newestRc(request: Request = fetch): Promise<string> {
	const response = await request(RELEASES_API, {
		headers: { accept: "application/vnd.github+json" },
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for the release list.`);
	const releases = (await response.json()) as { tag_name?: unknown }[];
	const versions = releases
		.map(release => (typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : ""))
		.filter(version => RC.test(version));
	if (versions.length === 0) throw new Error("No release candidate found on GitHub.");
	return versions.sort((a, b) => Bun.semver.order(b, a))[0];
}

export async function resolveUpdateSource(channel: ChannelRequest, request: Request = fetch): Promise<UpdateSource> {
	if ([channel.rc, channel.nightly, channel.version !== undefined].filter(Boolean).length > 1)
		throw new Error("Pick one of --rc, --nightly and --version.");
	if (channel.rcVersion !== undefined && !channel.rc) throw new Error(`Unexpected argument: ${channel.rcVersion}`);
	if (channel.nightly) return { spec: `${RELEASES}/nightly/trailcam-nightly.tgz`, label: "the nightly" };
	if (channel.rc) return rcSource(channel.rcVersion ?? (await newestRc(request)));
	if (channel.version !== undefined) {
		const version = channel.version.replace(/^v/, "");
		if (RC.test(version)) return rcSource(version);
		if (!isSemver(version)) throw new Error(`${channel.version} is not a Trailcam version like 1.3.4.`);
		return { spec: `${TRAILCAM_PACKAGE}@${version}`, label: version, version };
	}
	return { spec: `${TRAILCAM_PACKAGE}@latest`, label: "the latest release" };
}

/** The command that installs `source` with the manager that owns `install`. */
export function installArgs(
	install: TrailcamInstall,
	source: UpdateSource,
	tools: { bun: string; npm: string | undefined },
	force: boolean,
): string[] {
	const url = source.spec.startsWith("https://");
	const registry = `--registry=${TRAILCAM_REGISTRY}`;
	const forced = force ? ["--force"] : [];
	if (install.manager === "bun") {
		// `--registry` overrides bunfig and .npmrc; `--no-cache` skips a stale `latest` manifest.
		return [tools.bun, "add", "--global", "--no-cache", ...(url ? [] : [registry]), source.spec, ...forced];
	}
	if (install.manager === "npm") {
		if (!tools.npm) throw new Error("npm not found in PATH; install npm to update this npm copy of Trailcam.");
		// npm prefers a configured `@scope:registry` over `--registry`, so pin both to the registry `--check` reads.
		const scope = TRAILCAM_PACKAGE.slice(0, TRAILCAM_PACKAGE.indexOf("/"));
		// npm 12 refuses a tarball URL on the command line unless remote installs are allowed.
		const from = url ? ["--allow-remote=all"] : [registry, `--${scope}:registry=${TRAILCAM_REGISTRY}`];
		return [tools.npm, "install", "--global", "--prefix", install.root!, source.spec, ...from, ...forced];
	}
	throw new Error(
		`This Trailcam (${install.target}) is not a global Bun or npm install, so trailcam update cannot update it. Install with https://trailcam.sh instead.`,
	);
}

export interface UpdateOptions extends ChannelRequest {
	force: boolean;
	/** The running Trailcam entry file (`Bun.main`). */
	entry: string;
	bun: string;
	npm: string | undefined;
	env?: NodeJS.ProcessEnv;
	home?: string;
	request?: Request;
	write?: (text: string) => void;
	spawn?: (argv: string[]) => Promise<number>;
}

async function inherit(argv: string[]): Promise<number> {
	return Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
}

/** `trailcam update`: install the asked-for release with the running copy's manager. Returns the exit code. */
export async function runTrailcamUpdate(options: UpdateOptions): Promise<number> {
	const { env = process.env, home, write = text => process.stdout.write(text), spawn = inherit } = options;
	const installs = findTrailcamInstalls(env, home);
	const running = classifyInstall(options.entry, undefined, env, home);
	// One copy is one manager's global install; a copy no manager owns is its file.
	const isRunning = (install: TrailcamInstall) =>
		running.manager
			? install.manager === running.manager && install.root === running.root
			: install.target === running.target;
	const first = installs[0];
	if (first && !isRunning(first)) {
		const command = removeCommand(running);
		write(
			`Not updating: this Trailcam, ${describeInstall(installs.find(isRunning) ?? running)}, is not the one your shell runs.\n` +
				`trailcam runs ${describeInstall(first)}, so updating this copy would not change what you run.\n` +
				`Run plain trailcam update to update that one.${command ? ` Remove this copy with:\n  ${command}` : ""}\n`,
		);
		return 1;
	}
	const report = duplicateInstallReport(installs);
	if (report) write(`${report}\n`);

	const source = await resolveUpdateSource(options, options.request);
	if (
		source.version &&
		!options.force &&
		RC.test(source.version) &&
		Bun.semver.order(source.version, TRAILCAM_VERSION) <= 0
	) {
		write(
			`You run Trailcam ${TRAILCAM_VERSION}; the newest release candidate, ${source.version}, is not newer. Nothing changed (--force installs it anyway).\n`,
		);
		return 0;
	}
	const install = { ...running, bin: first?.bin };
	const argv = installArgs(install, source, { bun: options.bun, npm: options.npm }, options.force);
	const owner = install.manager === "bun" ? "Bun" : "npm";
	const shown = [path.basename(argv[0]), ...argv.slice(1)].join(" ");
	write(`Updating the ${owner} copy at ${install.bin ?? install.target} to ${source.label}:\n  ${shown}\n`);
	const status = await spawn(argv);
	if (status !== 0) {
		write(`The ${owner} install failed (exit ${status}). Nothing else changed.\n`);
		return status;
	}
	const now = findTrailcamInstalls(env, home)[0];
	if (!now?.bin) {
		write("Updated, but no trailcam is on PATH: open a new terminal and run trailcam --version.\n");
		return 0;
	}
	write("trailcam --version:\n");
	return spawn([now.bin, "--version"]);
}
