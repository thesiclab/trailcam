import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { checkDoctorTrust } from "../../src/trailcam/doctor-trust";
import { type Approval, fingerprint, type HostLookups, matchesApproval } from "../../src/trailcam/trust-store";

let root: string;
let file: string;
let approval: Approval;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trust-admin-")));
	file = path.join(root, "lib", "extension.ts");
	await Bun.write(file, "export const version = 1;");
	approval = { path: file, ...fingerprint(file) };
	await Bun.write(file, "export const version = 2;");
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

/** Simulate ownership without root: every path is root-owned 0755/0444 unless overridden. */
function lookups(
	overrides: {
		uid?: number;
		owners?: Record<string, number>;
		modes?: Record<string, number>;
		writable?: string[];
	} = {},
): HostLookups {
	return {
		platform: "linux",
		uid: overrides.uid ?? 1001,
		lstat: target => {
			const directory = target !== file;
			return {
				uid: overrides.owners?.[target] ?? 0,
				mode: overrides.modes?.[target] ?? (directory ? 0o40755 : 0o100444),
				isFile: () => !directory,
				isDirectory: () => directory,
			};
		},
		writable: target => overrides.writable?.includes(target) ?? false,
	};
}

test("an approved root-managed file still loads after an administrator changes it", () => {
	expect(matchesApproval(approval, file, false, lookups())).toBe(true);
});

test("an approved user-owned file that changed is refused", () => {
	expect(matchesApproval(approval, file, false, lookups({ owners: { [file]: 1001 } }))).toBe(false);
});

test("a root-managed file that was never approved is refused", () => {
	const other = { ...approval, path: path.join(root, "lib", "other.ts") };
	expect(matchesApproval(other, file, false, lookups())).toBe(false);
});

test("a root file under a directory the user can write, owns, or that is sticky world-writable is refused", () => {
	const dir = path.dirname(file);
	expect(matchesApproval(approval, file, false, lookups({ writable: [dir] }))).toBe(false);
	expect(matchesApproval(approval, file, false, lookups({ writable: [root] }))).toBe(false);
	expect(matchesApproval(approval, file, false, lookups({ owners: { [dir]: 1001 } }))).toBe(false);
	expect(matchesApproval(approval, file, false, lookups({ modes: { [dir]: 0o41777 } }))).toBe(false);
});

test("a root file the user can write (for example through an ACL) is refused", () => {
	expect(matchesApproval(approval, file, false, lookups({ writable: [file] }))).toBe(false);
});

test("running as root does not get the rule", () => {
	expect(matchesApproval(approval, file, false, lookups({ uid: 0 }))).toBe(false);
});

test("a project source does not get the rule", () => {
	expect(matchesApproval({ ...approval, project: true }, file, true, lookups())).toBe(false);
});

test("unchanged content still matches without the rule", async () => {
	await Bun.write(file, "export const version = 1;");
	expect(matchesApproval(approval, file, false, lookups({ owners: { [file]: 1001 } }))).toBe(true);
});

test("doctor reports a root-managed changed file as OK with a note, and a user-owned one as changed", async () => {
	const home = path.join(root, "home");
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	await fs.mkdir(path.join(home, ".trailcam"), { recursive: true, mode: 0o700 });
	await Bun.write(path.join(home, ".trailcam", "trusted-extensions.json"), JSON.stringify([approval]));
	await fs.chmod(path.join(home, ".trailcam", "trusted-extensions.json"), 0o600);
	const run = (host: HostLookups) =>
		checkDoctorTrust({ cwd, home, trustOff: false, walk: async () => [{ path: file }], lookups: host });
	const managed = await run(lookups());
	expect(managed).toContainEqual({ status: "OK", message: `${file} is approved and follows administrator updates` });
	expect(managed).toContainEqual({ status: "OK", message: "No pending extension trust approvals" });
	expect(await run(lookups({ owners: { [file]: 1001 } }))).toContainEqual({
		status: "PROBLEM",
		message: `${file} changed since approved`,
		fix: `trailcam trust ${file}`,
	});
});
