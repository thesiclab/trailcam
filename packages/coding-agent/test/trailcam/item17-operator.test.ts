import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { TempDir } from "@thesiclab/trailcam-utils";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { checkItem17Scope, checkSkippedItem17, item17Factory } from "../../src/trailcam/item17-operator";
import { fingerprint } from "../../src/trailcam/trust-store";
import { EventBus } from "../../src/utils/event-bus";

async function fixture(root: string, mode?: string) {
	const cwd = path.join(root, "project");
	const dir = path.join(root, "operator profile");
	await fs.mkdir(cwd);
	await fs.mkdir(dir);
	const entry = path.join(dir, "index.ts");
	const manifest = path.join(dir, "package.json");
	const site = path.join(dir, "site.json");
	await Bun.write(entry, 'throw new Error("The external entry was evaluated");');
	await Bun.write(
		manifest,
		JSON.stringify({ name: "trailcam-item17", omp: { extensions: ["./index.ts"] }, trailcamItem17: mode }),
	);
	const settings = {
		approvalOrigin: "https://approval.example.org",
		windowShortcut: "ctrl+alt+p",
		guard: [
			process.execPath,
			"-e",
			`const {session_id} = JSON.parse(await Bun.stdin.text());console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"Site guard: "+session_id}}))`,
		],
	};
	await Bun.write(site, JSON.stringify(settings));
	const reviewed = [{ path: dir, ...fingerprint(dir) }]; // in memory, not the launch user's trust store
	return { cwd, dir, entry, manifest, site, reviewed };
}

test("the bundled operator uses the reviewed shortcut and guard on the first call, not a later site edit", async () => {
	using tmp = TempDir.createSync("operator-guard-");
	const { cwd, entry, site, reviewed } = await fixture(tmp.path(), "bundled");
	const factory = (await item17Factory(entry, cwd, () => reviewed))?.factory;
	if (typeof factory !== "function") throw Error("Expected the bundled operator");
	// A prepared factory can be rebound in a subagent. It must not reopen the executable configuration there.
	await Bun.write(site, "{}");
	const bound = await loadExtensionFromFactory(factory, cwd, new EventBus(), new ExtensionRuntime());
	expect(bound.shortcuts.has("ctrl+alt+p")).toBe(true);
	const guards = bound.handlers.get("tool_call") ?? [];
	expect(guards).toHaveLength(1);
	expect(
		await guards[0](
			{ toolName: "read", input: { path: "report" }, toolCallId: "first" },
			{ cwd, sessionManager: { getSessionId: () => "first" } },
		),
	).toEqual({ block: true, reason: "Site guard: first" });
	await expect(item17Factory(entry, cwd, () => reviewed)).rejects.toThrow("reviewed operator directory");
	expect(() => checkSkippedItem17(entry, cwd, false, () => reviewed)).toThrow("changed since approval");
	checkSkippedItem17(entry, cwd, true, () => reviewed); // an unapproved project cannot claim a user operator
});

test("directory admission covers the config and implementation, including for a custom operator", async () => {
	using tmp = TempDir.createSync("operator-trust-");
	const { cwd, dir, entry, manifest, site, reviewed } = await fixture(tmp.path());
	await expect(item17Factory(entry, cwd, () => [])).rejects.toThrow("reviewed operator directory");
	await expect(
		item17Factory(entry, cwd, () => [
			{ path: entry, ...fingerprint(entry) },
			{ path: site, ...fingerprint(site) },
		]),
	).rejects.toThrow("reviewed operator directory");
	expect(() => checkItem17Scope(entry, cwd, true, () => reviewed)).toThrow("project-scoped");
	checkItem17Scope(entry, cwd, true, () => reviewed.map(approval => ({ ...approval, project: true })));
	expect(await item17Factory(entry, cwd, () => reviewed)).toEqual({ approval: reviewed[0].sha256 });
	await Bun.write(
		entry,
		'export default pi => pi.registerCommand("site-command", {description:"Site command",handler(){}});',
	);
	await expect(item17Factory(entry, cwd, () => reviewed)).rejects.toThrow("reviewed operator directory");
	await Bun.write(manifest, JSON.stringify({ name: "trailcam-item17", trailcamItem17: "custom" }));
	const custom = fingerprint(dir);
	expect(await item17Factory(entry, cwd, () => [{ path: dir, ...custom }])).toEqual({ approval: custom.sha256 });
});

