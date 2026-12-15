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
const RELEASES_API = "https://api.github.com/repos/thesiclab/trailcam/releases";
const RC = /^\d+\.\d+\.\d+-rc\.\d+$/;

/** What to install: an npm registry spec or a GitHub release tarball. */
export interface UpdateSource {
	/** `@thesiclab/trailcam@latest`, `@thesiclab/trailcam@1.3.3`, or a tarball URL. */
	spec: string;
	/** For the plan line: "the latest release", "1.3.3", "release candidate 1.3.5-rc.1", "the nightly". */
	label: string;
	/** The package version, when known before installing. */
	version?: string;
	/** The GitHub RC tag without its leading v, which may differ from the package version. */
	rcVersion?: string;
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

interface GithubRelease {
	tag_name: string;
	prerelease: boolean;
	draft: boolean;
	assets: { name: string }[];
}

function rcSource(release: GithubRelease): UpdateSource {
	const tag = release.tag_name;
	const rcVersion = tag.slice(1);
	const stable = rcVersion.slice(0, rcVersion.lastIndexOf("-"));
	// Older GitHub prereleases packaged the full RC version.
	const version = [stable, rcVersion].find(v => release.assets.some(asset => asset.name === `trailcam-${v}.tgz`));
	if (!version) throw new Error(`Release candidate ${rcVersion} has no Trailcam tarball.`);
	return {
		spec: `${RELEASES}/${tag}/trailcam-${version}.tgz`,
		label: `release candidate ${rcVersion}`,
		version,
		rcVersion,
	};
}

async function fetchReleaseData<T>(endpoint: string, request: Request): Promise<T> {
	const response = await request(`${RELEASES_API}${endpoint}`, {
		headers: { accept: "application/vnd.github+json" },
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for the release request.`);
	return response.json() as Promise<T>;
}

async function resolveRc(request: Request, version?: string): Promise<UpdateSource> {
	if (version !== undefined) {
		const bare = version.replace(/^v/, "");
		if (!RC.test(bare) || !isSemver(bare)) {
			throw new Error(`${version} is not a release candidate version like 1.3.9-rc.1.`);
		}
		const release = await fetchReleaseData<GithubRelease>(`/tags/v${bare}`, request);
		if (release.tag_name !== `v${bare}` || !release.prerelease || release.draft) {
			throw new Error(`No published release candidate found for ${bare}.`);
		}
		return rcSource(release);
	}
	const releases = await fetchReleaseData<GithubRelease[]>("?per_page=50", request);
	const candidates = releases.filter(release => {
		const bare = release.tag_name.slice(1);
		return (
			release.prerelease && !release.draft && release.tag_name.startsWith("v") && RC.test(bare) && isSemver(bare)
		);
	});
	if (candidates.length === 0) throw new Error("No release candidate found on GitHub.");
	return rcSource(candidates.sort((a, b) => Bun.semver.order(b.tag_name.slice(1), a.tag_name.slice(1)))[0]);
}

export async function resolveUpdateSource(channel: ChannelRequest, request: Request = fetch): Promise<UpdateSource> {
	if ([channel.rc, channel.nightly, channel.version !== undefined].filter(Boolean).length > 1)
		throw new Error("Pick one of --rc, --nightly and --version.");
	if (channel.rcVersion !== undefined && !channel.rc) throw new Error(`Unexpected argument: ${channel.rcVersion}`);
	if (channel.nightly) return { spec: `${RELEASES}/nightly/trailcam-nightly.tgz`, label: "the nightly" };
	if (channel.rc) return resolveRc(request, channel.rcVersion);
	if (channel.version !== undefined) {
		const version = channel.version.replace(/^v/, "");
		if (RC.test(version)) return resolveRc(request, version);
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
	if (source.rcVersion && source.version && !options.force) {
		const order = Bun.semver.order(source.version, TRAILCAM_VERSION);
		// RCs with the same final package version can still contain different code.
		if (order < 0 || (order === 0 && source.version === source.rcVersion)) {
			write(
				`You run Trailcam ${TRAILCAM_VERSION}; release candidate ${source.rcVersion} is not newer. Nothing changed (--force installs it anyway).\n`,
			);
			return 0;
		}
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
