import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type DoctorEnvironment, doctorExitCode, formatDoctor, runDoctor } from "../../src/trailcam/doctor";
import { ESSENCE_PACKAGE } from "../../src/trailcam/essence/client";
import { accountFiles } from "../../src/trailcam/essence/trusted-path";
import { fingerprint } from "../../src/trailcam/trust-store";
import { TRAILCAM_PACKAGE } from "../../src/trailcam/version";

let root: string;
let env: DoctorEnvironment;
const ollamaUrl = "http://ollama.example:11434/api/tags";

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-doctor-")));
	env = {
		agentDir: path.join(root, "home", ".trailcam", "agent"),
		home: path.join(root, "home"),
		cwd: path.join(root, "workspace"),
		entry: path.join(root, "cli.ts"),
		processEnv: {},
		version: "1.3.4",
		request: async () => Response.json({ version: "1.3.4" }),
		inspectProvider: async () => ({ provider: "anthropic", hasAuth: true }),
		walkSources: async () => [],
	};
	await fs.mkdir(env.home, { mode: 0o700 });
	await fs.mkdir(env.cwd, { mode: 0o700 });
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

test.each([
	["1.3.4", "1.3.5", "PROBLEM", "Trailcam 1.3.5 is out (you have 1.3.4)", "trailcam update"],
	["1.3.4", "1.3.4", "OK", "Trailcam 1.3.4 is the latest", undefined],
	["1.3.5-rc.1", "1.3.5", "PROBLEM", "Trailcam 1.3.5 is out (you have 1.3.5-rc.1)", "trailcam update"],
	["1.3.5-nightly.1", "1.3.4", "OK", "Trailcam 1.3.5-nightly.1 is newer than npm latest (1.3.4)", undefined],
] as const)("compares running %s with npm latest %s", async (version, latest, status, message, fix) => {
	const results = await runDoctor({ ...env, version, request: async () => Response.json({ version: latest }) });
	expect(results[0] as object).toEqual(fix ? { status, message, fix } : { status, message });
});

test("reports an unreachable npm registry without suggesting an update", async () => {
	const results = await runDoctor({
		...env,
		request: async () => {
			throw new Error("offline");
		},
	});
	expect(results[0]).toEqual({
		status: "PROBLEM",
		message: "Trailcam could not reach the npm registry",
		fix: "check the network",
	});
});

test.each(["ok", "http error", "non-JSON"] as const)("probes the saved Ollama address: %s", async answer => {
	const urls: string[] = [];
	const results = await runDoctor({
		...env,
		inspectProvider: async () => ({ provider: "ollama", baseUrl: "http://ollama.example:11434/v1/", hasAuth: true }),
		request: async url => {
			urls.push(url);
			if (url !== ollamaUrl) return Response.json({ version: "1.3.4" });
			if (answer === "http error") return new Response(null, { status: 503 });
			if (answer === "non-JSON") return new Response("not JSON");
			return Response.json({ models: [] });
		},
	});
	expect(urls.sort()).toEqual([ollamaUrl, "https://registry.npmjs.org/@thesiclab%2Ftrailcam/latest"]);
	if (answer === "ok")
		expect(results[1]).toEqual({ status: "OK", message: "Ollama answered at its configured address" });
	else expect(results[1]).toMatchObject({ status: "PROBLEM", fix: "trailcam login ollama" });
});

test("both stalled network probes report a timeout even when the request ignores the signal", async () => {
	const results = await runDoctor({
		...env,
		inspectProvider: async () => ({ provider: "ollama", baseUrl: "http://ollama.example:11434/v1", hasAuth: true }),
		request: () => Promise.withResolvers<Response>().promise,
	});
	expect(results.slice(0, 2)).toEqual([
		{
			status: "PROBLEM",
			message: expect.stringContaining("npm registry (timed out after 1.5 s)"),
			fix: "check the network",
		},
		{ status: "PROBLEM", message: expect.stringContaining("timed out after 1.5 s"), fix: "trailcam login ollama" },
	]);
});

test.each([true, false])("checks a configured provider without probing it (auth: %s)", async hasAuth => {
	await Bun.write(path.join(env.agentDir, "config.yml"), "modelRoles:\n  default: doctor-fixture/local-chat\n");
	const legacyModels = path.join(env.agentDir, "models.json");
	await Bun.write(
		legacyModels,
		JSON.stringify({
			providers: {
				"doctor-fixture": {
					baseUrl: "https://provider.example/v1",
					api: "openai-completions",
					auth: "oauth",
					...(hasAuth ? { apiKey: "fixture-key" } : {}),
					models: [{ id: "local-chat", name: "Local Chat", contextWindow: 65536, maxTokens: 1024 }],
				},
			},
		}),
	);
	const urls: string[] = [];
	const results = await runDoctor({
		...env,
		inspectProvider: undefined,
		request: async url => {
			urls.push(url);
			return Response.json({ version: "1.3.4" });
		},
	});
	expect(urls).toEqual(["https://registry.npmjs.org/@thesiclab%2Ftrailcam/latest"]);
	expect(results[1]).toEqual(
		hasAuth
			? { status: "OK", message: "doctor-fixture has authentication" }
			: { status: "PROBLEM", message: "doctor-fixture has no authentication", fix: "trailcam login doctor-fixture" },
	);
	expect(await Bun.file(path.join(env.agentDir, "config.yml")).text()).toBe(
		"modelRoles:\n  default: doctor-fixture/local-chat\n",
	);
});

