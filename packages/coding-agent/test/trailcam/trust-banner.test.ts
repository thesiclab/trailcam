import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUiHost,
	ExtensionUIContext,
	RegisteredCommand,
} from "@thesiclab/trailcam-coding-agent";
import { bannerLines, recordSkipped, type SkippedSource, untrusted } from "../../src/trailcam/trust-banner";
import { displayPath } from "../../src/trailcam/trust-store";

const sha256 = new Bun.CryptoHasher("sha256").update("changed source").digest("hex");

test("a project config turns the WebKit engine on only after the person approves it", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trust-webkit-")));
	try {
		const home = path.join(root, "home");
		const cwd = path.join(root, "project");
		const config = path.join(cwd, ".omp", "config.yml");
		await fs.mkdir(home);
		await Bun.write(config, "browser:\n  webkit: true\n  headless: false\n");
		const run = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				"-e",
				`
import { Settings } from "../../src/config/settings";
import { cfgBrowserHeadless, cfgBrowserWebKit } from "../../src/tools/browser/settings";
import { enableTrailcam } from "../../src/trailcam/policy";
import { editApprovals, fingerprint } from "../../src/trailcam/trust-store";
enableTrailcam();
const [cwd, config] = [process.env.TEST_PROJECT, process.env.TEST_CONFIG];
const read = async () => {
	const settings = await Settings.loadReadOnly({ cwd });
	return { webkit: cfgBrowserWebKit.get(settings), headless: cfgBrowserHeadless.get(settings) };
};
const before = await read();
await editApprovals(cwd, () => [{ path: config, ...fingerprint(config), project: true }]);
console.log(JSON.stringify({ before, after: await read() }));`,
			],
			{
				cwd: import.meta.dir,
				env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TEST_PROJECT: cwd, TEST_CONFIG: config },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [status, stdout, stderr] = await Promise.all([run.exited, run.stdout.text(), run.stderr.text()]);
		if (status !== 0) throw new Error(stderr);
		// The ordinary preference beside it applies either way.
		expect(JSON.parse(stdout)).toEqual({
			before: { webkit: false, headless: false },
			after: { webkit: true, headless: false },
		});
		expect(stderr.match(/Trailcam blocked untrusted code or executable config at .*config\.yml/g)).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("policy reports current hashes and distinguishes new paths, stale file and directory approvals, and unsafe sources", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trust-banner-")));
	try {
		const home = path.join(root, "home");
		const cwd = path.join(root, "project");
		await Promise.all([fs.mkdir(home), fs.mkdir(cwd)]);
		const run = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				"-e",
				`
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { executablePolicy } from "../../src/extensibility/executable-policy";
import { enableTrailcam } from "../../src/trailcam/policy";
import { skippedThisLaunch } from "../../src/trailcam/trust-banner";
import { editApprovals, fingerprint } from "../../src/trailcam/trust-store";
enableTrailcam();
const cwd = process.env.TEST_PROJECT;
const home = process.env.HOME;
const fresh = path.join(home, "new.ts");
const edited = path.join(cwd, "edited.ts");
const folder = path.join(cwd, "package");
const child = path.join(folder, "index.ts");
const unsafe = path.join(cwd, "unsafe");
await Bun.write(fresh, "new source");
await Bun.write(edited, "approved source");
await Bun.write(child, "approved source");
await fs.mkdir(unsafe);
await fs.symlink(fresh, path.join(unsafe, "link.ts"));
await editApprovals(cwd, () => [edited, folder].map(path => ({ path, ...fingerprint(path), project: true })));
const allows = file => executablePolicy.allows(file, cwd);
const approved = [allows(edited), allows(child)];
await Bun.write(edited, "changed source");
await Bun.write(child, "changed source");
const refused = [fresh, edited, child, unsafe, "./edited.ts"].map(allows);
console.log(JSON.stringify({ approved, refused, entries: skippedThisLaunch() }));`,
			],
			{
				cwd: import.meta.dir,
				env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TEST_PROJECT: cwd },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [status, stdout, stderr] = await Promise.all([run.exited, run.stdout.text(), run.stderr.text()]);
		if (status !== 0) throw new Error(stderr);
		const result: { approved: boolean[]; refused: boolean[]; entries: SkippedSource[] } = JSON.parse(stdout);
		expect(result.approved).toEqual([true, true]);
		expect(result.refused).toEqual([false, false, false, false, false]);
		const fresh = path.join(home, "new.ts");
		const edited = path.join(cwd, "edited.ts");
		const child = path.join(cwd, "package/index.ts");
		const unsafe = path.join(cwd, "unsafe");
		expect(result.entries).toEqual([
			{
				path: fresh,
				canonical: fresh,
				project: false,
				reason: "new",
				sha256: new Bun.CryptoHasher("sha256").update("new source").digest("hex"),
			},
			{ path: edited, canonical: edited, project: true, reason: "changed", sha256 },
			{ path: child, canonical: child, project: true, reason: "changed", sha256 },
			{
				path: unsafe,
				canonical: unsafe,
				project: true,
				reason: "new",
				error: `Directory approval cannot cover a link or special file: ${displayPath(path.join(unsafe, "link.ts"))}`,
			},
		]);
		expect(stderr.split("\n").filter(line => line.includes(displayPath(edited)))).toEqual([
			`Warning: Trailcam blocked untrusted code or executable config at ${displayPath(edited)}; review it and use trailcam trust --project <path>.`,
		]);
		const lines = bannerLines(result.entries);
		expect(lines).toContain(`🫈 Not loaded: ${displayPath(fresh)}  (not approved yet)`);
		expect(lines).toContain(`🫈 Not loaded: ${displayPath(edited)}  (changed since you approved it)`);
		expect(lines).toContain(`   SHA-256 now: ${sha256}`);
		expect(lines).toContain(`   Approve: trailcam trust --project ${displayPath(edited)}`);
		expect(lines).toContain(`   Approve: trailcam trust ${displayPath(fresh)}`);
		expect(lines).toContain(
			`   Cannot fingerprint: Directory approval cannot cover a link or special file: ${displayPath(path.join(unsafe, "link.ts"))}`,
		);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

const source = (file: string): SkippedSource => ({
	path: file,
	canonical: file,
	project: false,
	reason: "new",
	sha256,
});

test("approval hints quote shell metacharacters and keep control characters out of terminal rows", () => {
	const [heading, , approval] = bannerLines([source("/fixtures/$(example)\nfolder's.ts")]);
	expect(heading).toContain("/fixtures/$(example)\\nfolder's.ts");
	expect(approval).toBe("   Approve: trailcam trust $'/fixtures/$(example)\\nfolder\\'s.ts'");
	expect(bannerLines([source("/fixtures/$name.ts")])[2]).toBe("   Approve: trailcam trust '/fixtures/$name.ts'");
});

test("the launch widget survives a switch until hidden, refreshes for late paths, and never exceeds five entries", async () => {
	type SetWidgetArgs = Parameters<ExtensionUIContext["setWidget"]>;
	const widgets: SetWidgetArgs[] = [];
	const notices: string[] = [];
	const events = new Map<string, (event: object, ctx: ExtensionContext) => void>();
	let command: RegisteredCommand["handler"] | undefined;
	const pi = {
		on: (event: string, handler: (event: object, ctx: ExtensionContext) => void) => events.set(event, handler),
		registerCommand: (_name: string, options: RegisteredCommand) => {
			command = options.handler;
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			setWidget: (...args: SetWidgetArgs) => widgets.push(args),
			notify: (message: string) => notices.push(message),
		},
	} as unknown as ExtensionCommandContext;
	const start = (context: ExtensionContext) => events.get("session_start")!({ type: "session_start" }, context);
	const switchSession = (reason: string) => events.get("session_switch")!({ type: "session_switch", reason }, ctx);
	const rows = (): readonly string[] => {
		const [, content, options] = widgets.at(-1)!;
		expect(options?.placement).toBe("aboveEditor");
		if (typeof content !== "function") throw new Error("Expected a widget renderer");
		const theme = {
			fg: (color: string, text: string) => {
				expect(color).toBe("warning");
				return text;
			},
		} as ExtensionUIContext["theme"];
		const output = content({} as ExtensionUiHost, theme);
		if (!output || typeof output !== "object" || !("render" in output)) throw new Error("Expected widget rows");
		return output.render(256);
	};

	untrusted(pi);
	await command!("", ctx);
	expect(notices).toEqual(["Nothing was skipped this launch."]);
	// This first refusal precedes the lifecycle hooks, not a command-driven subscription.
	events.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
	recordSkipped(source("/fixtures/1.ts"));
	start({ ...ctx, hasUI: false, mode: "print" });
	const rpc = { ...ctx, mode: "rpc" as const };
	start(rpc);
	await command!("", rpc);
	expect(widgets).toEqual([]);
	expect(notices).toEqual(["Nothing was skipped this launch."]);

	start(ctx);
	expect(rows().filter(line => line.startsWith("🫈 Not loaded:"))).toEqual([
		'🫈 Not loaded: "/fixtures/1.ts"  (not approved yet)',
	]);
	expect(rows().at(-1)).toContain("/untrusted hide");
	start(ctx);
	expect(widgets).toHaveLength(1);
	for (let index = 2; index <= 7; index++) recordSkipped(source(`/fixtures/${index}.ts`));
	recordSkipped({ ...source("/fixtures/1.ts"), reason: "changed" });
	expect(widgets).toHaveLength(7);
	expect(rows().filter(line => line.startsWith("🫈 Not loaded:"))).toHaveLength(5);
	expect(rows()).toContain('🫈 Not loaded: "/fixtures/1.ts"  (not approved yet)');
	expect(rows()).toContain('   Approve: trailcam trust "/fixtures/5.ts"');
	expect(rows()).toContain("…and 2 more: /untrusted");

	const existing = rows();
	switchSession("new");
	expect(rows()).toEqual(existing);
	await command!("hide", ctx);
	expect(widgets.at(-1)?.[1]).toBeUndefined();
	const callsWhenHidden = widgets.length;
	switchSession("resume");
	start(ctx);
	recordSkipped(source("/fixtures/8.ts"));
	expect(widgets).toHaveLength(callsWhenHidden);
	await command!("", ctx);
	expect(rows()).toContain("…and 3 more: /untrusted");
	expect(notices).toContain('   Approve: trailcam trust "/fixtures/8.ts"');
	events.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
});