test("a custom operator adopts bundled Hermes only after the migration is reviewed", async () => {
	using tmp = TempDir.createSync("operator-hermes-");
	const { cwd, dir, entry, manifest, site, reviewed } = await fixture(tmp.path());
	expect((await item17Factory(entry, cwd, () => reviewed))?.factory).toBeUndefined();
	const settings = await Bun.file(site).json();
	await Bun.write(site, JSON.stringify({ ...settings, hermesDispatcher: [process.execPath] }));
	await Bun.write(manifest, JSON.stringify({ ...(await Bun.file(manifest).json()), trailcamItem17: "bundled" }));
	await expect(item17Factory(entry, cwd, () => reviewed)).rejects.toThrow("reviewed operator directory");
	const migrated = [{ path: dir, ...fingerprint(dir) }];
	const selected = await item17Factory(entry, cwd, () => migrated);
	if (!selected?.factory) throw new Error("Expected the bundled operator");
	// Rebinding uses the reviewed configuration, never an unreviewed executable from disk.
	await Bun.write(site, JSON.stringify(settings));
	const bound = await loadExtensionFromFactory(selected.factory, cwd, new EventBus(), new ExtensionRuntime());
	expect(bound.commands.has("hermes")).toBe(true);
	expect(bound.handlers.get("tool_call")).toHaveLength(1);
	expect(bound.shortcuts.has("ctrl+alt+p")).toBe(true);
});

test("a similarly named folder is not an opt-in and links inside an approved directory are refused", async () => {
	using tmp = TempDir.createSync("operator-selection-");
	const { cwd, dir, entry, site, reviewed } = await fixture(tmp.path(), "bundled");
	const unrelated = path.join(cwd, "item17", "index.ts");
	await Bun.write(unrelated, "export default () => {};");
	expect(await item17Factory(unrelated, cwd, () => [])).toBeUndefined();
	await fs.rename(site, path.join(tmp.path(), "elsewhere.json"));
	await fs.symlink(path.join(tmp.path(), "elsewhere.json"), path.join(dir, "site.json"));
	await expect(item17Factory(entry, cwd, () => reviewed)).rejects.toThrow(/link|reviewed operator directory/);
});

test("optional MCP metadata stays local to a stock operator, despite a stale ancestor approval", async () => {
	using tmp = TempDir.createSync("operator-stock-");
	const { cwd, dir, entry } = await fixture(tmp.path());
	const old: Record<string, string> = JSON.parse(
		gunzipSync(await fs.readFile(path.join(import.meta.dir, "fixtures/item17-legacy.json.gz"))).toString(),
	);
	for (const [name, text] of Object.entries(old)) await Bun.write(path.join(dir, name), text);
	await Bun.write(path.join(dir, ".mcp.json"), '{"mcpServers":{}}');
	const ancestor = { path: tmp.path(), ...fingerprint(tmp.path()) };
	const narrower = { path: dir, ...fingerprint(dir) };
	// Nothing in the approved operator changed; only the unrelated ancestor can no longer be fingerprinted.
	await fs.symlink(cwd, path.join(tmp.path(), "project-link"));
	const selection = await item17Factory(entry, cwd, () => [ancestor, narrower]);
	expect(typeof selection?.factory).toBe("function");
	expect(selection?.approval).toBe(narrower.sha256);
});