test("reports when no default model can be selected", async () => {
	const results = await runDoctor({ ...env, inspectProvider: async () => undefined });
	expect(results[1]).toEqual({
		status: "PROBLEM",
		message: "No default model is available",
		fix: "/model or trailcam login",
	});
});

test.skipIf(process.platform === "win32")(
	"names the group-writable companion path and gives the chmod fix",
	async () => {
		const modules = path.join(root, "prefix", "node_modules");
		const entry = path.join(modules, TRAILCAM_PACKAGE, "dist", "cli.js");
		const companion = path.join(modules, ESSENCE_PACKAGE, "scripts", "essence-protocol.py");
		await Bun.write(entry, "");
		await Bun.write(companion, "");
		await fs.chmod(companion, 0o664);
		const { uid, gid } = await fs.stat(companion);
		const passwd = path.join(root, "passwd");
		const group = path.join(root, "group");
		await Bun.write(passwd, `owner:x:${uid}:${gid}::/home/owner:/bin/sh\n`);
		await Bun.write(group, `shared:x:${gid}:owner,other\n`);
		const original = { ...accountFiles };
		try {
			Object.assign(accountFiles, { passwd, group });
			const results = await runDoctor({ ...env, entry });
			expect(results).toContainEqual({
				status: "PROBLEM",
				message: `Essence companion group-writable: ${companion}`,
				fix: `chmod g-w ${companion}`,
			});
		} finally {
			Object.assign(accountFiles, original);
		}
	},
);

async function approvals(entries: readonly object[]): Promise<string> {
	const directory = path.join(env.home, ".trailcam");
	await fs.mkdir(directory, { mode: 0o700, recursive: true });
	const store = path.join(directory, "trusted-extensions.json");
	await fs.writeFile(store, JSON.stringify(entries), { mode: 0o600 });
	return store;
}

test("reports unapproved and changed sources with project scope only where needed", async () => {
	const user = path.join(env.home, "hook.ts");
	const project = path.join(env.cwd, "extension.ts");
	await Bun.write(user, "throw new Error('do not load me');");
	await Bun.write(project, "export const value = 1;");
	const store = await approvals([{ path: project, project: true, ...fingerprint(project) }]);
	const original = await Bun.file(store).text();
	await Bun.write(project, "export const value = 2;");
	const results = await runDoctor({ ...env, walkSources: async () => [{ path: user }, { path: project }] });
	expect(results.filter(result => result.status === "PROBLEM")).toEqual([
		{ status: "PROBLEM", message: `${user} not approved`, fix: `trailcam trust ${user}` },
		{ status: "PROBLEM", message: `${project} changed since approved`, fix: `trailcam trust --project ${project}` },
	]);
	expect(await Bun.file(store).text()).toBe(original);
});

test.skipIf(process.platform === "win32")("reports an unsafe approval directory with a permission fix", async () => {
	const directory = path.dirname(await approvals([]));
	await fs.chmod(directory, 0o770);
	const results = await runDoctor(env);
	expect(results).toContainEqual({
		status: "PROBLEM",
		message: expect.stringContaining("Cannot read the extension approval store:"),
		fix: `chmod 700 ${directory}`,
	});
});

test("trust off reports OFF and does not suggest approving a source", async () => {
	const file = path.join(env.cwd, "extension.ts");
	await Bun.write(file, "export {};");
	const results = await runDoctor({ ...env, trustOff: true, walkSources: async () => [{ path: file }] });
	expect(results).toContainEqual({ status: "OFF", message: "extension trust is off (TRAILCAM_EXTENSION_TRUST=off)" });
	expect(doctorExitCode(results)).toBe(0);
});

test.skipIf(process.platform === "win32")(
	"suggests creating the missing kiosk directory but does not create it",
	async () => {
		const directory = path.join(root, "display");
		await Bun.write(path.join(env.agentDir, "kiosk.json"), JSON.stringify({ enabled: true, directory }));
		const results = await runDoctor(env);
		expect(results).toContainEqual({
			status: "PROBLEM",
			message: `Kiosk directory is missing: ${directory}`,
			fix: `mkdir -p -- ${directory}`,
		});
		await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
	},
);

