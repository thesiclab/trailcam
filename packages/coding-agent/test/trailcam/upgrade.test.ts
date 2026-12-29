import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { YAML } from "bun";
import { SOURCE_PATHS } from "../../src/discovery/helpers";
import { importedMemory } from "../../src/trailcam/claude-import/memory";
import type { ImportWhere } from "../../src/trailcam/claude-import/plan";
import { digest } from "../../src/trailcam/claude-import/store";
import { EssenceProfile, storeIdentity } from "../../src/trailcam/essence/consent";
import { hookApproved } from "../../src/trailcam/hooks/approval";
import { hooksFilePath, readUserHooks } from "../../src/trailcam/hooks/file";
import { shippedHookOn } from "../../src/trailcam/hooks/shipped";
import { enableTrailcam } from "../../src/trailcam/policy";
import { approve, approvalStore, fingerprint, launchHome } from "../../src/trailcam/trust-store";
import { upgradeFrom2 } from "../../src/trailcam/upgrade";
import { runUpgradeCommand } from "../../src/trailcam/upgrade/cli";

// Approvals live in the home Trailcam was started with, so these tests start again in a home of their own.
const ownHome = "TRAILCAM_TEST_UPGRADE_HOME";
if (process.env[ownHome] !== launchHome) {
	test("the upgrade from 2.x, in a home of its own", async () => {
		using home = TempDir.createSync("trailcam-upgrade-home-");
		const child = Bun.spawn([process.execPath, "test", import.meta.path], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { PATH: process.env.PATH, HOME: home.path(), [ownHome]: home.path() },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [status, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		expect(status, `${out}\n${err}`).toBe(0);
	}, 60_000);
} else {
	const home = launchHome;
	const agentDir = path.join(home, ".trailcam/agent");
	const cwd = path.join(home, "work");
	const where: ImportWhere = { home, cwd, agentDir, env: {} };
	const mine = (file: string) => path.join(agentDir, file);
	const claude = (file: string) => path.join(home, ".claude", file);
	const text = (file: string) => Bun.file(file).text();
	const secret = "synthetic-private-sentinel";

	async function write(file: string, data: unknown) {
		await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		await fs.writeFile(file, typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
	}
	beforeEach(async () => {
		enableTrailcam();
		await fs.mkdir(cwd, { recursive: true });
	});
	afterEach(async () => {
		for (const name of await fs.readdir(home)) await fs.rm(path.join(home, name), { recursive: true, force: true });
	});
	/** Every file below the home with its digest, without locks and the upgrade's own folder. */
	async function snapshot() {
		const found: Record<string, string> = {};
		for (const name of (await fs.readdir(home, { recursive: true })).sort()) {
			const file = path.join(home, name);
			if (name.endsWith(".lock") || name.includes("upgrade-3.0") || !(await fs.lstat(file)).isFile()) continue;
			found[name] = digest(await fs.readFile(file));
		}
		return found;
	}
	const said: string[] = [];
	const run = (
		action: Parameters<typeof runUpgradeCommand>[1],
		answer: boolean | "no terminal" = true,
		items?: string[],
	) => {
		said.length = 0;
		return runUpgradeCommand(
			where,
			action,
			{
				confirm: answer === "no terminal" ? undefined : async () => answer,
				write: line => void said.push(line),
			},
			items,
		);
	};

	async function oldSetup() {
		const checked = { type: "command", command: "cd ~/.claude/scripts && python3 checked.py" };
		const changed = { type: "command", command: "python3 ~/.claude/scripts/changed.py" };
		const ticket = { type: "command", command: "python3 ~/.claude/hooks/ticket-guard.py" };
		await write(claude("settings.json"), {
			hooks: {
				PreToolUse: [{ matcher: "Bash", hooks: [checked, changed, ticket] }],
			},
			permissions: { deny: ["Edit"] },
		});
		await write(claude("scripts/checked.py"), "import beside\n");
		await write(claude("scripts/beside.py"), "X = 1\n");
		await write(claude("scripts/changed.py"), "pass\n");
		await write(claude("hooks/ticket-guard.py"), "my ticket script\n");
		await write(claude("ticket-guard.json"), { orgs: ["acme"], write_logins: [secret] });
		await write(claude("CLAUDE.md"), "my context\n");
		await write(claude("skills/catalog/SKILL.md"), "---\nname: catalog\ndescription: Mine\n---\nbody");
		const memory = claude(`projects/${cwd.replace(/[^a-zA-Z0-9]/g, "-")}/memory/MEMORY.md`);
		await write(memory, "- index\n");
		await write(claude(".credentials.json"), { key: secret });
		const scope = { assets: [], hooks: [], servers: [], approval: {}, withhold: [], restricted: [] };
		await write(mine("claude-code-import.json"), {
			version: 1,
			user: {
				...scope,
				restricted: [claude(".credentials.json")],
				hooks: [
					{
						file: claude("settings.json"),
						env: [],
						hooks: [checked, changed, ticket].map((hook, index) => ({
							event: "PreToolUse",
							group: 0,
							index,
							hash: digest(JSON.stringify(["Bash", hook])),
						})),
					},
				],
			},
			projects: {
				[cwd]: {
					...scope,
					assets: [{ kind: "memory", file: memory, name: "MEMORY.md" }],
					approval: { bash: "deny" },
					model: "haiku",
				},
			},
		});
		await write(mine("config.yml"), "# mine\nguards:\n  configProtection: false\nessence:\n  pageModel: true\n");
		await write(mine("hooks/pre/own.ts"), "export default () => {};\n");
		await write(mine("hooks/post/fresh.ts"), "export default () => {};\n");
		await write(path.join(cwd, SOURCE_PATHS.native.projectDir, "hooks/pre/repo.ts"), "export default () => {};\n");
		const store = path.join(home, "store");
		await write(path.join(store, "repo-delete.json"), { allowed_owners: ["my-account"] });
		await write(path.join(store, ".essence-check-switches.json"), {
			"restart-claim": false,
			"spawn-guard": false,
		});
		await bind(store);
		await approve(
			cwd,
			[claude("settings.json"), mine("hooks/pre/own.ts")].map(file => ({ path: file, ...fingerprint(file) })),
		);
		// Written after the import, so nobody approved it as it is. A file's change time comes from the real clock only.
		await Bun.sleep(20);
		await write(claude("scripts/changed.py"), "changed\n");
	}
	const profile = () => new EssenceProfile(home, undefined, cwd);
	const bind = (store: string) =>
		profile().save(undefined, { mode: "fresh", path: store, scope: "personal", learning: false }, async () =>
			storeIdentity(store),
		);

	test("a clean install says nothing and writes nothing", async () => {
		expect(await upgradeFrom2(where)).toBeUndefined();
		await write(mine("config.yml"), "theme:\n  dark: x\n");
		const before = await snapshot();
		expect(await upgradeFrom2(where)).toBeUndefined();
		expect(await snapshot()).toEqual(before);
		expect(await fs.readdir(agentDir)).toEqual(["config.yml"]);
	});

	test("a full 2.x setup moves, keeps only unchanged approvals, tells the rest, and happens once", async () => {
		await oldSetup();
		const notice = (await upgradeFrom2(where))!;
		const { hooks, trailcam } = await readUserHooks(agentDir);
		expect(hooks.map(hook => hook.name).sort()).toEqual(["changed", "checked", "fresh", "own"]);
		const checked = hooks.find(hook => hook.name === "checked")!;
		expect(checked.run).toContain(`python3 ${mine("hook-scripts/scripts/checked.py")}`);
		expect(await text(mine("hook-scripts/scripts/beside.py"))).toBe("X = 1\n");
		const approved = hooks.filter(hook => hookApproved(agentDir, hook, cwd, {})).map(hook => hook.name);
		expect(approved.sort()).toEqual(["checked", "own"]);
		// The popup asks before a guard is loosened.
		expect(shippedHookOn(agentDir, "config-guard")).toBe(true);
		expect(trailcam).toEqual({
			"spawn-guard": { switch: "off" },
			"config-guard": { switch: "off" },
			"repo-delete-guard": { allow: ["my-account"] },
			"ticket-guard": { "in-title": "refuse", repos: { "acme/*": "required" } },
		});
		expect(YAML.parse(await text(mine("config.yml")))).toMatchObject({
			essence: { pageModel: true },
			tools: { restrictedFolders: [claude(".credentials.json")] },
		});
		expect(await text(mine("config.yml"))).not.toContain("configProtection");
		expect(await text(mine("skills/catalog/SKILL.md"))).toContain("body");
		const memory = await importedMemory({ ...where, repoRoot: null });
		expect(memory.items.map(({ content }) => content)).toEqual(["- index\n"]);
		expect(await text(mine("hooks-archive/ticket-guard/ticket-guard.py"))).toBe("my ticket script\n");
		for (const part of [
			"these no longer protect you: deny rules for bash",
			"the model haiku",
			path.join("~/work", SOURCE_PATHS.native.projectDir, "hooks/pre/repo.ts"),
			"no longer checks database logins",
			"--undo",
		])
			expect(notice).toContain(part);
		expect(notice).not.toContain(secret);
		await run("show");
		expect(said.join("")).toContain("Hooks now in hooks.yml: checked, changed, fresh, own");
		expect(said.join("")).toContain("Not approved yet: changed, fresh");
		expect(said.join("")).not.toContain(secret);
		const after = await snapshot();
		expect(await upgradeFrom2(where)).toContain("still to look at");
		expect(await snapshot()).toEqual(after);
	});

	/** A hook that ran in 2.x and cannot be copied, and two things that 2.x left out too. */
	async function withLosses() {
		await oldSetup();
		const lost = { type: "command", command: '"$HOME/.claude/my hooks/lost.sh"' };
		const settings = JSON.parse(await text(claude("settings.json")));
		settings.hooks.SessionStart = [{ hooks: [lost] }];
		settings.hooks.Notification = [{ hooks: [lost] }];
		await write(claude("settings.json"), settings);
		await write(claude("commands/tidy.md"), "---\nallowed-tools: Bash\n---\nTidy up.\n");
		await write(claude("ticket-guard.json"), { orgs: ["acme"] });
		const record = JSON.parse(await text(mine("claude-code-import.json")));
		const hash = digest(JSON.stringify(["", lost]));
		record.user.hooks[0].hooks.push({ event: "SessionStart", group: 0, index: 0, hash });
		await write(mine("claude-code-import.json"), record);
		return settings;
	}

	test("the first start tells each loss once and nothing harmless; the command has the rest", async () => {
		await withLosses();
		const notice = (await upgradeFrom2(where))!;
		expect(notice.match(/hooks\.SessionStart\[0\]/g)).toHaveLength(1);
		expect(notice.match(/ticket-guard/g)).toHaveLength(1);
		expect(notice).toContain("these no longer protect you: deny rules for bash");
		for (const part of ["tidy.md", "Notification", "copied scripts", "compatible", "login", "3.0.0", "checked,"])
			expect(notice).not.toContain(part);
		expect(notice.split("\n").length).toBeLessThanOrEqual(7);
		await run("show");
		const [losses, leftOut] = [said.join("").indexOf("No longer working"), said.join("").indexOf("not used by 2.x")];
		for (const part of ["tidy.md", "hooks.Notification"]) {
			expect(said.join("").indexOf(part)).toBeGreaterThan(leftOut);
			expect(said.join("").indexOf(part)).toBeLessThan(losses);
		}
	});

	test("a skill 2.x used beside yours is a loss, and project settings are not called unused", async () => {
		await oldSetup();
		const skill = claude("skills/shared/SKILL.md");
		await write(skill, "---\nname: theirs\ndescription: Theirs\n---\nbody");
		await write(mine("skills/shared/SKILL.md"), "---\nname: mine\ndescription: Mine\n---\nbody");
		await write(path.join(cwd, ".claude/settings.json"), { permissions: { deny: ["Bash"] } });
		const record = JSON.parse(await text(mine("claude-code-import.json")));
		record.user.assets.push({ kind: "skill", file: skill, name: "shared" });
		await write(mine("claude-code-import.json"), record);
		const notice = (await upgradeFrom2(where))!;
		expect(notice).toContain("skills/shared: yours stays");
		expect(notice).toContain("these no longer protect you: deny rules for bash");
		await run("show");
		expect(said.join("")).toContain("its deny rules do not protect you in Trailcam: Bash");
		expect(said.join("")).not.toContain("not used by 2.x");
	});

	test("an item is no longer counted once its entry or file is fixed, and the count names --dismiss", async () => {
		const settings = await withLosses();
		await upgradeFrom2(where);
		const count = async () => Number(/still to look at: (\d+)/.exec((await upgradeFrom2(where)) ?? "")?.[1] ?? 0);
		const all = await count();
		expect(await upgradeFrom2(where)).toContain("--dismiss");
		// Another change to the same file fixes nothing.
		await write(claude("settings.json"), { ...settings, model: "opus" });
		expect(await count()).toBe(all);
		delete settings.hooks.SessionStart;
		await write(claude("settings.json"), settings);
		expect(await count()).toBe(all - 1);
		await fs.rm(path.join(cwd, SOURCE_PATHS.native.projectDir, "hooks/pre/repo.ts"));
		expect(await count()).toBe(all - 2);
		await run("dismiss");
		expect(await upgradeFrom2(where)).toBeUndefined();
	});

	test("the record of an upgrade by 3.0.1 can be shown, dismissed and undone", async () => {
		await oldSetup();
		const before = await snapshot();
		await upgradeFrom2(where);
		const file = mine("upgrade-3.0/record.json");
		const record = JSON.parse(await text(file));
		for (const entry of record.files) delete entry.mtime;
		const old = { notice: ["Hooks moved to hooks.yml: checked"], open: [{ text: "SKIP tidy.md: unsupported" }] };
		await write(file, { ...record, ...old });
		expect(await upgradeFrom2(where)).toContain("still to look at: 1");
		expect(await run("show")).toBe(0);
		expect(said.join("")).toContain("1. SKIP tidy.md: unsupported");
		await run("dismiss");
		expect(await upgradeFrom2(where)).toBeUndefined();
		expect(await run("undo")).toBe(0);
		expect(await snapshot()).toEqual(before);
	});

	/** The numbers and texts `trailcam upgrade-2x` lists. */
	const listed = async () => {
		await run("show");
		return Object.fromEntries([...said.join("").matchAll(/^(\d+)\. (.+)$/gm)].map(([, n, item]) => [n, item]));
	};
	const recordFile = mine("upgrade-3.0/record.json");
	/** An upgrade whose record holds only these texts, each twice, as 3.0.0 wrote them. */
	async function oldRecord(texts: string[]) {
		await upgradeFrom2(where);
		const record = JSON.parse(await text(recordFile));
		await write(recordFile, { ...record, open: [...texts, ...texts].map(item => ({ text: item })) });
	}
	const counted = async () => Number(/still to look at: (\d+)/.exec((await upgradeFrom2(where)) ?? "")?.[1] ?? 0);

	test("a record by 3.0.0 counts each item once, and an item goes away once it is solved", async () => {
		await oldSetup();
		await write(claude("settings.json"), { model: "opus", hooks: { Notification: [], PreCompact: [] } });
		for (const name of ["gone", "copied", "waiting", "linked", "turned"])
			await write(claude(`skills/${name}/SKILL.md`), "---\nname: x\n---\n");
		await write(claude("skills/linked/inner"), "stands for a link\n");
		await write(claude("agents/checker.md"), "a");
		await write(claude("commands/team/tidy.md"), "---\ncolor: red\n---\n");
		await write(claude("skills/shared/SKILL.md"), "a");
		await write(mine("skills/shared/SKILL.md"), "b");
		await write(mine("hooks-archive/ticket-guard/copy.py"), "a");
		const frontmatter = "unsupported frontmatter: color, hooks";
		const texts = [
			`SKIP ${claude("skills/gone")}: ${frontmatter}`,
			`SKIP ${claude("skills/copied")}: ${frontmatter}`,
			`SKIP ${claude("skills/waiting")}: ${frontmatter}`,
			`SKIP ${claude("skills/linked/inner")}: a link or special file`,
			`SKIP ${claude("agents/checker.md")}: tool allowlist has no exact equivalent`,
			`SKIP ${claude("commands/team/tidy.md")}: ${frontmatter}`,
			`KEEP ${mine("skills/shared")}: yours stays; ${claude("skills/shared")} is different`,
			"KEEP modelRoles.default: a/one; Claude Code has a/two",
			"settings.json: hooks.Notification stays with Claude Code: Trailcam has no hooks for this event",
			"settings.json: hooks.PreCompact stays with Claude Code: Trailcam has no hooks for this event",
			`ticket-guard: only the pull request part is built in. Anything else your script checked, such as database logins, no longer runs. The copy is in ${mine("hooks-archive/ticket-guard")}`,
			`ticket-guard: only the pull request part is built in. Anything else your script checked, such as database logins, no longer runs. The copy is in ${mine("one")} and ${mine("two")}`,
			`SKIP ${claude("skills/nowhere")}: a reason nobody knows`,
			"something else entirely",
			`SKIP ${claude("skills/turned")}: ${frontmatter}`,
		];
		await oldRecord(texts);
		expect(await counted()).toBe(texts.length);
		expect(Object.values(await listed())).toEqual(texts);

		await fs.rm(claude("skills/gone"), { recursive: true });
		await write(mine("skills/copied/SKILL.md"), "mine");
		// Having the skill does not bring the file that was left out of it.
		await write(mine("skills/linked/SKILL.md"), "mine");
		await write(mine("agents/checker.md"), "mine");
		// A skill that became a command.
		await write(mine("commands/turned.md"), "mine");
		await write(mine("commands/team:tidy.md"), "mine");
		await write(claude("settings.json"), { model: "opus", hooks: { PreCompact: [] } });
		expect(Object.keys(await listed())).toEqual(["3", "4", "7", "8", "10", "11", "12", "13", "14"]);

		await fs.rm(claude("skills/shared"), { recursive: true });
		await fs.rm(mine("hooks-archive/ticket-guard"), { recursive: true });
		// Unreadable settings do not show that a hook is gone.
		await write(claude("settings.json"), "{ half written");
		expect(Object.keys(await listed())).toEqual(["3", "4", "8", "9", "10", "12", "13", "14"]);
		await fs.rm(claude("settings.json"));
		expect(Object.keys(await listed())).toEqual(["3", "4", "12", "13", "14"]);
		expect(await counted()).toBe(5);
	});

	test("a record by 3.0.0 keeps an item whose name was changed when it was saved", async () => {
		await oldSetup();
		const skipped = (name: string) => `SKIP ${claude(`skills/${name}`)}: unsupported frontmatter: color`;
		for (const name of ["with\ttab", "with\u0007bell", "two\tnames", "two names"])
			await write(claude(`skills/${name}/SKILL.md`), "---\ncolor: red\n---\n");
		await write(claude("settings.json"), { hooks: { "Odd\tEvent": [] } });
		await oldRecord([
			skipped("with tab"),
			skipped("withbell"),
			skipped("two names"),
			"settings.json: hooks.Odd Event stays with Claude Code: Trailcam has no hooks for this event",
		]);
		expect(Object.keys(await listed())).toEqual(["1", "2", "3", "4"]);
		// The text means both skills, and Trailcam has only one of them.
		await write(mine("skills/two names/SKILL.md"), "mine");
		expect(Object.keys(await listed())).toEqual(["1", "2", "3", "4"]);

		await fs.rm(claude("skills/with\ttab"), { recursive: true });
		await write(mine("skills/with\u0007bell/SKILL.md"), "mine");
		await fs.rm(claude("skills/two\tnames"), { recursive: true });
		await write(claude("settings.json"), {});
		expect(await listed()).toEqual({});
	});

	test("a record by 3.0.0 clears a skill with a linked SKILL.md, not another link inside a skill", async () => {
		await oldSetup();
		await write(path.join(home, "elsewhere.md"), "---\nname: linked\n---\n");
		for (const file of ["SKILL.md", "inner.md", "deep/SKILL.md"]) {
			await fs.mkdir(path.dirname(claude(`skills/linked/${file}`)), { recursive: true });
			await fs.symlink(path.join(home, "elsewhere.md"), claude(`skills/linked/${file}`));
		}
		await oldRecord(
			["SKILL.md", "inner.md", "deep/SKILL.md"].map(
				file => `SKIP ${claude(`skills/linked/${file}`)}: a link or special file`,
			),
		);
		expect(Object.keys(await listed())).toEqual(["1", "2", "3"]);
		await write(mine("skills/linked/SKILL.md"), "mine");
		expect(Object.keys(await listed())).toEqual(["2", "3"]);
	});

	test("the Essence store is no longer listed once Essence uses one outside Claude Code's folder", async () => {
		const store = claude("essence");
		await write(path.join(store, "note.md"), "a");
		await bind(store);
		await write(mine("config.yml"), "theme:\n  dark: x\n");
		await upgradeFrom2(where);
		expect(await counted()).toBe(1);
		const other = path.join(home, "store");
		await write(path.join(other, "note.md"), "a");
		await profile().save(
			profile().read(),
			{ mode: "fresh", path: other, scope: "personal", learning: false },
			async () => storeIdentity(other),
		);
		expect(await counted()).toBe(0);
	});

	test("single items can be dismissed, a wrong number changes nothing, and undo still works", async () => {
		await oldSetup();
		const before = await snapshot();
		await oldRecord(["one", "two", "three", "four"]);
		const saved = await text(recordFile);
		for (const items of [["2", "9"], ["0"], ["two"], ["1.0"], [""], [","]]) {
			expect(await run("dismiss", true, items)).toBe(1);
			expect(said.join("")).toContain("Nothing changed");
			expect(await text(recordFile)).toBe(saved);
		}
		await run("dismiss", true, ["9,2"]);
		expect(said.join("")).toContain("Not in the list: 9.");

		expect(await run("dismiss", true, ["1,3"])).toBe(0);
		expect(await counted()).toBe(2);
		// The numbers of the list the user has on screen still hold.
		expect(await listed()).toEqual({ 2: "two", 4: "four" });
		expect(await run("dismiss", true, ["3"])).toBe(1);
		expect(await run("dismiss", true, ["4"])).toBe(0);
		expect(await listed()).toEqual({ 2: "two" });
		await run("dismiss");
		expect(await upgradeFrom2(where)).toBeUndefined();
		expect(await run("undo")).toBe(0);
		expect(await snapshot()).toEqual(before);
		expect(await run("again")).toBe(0);
		expect(await counted()).toBeGreaterThan(0);
	});

	test("undo puts everything back, and asks before it replaces what the user changed", async () => {
		await oldSetup();
		const before = await snapshot();
		await upgradeFrom2(where);
		expect(await run("undo", "no terminal")).toBe(1);
		await run("undo");
		expect(said.join("")).not.toContain("You changed these");
		expect(await snapshot()).toEqual(before);
		await fs.rm(mine("upgrade-3.0"), { recursive: true });
		await upgradeFrom2(where);
		await fs.appendFile(hooksFilePath(agentDir), "# my note\n");
		const edited = await snapshot();
		await run("undo", false);
		expect(said.join("")).toContain(hooksFilePath(agentDir));
		expect(await snapshot()).toEqual(edited);
		await run("undo");
		expect(await snapshot()).toEqual(before);
		const kept = /What was replaced is in (.+)/.exec(said.join(""))![1];
		const copies = await Promise.all((await fs.readdir(kept)).map(name => text(path.join(kept, name))));
		expect(copies.some(copy => copy.includes("# my note"))).toBe(true);
	});

	test("after an undo each start says so and changes nothing, until the user upgrades again", async () => {
		await oldSetup();
		const before = await snapshot();
		await upgradeFrom2(where);
		await run("undo");
		for (let start = 0; start < 2; start++) {
			const text = (await upgradeFrom2(where))!;
			expect(text).toContain("was undone, so your hooks, skills and instructions from 2.x are not loaded");
			expect(text).toContain("trailcam upgrade-2x --again");
			expect(text.split("\n")).toHaveLength(2);
			expect(await snapshot()).toEqual(before);
		}
		expect(await run("again")).toBe(0);
		expect((await readUserHooks(agentDir)).hooks).toHaveLength(4);
		expect(await run("again")).toBe(1);
		await run("undo");
		expect(await snapshot()).toEqual(before);
	});

	test("after an undo, a start with a broken hooks.yml names the line and how to upgrade again", async () => {
		await oldSetup();
		await upgradeFrom2(where);
		await run("undo");
		await write(hooksFilePath(agentDir), "version: 1\nhooks: 5\n");
		const before = await snapshot();
		const text = (await upgradeFrom2(where))!;
		expect(text).toContain("hooks.yml:2");
		expect(text).toContain("The upgrade from Trailcam 2.x was undone");
		expect(text).toContain("trailcam upgrade-2x --again");
		expect(text).not.toContain("next start");
		expect(await snapshot()).toEqual(before);
	});

	test("upgrading again approves no script that changed since the 2.x import, also after an undo by 3.0.1", async () => {
		const approved = async () =>
			(await readUserHooks(agentDir)).hooks.filter(hook => hookApproved(agentDir, hook, cwd, {})).map(h => h.name);
		await oldSetup();
		await upgradeFrom2(where);
		await run("undo");
		await run("again");
		expect((await approved()).sort()).toEqual(["checked", "own"]);
		await run("undo");
		// 3.0.0 and 3.0.1 did not save when the import was made, so nothing tells which scripts are older.
		const file = mine("upgrade-3.0/record.json");
		const record = JSON.parse(await text(file));
		for (const entry of record.files) delete entry.mtime;
		await write(file, record);
		await run("again");
		expect(await approved()).toEqual(["own"]);
	});

	test("upgrading again that fails stays undone and keeps what the undo replaced", async () => {
		await oldSetup();
		await upgradeFrom2(where);
		await fs.appendFile(hooksFilePath(agentDir), "# my note\n");
		await run("undo");
		const kept = /What was replaced is in (.+)/.exec(said.join(""))![1];
		const before = await snapshot();
		await write(hooksFilePath(agentDir), "version: 1\nhooks: 5\n");
		expect(await run("again")).toBe(1);
		expect(said.join("")).toContain("nothing was changed");
		await fs.rm(hooksFilePath(agentDir));
		expect(await snapshot()).toEqual(before);
		expect((await fs.readdir(kept)).length).toBeGreaterThan(0);
		expect(await upgradeFrom2(where)).toContain("--again");
	});

	test("a broken hooks.yml is left alone, and the upgrade happens once it is fixed", async () => {
		await oldSetup();
		await write(hooksFilePath(agentDir), "version: 1\nhooks: 5\n");
		const before = await snapshot();
		const notice = await upgradeFrom2(where);
		expect(notice).toContain("hooks.yml:2");
		expect(await snapshot()).toEqual(before);
		await fs.rm(hooksFilePath(agentDir));
		expect(await upgradeFrom2(where)).toContain("Trailcam 3 moved");
	});

	test("a step that fails puts everything back and says so", async () => {
		await oldSetup();
		// Approving is the last step, and this lock makes it fail after the files were written.
		const lock = `${approvalStore()}.lock`;
		await write(lock, "");
		const before = await snapshot();
		expect(await upgradeFrom2(where)).toContain("was not done, and nothing was changed");
		expect(await snapshot()).toEqual(before);
		await fs.rm(lock);
		expect(await upgradeFrom2(where)).toContain("Trailcam 3 moved");
	});

	test("a changed record cannot approve anything or write outside the agent folder", async () => {
		await oldSetup();
		await upgradeFrom2(where);
		const file = mine("upgrade-3.0/record.json");
		const record = JSON.parse(await text(file));
		const approvals = await text(approvalStore());
		await write(path.join(record.folder, "forged"), "[]");
		const forged = { path: "/forged", sha256: "0".repeat(64) };
		await write(file, { ...record, state: "started", approvals: { before: [forged], after: [] } });
		await upgradeFrom2(where);
		expect(await text(approvalStore())).not.toContain("/forged");
		await write(file, { ...record, state: "started", files: [{ file: approvalStore(), saved: "forged" }] });
		await write(approvalStore(), approvals);
		expect(await upgradeFrom2(where)).toContain("names");
		expect(await text(approvalStore())).toBe(approvals);
	});

	test("an imported hook that Trailcam has by now is archived, and an earlier archive copy stays", async () => {
		const script = mine("hook-scripts/hooks/pr-opened.py");
		const hook = { name: "pr-opened", when: "after-tool", run: `python3 ${script}` };
		await write(script, "mine\n");
		await write(mine("hooks-archive/pr-opened/pr-opened.py"), "earlier\n");
		await write(hooksFilePath(agentDir), JSON.stringify({ version: 1, hooks: [hook] }));
		await write(mine("claude-code-copies.json"), {
			version: 1,
			files: {},
			hooks: [hook],
			servers: {},
			approval: {},
			reread: [],
			memory: {},
		});
		expect(await upgradeFrom2(where)).toContain("has its own pr-opened, so yours no longer runs");
		await run("show");
		expect(said.join("")).toContain(
			"your old helper's own settings were not moved. Turning it on in /hooks asks for a model",
		);
		expect((await readUserHooks(agentDir)).hooks).toEqual([]);
		expect(await text(mine("hooks-archive/pr-opened/pr-opened.py"))).toBe("earlier\n");
		expect(await text(mine("hooks-archive/pr-opened-2/pr-opened.py"))).toBe("mine\n");
	});

	test("the details name the folder the copy of ticket-guard is really in", async () => {
		await write(mine("hooks/pre/ticket-guard.ts"), "export default () => {};\n");
		await write(mine("hooks-archive/ticket-guard/ticket-guard.ts"), "earlier\n");
		await upgradeFrom2(where);
		await run("show");
		expect(said.join("")).toContain(`A copy is in ${mine("hooks-archive/ticket-guard-2")}`);
		expect(await Bun.file(mine("hooks-archive/ticket-guard-2/ticket-guard.ts")).exists()).toBe(true);
	});

	test("two starts at once upgrade once", async () => {
		await oldSetup();
		const notices = await Promise.all([upgradeFrom2(where), upgradeFrom2(where)]);
		expect(notices.filter(notice => notice?.includes("Trailcam 3 moved"))).toHaveLength(1);
		expect((await readUserHooks(agentDir)).hooks).toHaveLength(4);
	});

	test("an Essence store in Claude Code's folder moves after a yes, and undo brings it back", async () => {
		const old = claude("essence");
		await write(path.join(old, "landscapes/one.md"), "one\n");
		const config = `essence:\n  reread: [${path.join(old, "landscapes/one.md")}]\n`;
		await write(mine("config.yml"), config);
		await bind(old);
		const fresh = profile().freshPath;
		await write(path.join(fresh, "mine.md"), "already here\n");
		expect(await upgradeFrom2(where)).toContain("--move-essence");
		await run("move-essence", false);
		expect(profile().read()).toMatchObject({ path: old });
		await run("move-essence");
		expect(profile().read()).toMatchObject({ path: fresh });
		expect(await fs.readdir(fresh)).toEqual(["landscapes"]);
		expect((await fs.readdir(claude(""))).join()).toMatch(/^essence-moved-\d{4}-\d\d-\d\d$/);
		expect(await text(mine("config.yml"))).toContain(path.join(fresh, "landscapes/one.md"));
		await run("undo");
		expect(said.join("")).not.toContain("You changed these");
		expect(await text(mine("config.yml"))).toBe(config);
		expect(profile().read()).toMatchObject({ path: old });
		expect(await text(path.join(old, "landscapes/one.md"))).toBe("one\n");
		expect(await text(path.join(fresh, "mine.md"))).toBe("already here\n");
	});

	/** An upgrade whose Essence store was moved over one that was in the new place. */
	async function movedStore() {
		const old = claude("essence");
		await write(path.join(old, "one.md"), "one\n");
		await write(mine("config.yml"), "theme: {}\n");
		await bind(old);
		await write(path.join(profile().freshPath, "mine.md"), "already here\n");
		await upgradeFrom2(where);
		await run("move-essence");
		const file = mine("upgrade-3.0/record.json");
		return { old, file, record: JSON.parse(await text(file)) };
	}

	test("undo refuses a record that names other folders, and changes nothing", async () => {
		const { file, record } = await movedStore();
		const other = path.join(home, "other");
		const day = "2026-01-01";
		for (const dir of ["backup", `essence-moved-${day}`, "store", `essence-store-backup-${day}`])
			await write(path.join(other, dir, "x.md"), "x\n");
		await write(claude("skills/x.md"), "x\n");
		await write(mine("upgrade-3.0/outside"), "x\n");
		await fs.symlink(path.join(other, "backup"), mine("upgrade-3.0/linked"));
		const { store } = record;
		const besideNew = path.join(path.dirname(store.to), "essence-learning");
		await fs.mkdir(besideNew, { recursive: true });
		const forged: Record<string, object> = {
			"folder elsewhere": { folder: path.join(other, "backup") },
			"folder that is a link": { folder: mine("upgrade-3.0/linked") },
			"folder deeper": { folder: path.join(record.folder, "deeper") },
			"saved outside the backup": { files: [{ file: mine("config.yml"), saved: "../outside" }] },
			to: { store: { ...store, to: path.join(other, "store") } },
			from: {
				store: { ...store, from: path.join(other, "essence"), renamed: path.join(other, `essence-moved-${day}`) },
			},
			"renamed with another name": { store: { ...store, renamed: claude("skills") } },
			"renamed elsewhere": { store: { ...store, renamed: path.join(other, `essence-moved-${day}`) } },
			"replaced with another name": { store: { ...store, replaced: besideNew } },
			"replaced elsewhere": { store: { ...store, replaced: path.join(other, `essence-store-backup-${day}`) } },
		};
		const before = await snapshot();
		const consent = profile().read();
		for (const [what, part] of Object.entries(forged)) {
			await write(file, { ...record, ...part });
			await expect(run("undo"), what).rejects.toThrow("which is not part of the upgrade");
			expect(await snapshot(), what).toEqual(before);
			expect(profile().read(), what).toEqual(consent);
		}
	});

	test("undo keeps the Essence choices as they are now, whatever the record says", async () => {
		const { old, file, record } = await movedStore();
		const now = profile().read()!;
		await profile().save(now, { mode: "read-only", path: profile().freshPath, scope: "work", learning: false });
		const before = { mode: "fresh", path: old, scope: "personal", learning: false };
		await write(file, { ...record, store: { ...record.store, before } });
		await run("undo");
		expect(profile().read()).toEqual({ mode: "read-only", path: old, scope: "work", learning: false });
	});

	test("an undo that cannot save the Essence choice puts every folder back", async () => {
		const { old } = await movedStore();
		const before = await snapshot();
		const save = spyOn(EssenceProfile.prototype, "save").mockImplementation(async (_previous, _next, prepare) => {
			await prepare?.();
			throw new Error("disk full");
		});
		try {
			await expect(run("undo")).rejects.toThrow("disk full");
		} finally {
			save.mockRestore();
		}
		expect(await snapshot()).toEqual(before);
		await run("undo");
		expect(profile().read()).toMatchObject({ path: old });
		expect(await text(path.join(profile().freshPath, "mine.md"))).toBe("already here\n");
	});

	test("a link inside the Essence store stops the move and changes nothing", async () => {
		const old = claude("essence");
		await write(path.join(old, "one.md"), "one\n");
		await write(mine("config.yml"), "theme: {}\n");
		await fs.symlink(approvalStore(), path.join(old, "link"));
		await bind(old);
		await upgradeFrom2(where);
		await expect(run("move-essence")).rejects.toThrow("is a link");
		expect(profile().read()).toMatchObject({ path: old });
	});

	test("the real command takes numbers only with --dismiss", async () => {
		await oldSetup();
		await oldRecord(["one", "two", "three"]);
		const command = async (...args: string[]) => {
			const child = Bun.spawn([path.resolve(import.meta.dir, "../../../../trailcam"), "upgrade-2x", ...args], {
				cwd,
				env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				timeout: 30_000,
			});
			return child.exited;
		};
		const saved = await text(recordFile);
		for (const args of [["1"], ["--undo", "1"], ["--dismiss", "7"], ["--dismiss="]]) {
			expect(await command(...args)).not.toBe(0);
			expect(await text(recordFile)).toBe(saved);
		}
		expect(await command("--dismiss", "1,3")).toBe(0);
		expect(await listed()).toEqual({ 2: "two" });
	}, 60_000);

	test("the real program shows the notice without a terminal and does not wait", async () => {
		await oldSetup();
		const child = Bun.spawn(
			[path.resolve(import.meta.dir, "../../../../trailcam"), "--offline", "--no-session", "-p", "hi"],
			{
				cwd,
				env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TRAILCAM_NO_ESSENCE: "1" },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				timeout: 30_000,
			},
		);
		expect(await child.stderr.text()).toContain("Trailcam 3 moved your 2.x setup");
		await child.exited;
		expect((await readUserHooks(agentDir)).hooks).toHaveLength(4);
	}, 40_000);
}