test("a missing declared guard stops both configured-directory and explicit-directory launches", async () => {
	using tmp = TempDir.createSync("operator-missing-");
	const { cwd, dir, entry, manifest } = await fixture(tmp.path(), "custom");
	// Legacy custom manifests can use pi instead of omp. Neither lane may drop this guard.
	await Bun.write(manifest, JSON.stringify({ name: "trailcam-item17", pi: { extensions: ["./index.ts"] } }));
	await fs.rename(entry, path.join(dir, "saved-index.ts"));
	const run = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--no-install",
			"-e",
			`
import { enterProductCli } from "../../src/extensibility/executable-policy";
import { loadSessionExtensions } from "../../src/extensibility/extensions/session-discovery";
import { Settings } from "../../src/config/settings";
import { EventBus } from "../../src/utils/event-bus";
enterProductCli(undefined);
const dir = process.env.TEST_OPERATOR, cwd = process.env.TEST_PROJECT;
const settings = await Settings.loadReadOnly({cwd});
const errors = [];
for (const explicit of [true,false]) {
 const roots = {mode: explicit ? "explicit-only" : "merge", explicit: explicit ? [dir] : [], configured: explicit ? [] : [dir], configuredLevel:"user"};
 try { await loadSessionExtensions({extensionRoots:()=>roots}, cwd, settings, new EventBus()); errors.push(null); }
 catch (err) { errors.push(err.message); }
}
console.log(JSON.stringify(errors));`,
		],
		{
			cwd: import.meta.dir,
			env: {
				HOME: tmp.path(),
				USERPROFILE: tmp.path(),
				PATH: process.env.PATH,
				TEST_OPERATOR: dir,
				TEST_PROJECT: cwd,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [status, out, err] = await Promise.all([run.exited, run.stdout.text(), run.stderr.text()]);
	if (status !== 0) throw new Error(err);
	expect(JSON.parse(out)).toEqual([
		expect.stringContaining("reviewed operator directory"),
		expect.stringContaining("reviewed operator directory"),
	]);
});

test("worker sessions bind the parent's reviewed guard before their first call and refuse stale or out-of-scope copies", async () => {
	using tmp = TempDir.createSync("operator-worker-");
	const { cwd, dir } = await fixture(tmp.path(), "bundled");
	const env = { HOME: tmp.path(), USERPROFILE: tmp.path(), PATH: process.env.PATH };
	const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
	const trust = Bun.spawn([launcher, "trust", dir], {
		cwd,
		env,
		stdin: new Blob(["y\n"]),
		stdout: "pipe",
		stderr: "pipe",
	});
	if ((await trust.exited) !== 0) throw new Error(await trust.stderr.text());
	const run = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--no-install",
			path.join(import.meta.dir, "fixtures/item17-worker-bind.ts"),
			dir,
			cwd,
		],
		{ cwd, env, stdout: "pipe", stderr: "pipe", timeout: 25_000 },
	);
	const [status, out, err] = await Promise.all([run.exited, run.stdout.text(), run.stderr.text()]);
	if (status !== 0) throw new Error(err || `Worker test exited ${status}`);
	expect(JSON.parse(out)).toEqual({
		allowedScope: [{ block: true, reason: "Site guard: worker" }],
		projectScope: expect.stringContaining("reviewed operator directory"),
		changed: expect.stringContaining("reviewed operator directory"),
	});
}, 30_000);

test("ambient discovery skips an unapproved operator but stops when an approved one's declared entry disappears", async () => {
	using tmp = TempDir.createSync("operator-ambient-");
	const { cwd, dir } = await fixture(tmp.path(), "bundled");
	const agentDir = path.join(tmp.path(), "test-agent");
	const ambient = path.join(agentDir, "extensions", "operator");
	await fs.mkdir(path.dirname(ambient), { recursive: true });
	await fs.rename(dir, ambient);
	const env = {
		HOME: tmp.path(),
		USERPROFILE: tmp.path(),
		PATH: process.env.PATH,
		TEST_AGENT: agentDir,
		TEST_PROJECT: cwd,
	};
	const launch = async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				"-e",
				`
import { loadCapability } from "../../src/discovery";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { enableTrailcam } from "../../src/trailcam/policy";
enableTrailcam();
const cwd = process.env.TEST_PROJECT;
try {
 const found = await loadCapability("extension-modules", {cwd,agentDir:process.env.TEST_AGENT,providers:["native"]});
 const loaded = await loadExtensions(found.items.map(item => item.path),cwd);
 console.log(JSON.stringify({loaded:loaded.extensions.length,errors:loaded.errors}));
} catch (err) {console.log(JSON.stringify({refusal:err.message}));}`,
			],
			{ cwd: import.meta.dir, env, stdout: "pipe", stderr: "pipe" },
		);
		const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		if (code !== 0) throw new Error(err);
		return JSON.parse(out);
	};
	const entry = path.join(ambient, "index.ts");
	const saved = path.join(ambient, "saved-index.ts");
	expect(await launch()).toEqual({ loaded: 0, errors: [] });
	await fs.rename(entry, saved);
	expect(await launch()).toEqual({ loaded: 0, errors: [] });
	await fs.rename(saved, entry);
	const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
	const trust = Bun.spawn([launcher, "trust", ambient], {
		cwd,
		env,
		stdin: new Blob(["y\n"]),
		stdout: "pipe",
		stderr: "pipe",
	});
	if ((await trust.exited) !== 0) throw new Error(await trust.stderr.text());
	await fs.rename(entry, saved);
	expect(await launch()).toEqual({ refusal: expect.stringContaining("Item 17 directory changed since approval") });
}, 20_000);
