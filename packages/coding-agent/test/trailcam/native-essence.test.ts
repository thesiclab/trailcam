import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	companionEntry,
	decodeDescription,
	decodeReply,
	decodeStore,
	EssenceClient,
	ESSENCE_PACKAGE,
} from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { chooseEssence } from "../../src/trailcam/essence/native";
import { accountFiles } from "../../src/trailcam/essence/trusted-path";

// E3 owns this public data. Test-only path also supports testing an unreleased local pair offline.
const fixturePath =
	process.env.ESSENCE_TEST_WIRE ??
	path.resolve(import.meta.dir, "../../../../node_modules", ESSENCE_PACKAGE, "contracts/v1/onboarding.json");
test.skipIf(!process.env.ESSENCE_TEST_WIRE && !fs.existsSync(fixturePath))(
	"public companion wire examples pass the host decoders",
	() => {
		const { fixtures } = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
		for (const { request, response } of fixtures) {
			if (!response.ok) {
				expect(() => decodeReply(response, request.id)).toThrow(
					expect.objectContaining({ code: response.error.code }),
				);
			} else {
				const result = decodeReply(response, request.id);
				if (request.op === "describe") expect(decodeDescription(result).protocol.major).toBe(request.v);
				else expect(decodeStore(result).format).toBe(response.result.format);
			}
		}
	},
);
const engine = {
	packageVersion: "0.0.0-test",
	protocol: { major: 1, minor: 9 },
	storeFormats: { read: [0, 1], write: [1] },
	capabilities: { store: 1 },
};
const fail = (code: string) => expect.objectContaining({ code });
test("accept additional minor fields but reject incompatible engines and mismatched replies", async () => {
	const handshake = (result: unknown) =>
		new EssenceClient(async r => {
			expect(r).toMatchObject({ op: "describe", args: {}, v: 1 });
			return { v: 1, id: r.id, ok: true, result };
		}).describe();
	expect(await handshake({ ...engine, extra: true })).toMatchObject(engine);
	await expect(handshake({ ...engine, protocol: { major: 2, minor: 0 } })).rejects.toThrow(
		fail("unsupported_protocol"),
	);
	await expect(handshake({ ...engine, capabilities: { store: 2 } })).rejects.toThrow(fail("capability"));
	expect(() => decodeReply({ v: 1, id: "other", ok: true, result: engine }, "expected")).toThrow(fail("transport"));
});
let temp: string;
let profile: EssenceProfile;
let cwd: string;
const systemAccounts = { ...accountFiles };
/** Writes passwd/group fixtures for the temp dir's owner and group; `members` are listed in /etc/group. */
function accounts(members: string) {
	const st = fs.statSync(temp);
	fs.writeFileSync(accountFiles.passwd, `me:x:${st.uid}:${st.gid}::/home/me:/bin/sh\n`);
	fs.writeFileSync(accountFiles.group, `me:x:${st.gid}:${members}\n`);
}
beforeEach(() => {
	temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trailcam-native-")));
	const home = path.join(temp, "home");
	cwd = path.join(temp, "workspace");
	fs.mkdirSync(home, { mode: 0o700 });
	fs.mkdirSync(cwd, { mode: 0o700 });
	profile = new EssenceProfile(home, "work", cwd);
	accountFiles.passwd = path.join(temp, "passwd");
	accountFiles.group = path.join(temp, "group");
	accounts("me,mallory");
});
afterEach(() => {
	Object.assign(accountFiles, systemAccounts);
	fs.rmSync(temp, { recursive: true, force: true });
});
/** A packed npm layout with Trailcam and the companion side by side; returns [cli, companion entry, package root]. */
function install(dirMode: number, fileMode: number) {
	const prefix = path.join(temp, "prefix/node_modules");
	const cli = path.join(prefix, "@thesiclab/trailcam/dist/cli.js");
	const root = path.join(prefix, ESSENCE_PACKAGE);
	const entry = path.join(root, "scripts/essence-protocol.py");
	for (const file of [cli, entry]) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "");
	}
	for (const dir of [path.join(temp, "prefix"), prefix, path.join(prefix, "@thesiclab"), root, path.dirname(entry)])
		fs.chmodSync(dir, dirMode);
	fs.chmodSync(entry, fileMode);
	return [cli, entry, root] as const;
}
test("an install writable only by the owner's private group is accepted", () => {
	accounts("");
	const [cli, entry] = install(0o775, 0o664);
	expect(companionEntry(cli, cwd)).toBe(entry);
	accounts("me");
	expect(companionEntry(cli, cwd)).toBe(entry);
});
test("a group-writable install in a shared group is refused with the path and the fix", () => {
	const [cli, entry, root] = install(0o755, 0o664);
	expect(() => companionEntry(cli, cwd)).toThrow(
		expect.objectContaining({
			code: "unsafe_companion",
			message: expect.stringContaining(`${entry} must be owned by you or root`),
		}),
	);
	expect(() => companionEntry(cli, cwd)).toThrow(`Fix: chmod -R go-w ${root}`);
	accounts("");
	fs.appendFileSync(accountFiles.passwd, `mallory:x:4242:${fs.statSync(temp).gid}::/:/bin/sh\n`);
	expect(() => companionEntry(cli, cwd)).toThrow(fail("unsafe_companion"));
});
test("a world-writable install is refused even in a private group", () => {
	accounts("");
	const [cli, entry] = install(0o775, 0o666);
	expect(() => companionEntry(cli, cwd)).toThrow(entry);
});
test("a missing package never resolves from project dependencies or external symlinks", () => {
	const installed = path.join(temp, "prefix/node_modules/@thesiclab/trailcam/dist/cli.js");
	const file = (p: string) => {
		fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
		fs.writeFileSync(p, "", { mode: 0o644 });
	};
	file(installed);
	const relative = `${ESSENCE_PACKAGE}/scripts/essence-protocol.py`;
	const hostile = path.join(cwd, "node_modules", relative);
	file(hostile);
	expect(() => companionEntry(installed, cwd)).toThrow(fail("missing"));
	const local = path.join(temp, "prefix/node_modules", relative);
	fs.mkdirSync(path.dirname(local), { recursive: true, mode: 0o755 });
	fs.symlinkSync(hostile, local);
	expect(() => companionEntry(installed, cwd)).toThrow(fail("unsafe_companion"));
	fs.unlinkSync(local);
	file(local);
	expect(companionEntry(installed, cwd)).toBe(local);
	const sibling = path.join(path.dirname(local), "companion-module.py");
	file(sibling);
	fs.chmodSync(sibling, 0o664);
	expect(() => companionEntry(installed, cwd)).toThrow(fail("unsafe_companion"));
	fs.chmodSync(sibling, 0o644);
	fs.chmodSync(path.dirname(local), 0o775);
	expect(() => companionEntry(installed, cwd)).toThrow(fail("unsafe_companion"));
	expect(() => companionEntry(path.join(cwd, "src/trailcam-entry.ts"), cwd)).toThrow(fail("missing"));
});
const noCall = new EssenceClient(async () => {
	throw new Error("Unexpected engine call");
});
test("canceling fresh setup even at final confirmation writes neither consent nor store", async () => {
	for (const answers of [[undefined], ["Start fresh", "Cancel"], ["Start fresh", "work"]]) {
		await chooseEssence(
			{
				select: async () => answers.shift(),
				input: async () => undefined,
				confirm: async () => false,
			},
			noCall,
			engine,
			profile,
			undefined,
			"chat/model",
		);
		expect(fs.existsSync(path.dirname(profile.file))).toBe(false);
	}
});
test("existing-store consent is read-only, scope-specific, and revocable without deleting files", async () => {
	const other = new EssenceProfile(path.join(temp, "home"), "personal", cwd);
	const store = path.join(temp, "shared");
	fs.mkdirSync(store, { mode: 0o700 });
	const text = path.join(store, "portable-note");
	fs.writeFileSync(text, "keep");
	const client = new EssenceClient(async r => {
		expect(r.op).toBe("store.inspect");
		expect(r.args.path).toBe(store);
		return {
			v: 1,
			id: r.id,
			ok: true,
			result: {
				kind: "legacy",
				format: 0,
				writable: false,
				migrationRequired: true,
				documents: { portrait: 1, landscapes: 3, months: 7 },
			},
		};
	});
	const choices = ["Use an existing store", "work"];
	let replace = true;
	const bind = () =>
		chooseEssence(
			{
				select: async (_title, _choices, opts) => {
					if (!opts?.signal) return choices.shift();
					const pending = Promise.withResolvers<undefined>();
					opts.signal.addEventListener("abort", () => pending.resolve(undefined), { once: true });
					return pending.promise;
				},
				input: async () => store,
				confirm: async (_, msg) => {
					expect(msg).toContain("3 landscapes");
					expect(msg).toContain("No migration will run");
					expect(msg).toContain("Shared contents");
					if (replace) {
						fs.renameSync(store, store + "-approved");
						fs.mkdirSync(store, { mode: 0o700 });
					}
					return true;
				},
			},
			client,
			engine,
			profile,
			undefined,
			"chat/model",
		);
	await expect(bind()).rejects.toThrow(fail("conflict"));
	expect(profile.read()).toBeUndefined();
	fs.rmdirSync(store);
	fs.renameSync(store + "-approved", store);
	replace = false;
	choices.push("Use an existing store", "work");
	await bind();
	expect(profile.read()).toEqual({
		mode: "read-only",
		path: store,
		scope: "work",
		learning: false,
	});
	expect(other.read()).toBeUndefined();
	await expect(profile.save(undefined, { mode: "off" })).rejects.toThrow("changed");
	fs.renameSync(store, store + "-original");
	fs.mkdirSync(store, { mode: 0o700 });
	expect(() => profile.read()).toThrow(fail("conflict"));
	expect(profile.readForManagement()).toMatchObject({
		mode: "read-only",
		path: store,
	});
	await profile.save(profile.readForManagement(), { mode: "off" });
	expect(profile.read()).toEqual({ mode: "off" });
	expect(fs.readFileSync(path.join(store + "-original", "portable-note"), "utf8")).toBe("keep");
});
test("a writable home cannot receive consent", async () => {
	fs.chmodSync(path.join(temp, "home"), 0o770);
	await expect(profile.save(undefined, { mode: "off" })).rejects.toThrow("Unsafe Essence home");
	expect(fs.existsSync(profile.file)).toBe(false);
});
test("canceling an in-flight read-only inspection aborts it without binding", async () => {
	const store = path.join(temp, "shared");
	fs.mkdirSync(store, { mode: 0o700 });
	const selections = ["Use an existing store", "personal", "Cancel"];
	let stopped = false;
	const client = new EssenceClient((_request, signal) => {
		const pending = Promise.withResolvers<unknown>();
		signal?.addEventListener(
			"abort",
			() => {
				stopped = true;
				pending.reject(new Error("aborted"));
			},
			{ once: true },
		);
		return pending.promise;
	});
	await chooseEssence(
		{
			select: async () => selections.shift(),
			input: async () => store,
			confirm: async () => {
				throw new Error("Unexpected confirmation");
			},
		},
		client,
		engine,
		profile,
		undefined,
		"chat/model",
	);
	expect(stopped).toBe(true);
	expect(fs.existsSync(profile.file)).toBe(false);
});