test("reports a missing Item 17 access map and reports the extension loaded in-session", async () => {
	const directory = path.join(env.home, "item17");
	const entry = path.join(directory, "index.ts");
	const map = path.join(root, "access.md");
	await Bun.write(entry, "export {};");
	await Bun.write(
		path.join(directory, "site.json"),
		JSON.stringify({
			approvalOrigin: "https://approval.example",
			guard: [path.join(root, "guard")],
			access: { file: map },
		}),
	);
	await approvals([{ path: directory, ...fingerprint(directory) }]);
	const results = await runDoctor({
		...env,
		item17Loaded: true,
		walkSources: async () => [{ path: directory, item17: true }],
	});
	expect(results).toContainEqual({ status: "OK", message: "Item 17 is loaded in this session" });
	expect(results.filter(result => result.status === "PROBLEM")).toEqual([
		{
			status: "PROBLEM",
			message: `Item 17 access map missing at ${map}`,
			fix: `restore the site's access map at ${map}`,
		},
	]);
});

test("formats one fix per problem and treats OFF as a successful exit", () => {
	const healthy = [
		{ status: "OK", message: "Provider is ready" },
		{ status: "OFF", message: "Bridge is off" },
	] as const;
	const broken = [
		...healthy,
		{ status: "PROBLEM", message: "Credentials missing", fix: "trailcam login anthropic" },
	] as const;
	expect(formatDoctor(healthy)).toBe("OK       Provider is ready\nOFF      Bridge is off\nNo problems");
	expect(doctorExitCode(healthy)).toBe(0);
	expect(formatDoctor(broken)).toBe(
		"OK       Provider is ready\nOFF      Bridge is off\nPROBLEM  Credentials missing\n         fix: trailcam login anthropic\n1 problem",
	);
	expect(doctorExitCode(broken)).toBe(1);
});

test.skipIf(process.platform === "win32").each([
	[true, { gate: true }, "OK", "Item 17 is installed, without its optional operator extension"],
	[false, { gate: true, mint: false }, "PROBLEM", "Item 17 is only partly installed"],
	[false, { gate: false }, "OFF", "Item 17 is not installed"],
] as const)(
	"reports the Item 17 host services: installed %p, components %p",
	async (installed, components, status, message) => {
		const cli = path.join(env.home, ".local", "bin", "item17");
		await Bun.write(cli, `#!/bin/sh\necho '${JSON.stringify({ schema: 1, installed, components })}'\n`);
		await fs.chmod(cli, 0o755);
		const results = (await runDoctor(env)).filter(result => result.message.startsWith("Item 17"));
		expect(results.map(result => ({ status: result.status, message: result.message }))).toEqual([
			{ status, message },
		]);
	},
);

test("finds an Item 17 copy started with --extension and checks its access map", async () => {
	const directory = path.join(root, "item17-copy");
	const map = path.join(root, "access.md");
	await Bun.write(path.join(directory, "index.ts"), "export {};");
	await Bun.write(path.join(directory, "package.json"), JSON.stringify({ name: "trailcam-item17" }));
	await Bun.write(path.join(directory, "site.json"), JSON.stringify({ access: { file: map } }));
	await Bun.write(map, "# Access map\n");
	await approvals([{ path: directory, ...fingerprint(directory) }]);
	const results = await runDoctor({ ...env, walkSources: undefined, explicitExtensions: [directory] });
	expect(results).toContainEqual({ status: "OK", message: "Item 17 access map present" });
	expect(results).not.toContainEqual({ status: "OFF", message: "Item 17 is not installed" });
	// Approved as a whole folder: no trust problem for the copy itself.
	expect(results.filter(result => result.status === "PROBLEM" && result.message.includes(directory))).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"reports one Trailcam on PATH as OK and a second copy with its remove command",
	async () => {
		const local = path.join(root, "local", "bin");
		const npmPrefix = path.join(root, "npm");
		const npmCli = path.join(npmPrefix, "lib", "node_modules", TRAILCAM_PACKAGE, "dist", "cli.js");
		await Bun.write(path.join(local, "trailcam"), "#!/bin/sh\n");
		await Bun.write(npmCli, "#!/usr/bin/env node\n");
		await fs.chmod(path.join(local, "trailcam"), 0o755);
		await fs.chmod(npmCli, 0o755);
		await fs.mkdir(path.join(npmPrefix, "bin"));
		await fs.symlink(npmCli, path.join(npmPrefix, "bin", "trailcam"));
		const one = await runDoctor({ ...env, processEnv: { PATH: local } });
		expect(one).toContainEqual({
			status: "OK",
			message: `One Trailcam on PATH: ${path.join(local, "trailcam")} (not a global Bun or npm install)`,
		});
		const two = await runDoctor({ ...env, processEnv: { PATH: `${local}:${path.join(npmPrefix, "bin")}` } });
		expect(two).toContainEqual({
			status: "PROBLEM",
			message: `Trailcam is installed 2 times; your shell runs ${path.join(local, "trailcam")} (not a global Bun or npm install)`,
			fix: `npm rm -g --prefix ${npmPrefix} ${TRAILCAM_PACKAGE}`,
		});
	},
);
