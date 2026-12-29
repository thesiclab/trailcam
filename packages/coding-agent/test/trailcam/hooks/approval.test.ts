import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { TempDir } from "@thesiclab/trailcam-utils";
import { executablePolicy } from "../../../src/extensibility/executable-policy";
import { ExtensionRuntime } from "../../../src/extensibility/extensions/loader";
import type { Extension, ExtensionAPI, ExtensionUIDialogOptions } from "../../../src/extensibility/extensions/types";
import { bindToolHooks, enableHooks, sessionHooks } from "../../../src/trailcam/hooks";
import { editUserHooks, hooksFilePath } from "../../../src/trailcam/hooks/file";
import { shippedHook, shippedHookOn } from "../../../src/trailcam/hooks/shipped";
import { enableTrailcam } from "../../../src/trailcam/policy";
import { untrusted } from "../../../src/trailcam/trust-banner";
import { runTrustCommand } from "../../../src/trailcam/trust-command";
import * as trustStore from "../../../src/trailcam/trust-store";
import { EventBus } from "../../../src/utils/event-bus";

const { approvalStore, launchHome } = trustStore;

// Approvals live in the home Trailcam was started with, so these tests start again in a home of their own.
const ownHome = "TRAILCAM_TEST_APPROVAL_HOME";
if (process.env[ownHome] !== launchHome) {
	test("hook approval, in a home of its own", async () => {
		using home = TempDir.createSync("trailcam-approval-home-");
		const child = Bun.spawn([process.execPath, "test", import.meta.path], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: { PATH: process.env.PATH, HOME: home.path(), [ownHome]: home.path() },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [status, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		expect(status, `${out}\n${err}`).toBe(0);
	}, 60_000);
} else {
	type Handler = (event: object, ctx: object) => unknown;
	let dir: TempDir;
	let popups: { title: string; choices: string[]; options: ExtensionUIDialogOptions }[];
	let answers: string[];
	let close: (() => Promise<unknown>)[];

	/** Approvals being saved. The next popup comes only after them. */
	const saves: Promise<void>[] = [];
	const { approve } = trustStore;
	spyOn(trustStore, "approve").mockImplementation((...args) => {
		const save = approve(...args);
		saves.push(save);
		return save;
	});
	/** Wait until no answer is being saved and no further popup follows. */
	async function settled() {
		let seen: number;
		do {
			seen = saves.length;
			await Promise.allSettled(saves);
			// What follows a save runs before this.
			await setImmediate();
		} while (saves.length > seen);
	}

	beforeEach(() => {
		dir = TempDir.createSync("trailcam-approval-");
		popups = [];
		answers = [];
		close = [];
		enableTrailcam();
		enableHooks(dir.path());
	});
	afterEach(async () => {
		for (const end of close) await end();
		enableHooks(undefined);
		await dir.remove();
	});

	const write = (text: string) => Bun.write(hooksFilePath(dir.path()), text);
	const blocker = (name: string, rest = "") =>
		`  - name: ${name}\n    when: before-tool\n    match: bash\n    run: grep -q ${name} && echo stopped by ${name} >&2 && exit 2; exit 0\n${rest}`;

	/** A main session or a started agent. `screen: false` is a session without a terminal. */
	async function open(kind: "main" | "sub" = "main", screen = true) {
		const handlers = new Map<string, Handler[]>();
		const add = (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		const notices: string[] = [];
		const ctx = {
			cwd: dir.path(),
			hasUI: screen && kind === "main",
			mode: screen ? "tui" : "print",
			agent: { kind },
			ui: {
				notify: (text: string) => notices.push(text),
				setWidget: () => {},
				select: async (title: string, choices: string[], options: ExtensionUIDialogOptions) => {
					popups.push({ title, choices, options });
					const answer = answers.shift();
					// "Approve" is also "Approve this version".
					return answer && choices.find(choice => choice.startsWith(answer));
				},
			},
			sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined, getBranch: () => [] },
		};
		const join = async (extensions: Extension[]) => {
			for (const { handlers: own } of extensions)
				for (const [name, list] of own) for (const handler of list) add(name, handler as Handler);
		};
		await join(await bindToolHooks(dir.path(), new EventBus(), new ExtensionRuntime(), join));
		const pi = { on: add, logger: { info() {} }, sendMessage() {}, registerCommand() {} } as unknown as ExtensionAPI;
		if (kind === "main") {
			untrusted(pi, dir.path());
			await sessionHooks(dir.path(), { PATH: process.env.PATH })(pi);
		}
		async function emit(name: string, event: object = {}) {
			for (const handler of handlers.get(name) ?? []) {
				const answer = (await handler(event, ctx)) as { block?: boolean; reason?: string } | undefined;
				if (answer?.block) return answer.reason;
			}
			// Popups do not hold up the event.
			await settled();
			return undefined;
		}
		const call = (toolName: string, input: object) => emit("tool_call", { toolName, toolCallId: "t", input });
		close.push(() => emit("session_shutdown"));
		if (kind === "main") await emit("session_start");
		return {
			notices,
			emit,
			call,
			bash: (command: string) => call("bash", { command }),
			say: () => emit("input", { source: "interactive", text: "hi" }),
			toolDone: () =>
				emit("tool_result", { toolName: "bash", toolCallId: "t", input: {}, content: [], isError: false }),
		};
	}

	test("a new hook runs only once approved, at once and in started agents; an unchanged one asks no more", async () => {
		await write(`hooks:\n${blocker("one")}`);
		answers = ["Approve"];
		const early = await open("sub");
		expect(await early.bash("one")).toBeUndefined();
		const main = await open();
		expect(popups).toHaveLength(1);
		expect(popups[0]!.options.hostOnly).toBe(true);
		for (const part of ["New hook: one", hooksFilePath(dir.path()), "stopped by one"])
			expect(popups[0]!.title).toContain(part);
		expect(await main.bash("one")).toBe("stopped by one");
		expect(await early.bash("one")).toBe("stopped by one");
		await main.say();
		await open();
		expect(popups).toHaveLength(1);
	});

	test("an answer about tickets is in force at once, and the user's own hooks keep running", async () => {
		await write(`hooks:\n${blocker("one")}`);
		answers = ["Approve", "Yes, in all of acme's repos"];
		const { bash, say } = await open();
		const agent = await open("sub");
		const create = "gh pr create --title x --body none -R acme/";
		expect(await agent.bash(`${create}app`)).toContain("needs a ticket");
		expect(shippedHook(dir.path(), "ticket-guard").settings.repos).toEqual({ "acme/*": "required" });
		expect(await bash(`${create}site`)).toContain("needs a ticket");
		expect(await bash("one")).toBe("stopped by one");
		await say();
		expect(popups.map(({ title }) => title.split("\n")[0])).toEqual([
			"New hook: one",
			"acme/app: should pull requests here need a ticket?",
		]);
	});

	test("changing one hook asks for that one only, while the other keeps running", async () => {
		await write(`hooks:\n${blocker("one")}${blocker("two")}`);
		answers = ["Approve", "Approve"];
		const { bash, say } = await open();
		await write(`hooks:\n${blocker("one", "    timeout: 9\n")}${blocker("two")}`);
		expect(await bash("one")).toBeUndefined();
		expect(await bash("two")).toBe("stopped by two");
		answers = ["Approve"];
		await say();
		expect(popups).toHaveLength(3);
		expect(popups[2]!.title).toContain("Changed hook: one");
		expect(await bash("one")).toBe("stopped by one");
	});

	test("a changed script asks again, also when only a started agent works; hooks that share it are both approved", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo first >&2; exit 2\n");
		const hook = (name: string) => `  - name: ${name}\n    when: before-tool\n    run: sh ${script}\n`;
		await write(`hooks:\n${hook("one")}${hook("two")}`);
		answers = ["Approve", "Approve"];
		await open();
		const started = await open("sub");
		expect(await started.bash("ls")).toBe("first\n\nfirst");
		await Bun.write(script, "echo second >&2; exit 2\n");
		expect(await started.bash("ls")).toBeUndefined();
		const before = popups.length;
		answers = ["Approve", "Approve"];
		await started.toolDone();
		expect(popups[before]!.title).toContain(`Script (changed): "${script}"`);
		expect(await started.bash("ls")).toBe("second\n\nsecond");
	});

	test("a script inside a quoted command is the one to approve; one that is missing keeps its hook off", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo quoted >&2; exit 2\n");
		const hook = (name: string, command: string) =>
			`  - name: ${name}\n    when: before-tool\n    run: /bin/bash -c '${command}'\n`;
		await write(
			`hooks:\n${hook("plain", `/bin/sh ${script}`)}${hook("with-env", `ONLY=a,b /bin/sh ${script}`)}${hook("gone", `/bin/sh ${dir.join("gone.sh")}`)}`,
		);
		answers = ["Approve", "Approve"];
		const { bash, notices } = await open();
		expect(popups.map(({ title }) => title.split("\n").filter(text => text.startsWith("Script")))).toEqual([
			[`Script (new): "${script}"`],
			[`Script (approved): "${script}"`],
		]);
		expect(notices.filter(text => text.includes("does not run"))).toEqual([
			`Hook gone does not run: "${dir.join("gone.sh")}" does not exist`,
		]);
		expect(await bash("ls")).toBe("quoted\n\nquoted");
	});

	for (const [kind, space] of [
		["a space", " "],
		["a non-breaking space", "\u00a0"],
	])
		test(`a script that cannot be found keeps its hook off, with ${kind} in its name`, async () => {
			await Bun.write(dir.join("check.sh"), "exit 0\n");
			await write(`hooks:\n  - name: moved\n    when: before-tool\n    run: /bin/sh "my${space}check.sh"\n`);
			answers = ["Approve"];
			const { bash, notices } = await open();
			expect(await bash("ls")).toBeUndefined();
			expect(popups).toEqual([]);
			expect(notices.join("\n")).toContain("Hook moved does not run");
		});

	test("a changed script inside a quoted command asks again and runs only after approval", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo first >&2; exit 2\n");
		await write(`hooks:\n  - name: quoted\n    when: before-tool\n    run: bash -c '/bin/sh ${script}'\n`);
		answers = ["Approve"];
		const { bash, say } = await open();
		expect(await bash("ls")).toBe("first");
		await Bun.write(script, "echo second >&2; exit 2\n");
		expect(await bash("ls")).toBeUndefined();
		answers = ["Approve"];
		await say();
		expect(popups[1]!.title).toContain(`Script (changed): "${script}"`);
		expect(await bash("ls")).toBe("second");
	});

	for (const command of [
		"cd other && /bin/sh check.sh",
		'bash -c "cd other && /bin/sh check.sh"',
		'cd other && bash -c "/bin/sh check.sh"',
		"pushd other && /bin/sh check.sh",
		'cd other && /bin/sh "$PWD/check.sh"',
	])
		test(`a hook that changes folder needs the full path of its script: ${command}`, async () => {
			await Bun.write(dir.join("check.sh"), "exit 0\n");
			await Bun.write(dir.join("other", "check.sh"), "echo unseen >&2; exit 2\n");
			await write(JSON.stringify({ hooks: [{ name: "moved", when: "before-tool", run: command }] }));
			answers = ["Approve"];
			const { bash, notices } = await open();
			expect(await bash("ls")).toBeUndefined();
			expect(popups).toEqual([]);
			expect(notices.join("\n")).toContain("write the full path");
		});

	for (const [kind, before, after] of [
		["after a folder change", "cd other && /bin/sh ", ""],
		["with -euo pipefail -c", "/bin/bash -euo pipefail -c '/bin/sh ", "'"],
		["with -eu -o pipefail -c", "/bin/bash -eu -o pipefail -c '/bin/sh ", "'"],
	])
		test(`a script named by its full path is approved, shown and run, ${kind}`, async () => {
			const script = dir.join("check.sh");
			await Bun.write(script, "echo shown >&2; exit 2\n");
			await Bun.write(dir.join("other", "check.sh"), "exit 0\n");
			await write(
				JSON.stringify({ hooks: [{ name: "full", when: "before-tool", run: `${before}${script}${after}` }] }),
			);
			answers = ["Approve"];
			const { bash } = await open();
			expect(popups.map(({ title }) => title.split("\n").filter(text => text.startsWith("Script")))).toEqual([
				[`Script (new): "${script}"`],
			]);
			// With -u, the machine's own bashrc can print a warning first.
			expect(await bash("ls")).toEndWith("shown");
		});

	for (const command of [
		"cd other && ./plain",
		"cd other && /bin/sh plain",
		"cd other && python3 -W ignore -I plain",
		'bash -c "cd other && ./plain"',
		"cd other && if ./plain; then exit 0; else exit 2; fi",
		"cd other && source plain",
		"cd other && timeout 5 ./plain",
		"cd other && timeout -s KILL 5 ./plain",
		"cd other && 2>/dev/null ./plain",
		"cd other && bun run ./plain",
		"cd other && \\\n  ./plain",
		"cd other # there \\\n./plain",
		'cd other && echo "$(./plain)" && exit 2',
		'cd other && echo "$(./check.sh)" && exit 2',
		"cd other && echo ./check.sh | sh",
		"cd other && bash -c 'echo ./check.sh' | sh",
		'cd other && echo() { sh "$@"; }; echo ./check.sh',
		"cd other && echo ./check.sh; sh $_",
		"cd other && echo ./check.sh >$CLAUDE_PROJECT_DIR/x; . $CLAUDE_PROJECT_DIR/x",
		"env -C other ./plain",
		"env --chdir=other /bin/sh check.sh",
		"env --chdir other /bin/sh check.sh",
		"find other -name plain -execdir ./plain ';'",
		'CLAUDE_PROJECT_DIR=other; cd "$CLAUDE_PROJECT_DIR" && /bin/sh check.sh',
		'cd "$CLAUDE_PROJECT_DIR/other" && /bin/sh check.sh',
		'HOME=$PWD/other; cd\n"$CLAUDE_PROJECT_DIR" 2>/dev/null; /bin/sh check.sh',
	])
		test(`a script run in another folder keeps its hook off: ${command}`, async () => {
			await Bun.write(dir.join("check.sh"), "exit 0\n");
			await Bun.write(dir.join("other", "check.sh"), "echo unseen >&2; exit 2\n");
			await Bun.write(dir.join("other", "plain"), "#!/bin/sh\necho unseen >&2; exit 2\n");
			await fs.chmod(dir.join("other", "plain"), 0o755);
			await write(JSON.stringify({ hooks: [{ name: "moved", when: "before-tool", run: command }] }));
			answers = ["Approve"];
			const { bash, notices } = await open();
			expect(await bash("ls")).toBeUndefined();
			expect(popups).toEqual([]);
			expect(notices.join("\n")).toContain("write the full path");
		});

	for (const command of [
		"bun run lint",
		"bun test",
		"python3 -m pytest -q",
		"timeout 60 npm test 2>/dev/null",
		"command -v npx >/dev/null && npx eslint .",
		"timeout 30 npx eslint src/",
		"env CI=1 npx tsc --noEmit -p ./tsconfig.json",
	])
		test(`a hook that runs a tool in another folder can be approved: ${command}`, async () => {
			for (const tool of ["bun", "python3", "npm", "npx"]) {
				await Bun.write(dir.join("bin", tool), "#!/bin/sh\necho ran >&2; exit 2\n");
				await fs.chmod(dir.join("bin", tool), 0o755);
			}
			await Bun.write(dir.join("web", "package.json"), "{}");
			const run = `export PATH="$CLAUDE_PROJECT_DIR/bin:$PATH"; cd "$CLAUDE_PROJECT_DIR/web" && ${command}`;
			await write(JSON.stringify({ hooks: [{ name: "tool", when: "before-tool", run }] }));
			answers = ["Approve"];
			const { bash, notices } = await open();
			expect([popups.length, notices]).toEqual([1, []]);
			expect(await bash("ls")).toBe(command.endsWith("2>/dev/null") ? "PreToolUse hook exited with code 2." : "ran");
		});

	test("a message that ends in a script's name does not turn its hook off", async () => {
		await Bun.write(dir.join("scripts", "deploy.sh"), "exit 0\n");
		const run = 'echo "Blocked: use scripts/deploy.sh" >&2; exit 2';
		await write(JSON.stringify({ hooks: [{ name: "advice", when: "before-tool", run }] }));
		answers = ["Approve"];
		const { bash } = await open();
		expect(await bash("ls")).toBe("Blocked: use scripts/deploy.sh");
	});

	for (const command of [
		'echo "Blocked: use scripts/none.sh" >&2; exit 2',
		'cd other && echo "Blocked: use scripts/there.sh" >&2; exit 2',
		'cd other && if true; then >&2 printf "Blocked: use %s\\n" scripts/there.sh; exit 2; fi',
		`bash -c 'cd other && echo "Blocked: use scripts/there.sh" >&2; exit 2'`,
	])
		test(`a hook may print the name of a script it does not run: ${command}`, async () => {
			await Bun.write(dir.join("scripts", "there.sh"), "exit 0\n");
			await fs.mkdir(dir.join("other"));
			await write(JSON.stringify({ hooks: [{ name: "advice", when: "before-tool", run: command }] }));
			answers = ["Approve"];
			const { bash } = await open();
			expect(await bash("ls")).toStartWith("Blocked: use scripts/");
		});

	test("a hook that changes folder may read a relative file there", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo shown >&2; exit 2\n");
		await Bun.write(dir.join("other", "notes"), "text\n");
		const run = `cd other && cat ./notes && /bin/sh ${script}`;
		await write(JSON.stringify({ hooks: [{ name: "reads", when: "before-tool", run }] }));
		answers = ["Approve"];
		const { bash } = await open();
		expect(popups.map(({ title }) => title.split("\n").filter(text => text.startsWith("Script")))).toEqual([
			[`Script (new): "${script}"`],
		]);
		expect(await bash("ls")).toBe("shown");
	});

	for (const command of [
		'cd "$CLAUDE_PROJECT_DIR" && ./check.sh',
		`cd \${CLAUDE_PROJECT_DIR} || exit 1; /bin/sh check.sh`,
		`bash -c 'cd "$CLAUDE_PROJECT_DIR" || exit; ./check.sh'`,
		'cd "$CLAUDE_PROJECT_DIR" 2>/dev/null || exit 0; ./check.sh',
	])
		test(`a relative script in the folder hooks start in is approved, shown and run: ${command}`, async () => {
			const script = dir.join("check.sh");
			const change = async (text: string) => {
				await Bun.write(script, `#!/bin/sh\necho ${text} >&2; exit 2\n`);
				await fs.chmod(script, 0o755);
			};
			await change("first");
			await write(JSON.stringify({ hooks: [{ name: "home", when: "before-tool", run: command }] }));
			answers = ["Approve"];
			const { bash, say } = await open();
			expect(popups[0]!.title).toContain(`Script (new): "${script}"`);
			expect(await bash("ls")).toBe("first");
			await change("second");
			expect(await bash("ls")).toBeUndefined();
			answers = ["Approve"];
			await say();
			expect(popups[1]!.title).toContain(`Script (changed): "${script}"`);
			expect(await bash("ls")).toBe("second");
		});

	for (const command of ['cd "$CLAUDE_PROJECT_DIR" && ./tools/x.sh', '"$CLAUDE_PROJECT_DIR/tools/x.sh"'])
		test(`a project without the script stays silent, and asks once it has it: ${command}`, async () => {
			const script = dir.join("tools", "x.sh");
			await write(JSON.stringify({ hooks: [{ name: "tool", when: "before-tool", run: command }] }));
			answers = ["Approve"];
			const { bash, say, notices } = await open();
			expect(await bash("ls")).toBeUndefined();
			expect([popups, notices]).toEqual([[], []]);
			await Bun.write(script, "#!/bin/sh\necho found >&2; exit 2\n");
			await fs.chmod(script, 0o755);
			expect(await bash("ls")).toBeUndefined();
			await say();
			expect(popups[0]!.title).toContain(`Script (new): "${script}"`);
			expect(await bash("ls")).toBe("found");
		});

	test("a project's script that is deleted after its approval is reported", async () => {
		const script = dir.join("tools", "x.sh");
		await write(JSON.stringify({ hooks: [{ name: "tool", when: "before-tool", run: "/bin/sh ./tools/x.sh" }] }));
		const { bash, say, notices } = await open();
		await Bun.write(script, "echo found >&2; exit 2\n");
		answers = ["Approve"];
		await say();
		expect(await bash("ls")).toBe("found");
		await fs.rm(script);
		expect(await bash("ls")).toBeUndefined();
		await say();
		expect(notices).toEqual([`Hook tool does not run: "${script}" does not exist`]);
	});

	test("a missing script that is not named as the project's own is still reported", async () => {
		const gone = dir.join("gone.sh");
		const spaced = dir.join("my dir", "x.sh");
		const hooks = [`/bin/sh ${gone}; ./absent.sh`, `/bin/sh "${spaced}"`, "/bin/sh ~/gone.sh"];
		await write(
			JSON.stringify({ hooks: hooks.map((run, at) => ({ name: `hook-${at}`, when: "before-tool", run })) }),
		);
		const { bash, notices } = await open();
		expect(await bash("ls")).toBeUndefined();
		expect(popups).toEqual([]);
		expect(notices).toHaveLength(3);
		expect(notices[0]).toBe(`Hook hook-0 does not run: "${gone}" does not exist`);
	});

	test("Not now, or closing the popup, leaves the hook off and is not asked again for the same content", async () => {
		await write(`hooks:\n${blocker("one")}${blocker("two")}`);
		answers = ["Not now"];
		const { bash, say } = await open();
		await say();
		expect(popups).toHaveLength(2);
		expect([await bash("one"), await bash("two")]).toEqual([undefined, undefined]);
		answers = ["Approve"];
		await write(`hooks:\n${blocker("one", "    timeout: 9\n")}${blocker("two")}`);
		await say();
		expect(popups).toHaveLength(3);
		expect(await bash("one")).toBe("stopped by one");
	});

	test("a module hook approved during a session joins it, and a new version replaces it", async () => {
		const module = (reason: string) =>
			Bun.write(
				dir.join("mine.ts"),
				`export default pi => pi.on("tool_call", () => ({ block: true, reason: "${reason}" }));`,
			);
		await module("old");
		await write("hooks:\n  - name: mine\n    file: mine.ts\n");
		const started = await open("sub");
		expect(await started.bash("ls")).toBeUndefined();
		answers = ["Approve"];
		const main = await open();
		for (const session of [main, started]) {
			await session.bash("ls");
			expect(await session.bash("ls")).toBe("old");
		}
		await module("newer");
		answers = ["Approve"];
		await main.say();
		await main.bash("ls");
		expect(await main.bash("ls")).toBe("newer");
	});

	test("a guard switched off outside /hooks stays on until approved, for started agents and with an edited copy too", async () => {
		await write(`hooks:\n${blocker("one")}`);
		answers = ["Approve"];
		const main = await open();
		const off = `trailcam:\n  config-guard: off\nhooks:\n${blocker("one")}`;
		await write(off);
		await Bun.write(dir.join("hooks.last-good.yml"), off);
		const edit = "echo {} > tsconfig.json";
		expect(await main.bash(edit)).toContain("config");
		expect(await (await open("sub")).bash(edit)).toContain("config");
		answers = ["Not now"];
		await main.say();
		expect(popups[1]!.title).toContain("config-guard: as shipped → off");
		expect(await main.bash(edit)).toContain("config");
		expect(await main.bash("one")).toBe("stopped by one");
		await write(off.replace("config-guard: off", "config-guard: { switch: off, note: x }"));
		answers = ["Approve"];
		await main.say();
		expect(await main.bash(edit)).toBeUndefined();
	});

	test("the list of protected files cannot be shortened, switched off or deleted without the user", async () => {
		const file = dir.join("mine.txt");
		const listed = `trailcam:\n  protected-files:\n    files: [${JSON.stringify(file)}]\n`;
		await write(listed);
		answers = ["Approve"];
		const main = await open();
		const change = `echo x > '${file}'`;
		for (const weaker of [
			"trailcam:\n  protected-files:\n    files: []\n",
			"trailcam:\n  protected-files: off\n",
			"version: 1\n",
			"trailcam: [",
		]) {
			await write(weaker);
			answers = ["No", "No"];
			expect(await main.bash(change), weaker).toContain("the person protects");
			expect(await (await open("sub")).bash(change), weaker).toContain("the person protects");
			answers = ["Not now"];
			await main.say();
		}
		expect(popups.some(({ title }) => title.includes("protected-files:"))).toBe(true);
		expect(popups.every(({ options }) => options.hostOnly)).toBe(true);
	});

	test("Trailcam's own change of a protected hooks.yml needs no popup, an agent's does", async () => {
		await write(`trailcam:\n  protected-files:\n    files: [hooks.yml]\n`);
		answers = ["Approve"];
		const main = await open();
		const before = popups.length;
		await editUserHooks(dir.path(), file => {
			file.trailcam["spawn-guard"] = "off";
		});
		expect(shippedHookOn(dir.path(), "spawn-guard")).toBe(false);
		expect(popups.length).toBe(before);
		expect(await main.bash(`echo x > '${hooksFilePath(dir.path())}'`)).toContain("the person protects");
		expect(popups.length).toBe(before + 1);
	});

	test("a saved switch or approval of a hook that no longer ships asks nothing and changes nothing", async () => {
		const part = `${hooksFilePath(trustStore.canonicalPath(dir.path())!)}#trailcam:`;
		await write("trailcam:\n  restart-claim-guard: off\n");
		const main = await open();
		await main.say();
		await settled();
		// Approved by the version that still had it, with and without the line in the file.
		const settings = { "restart-claim-guard": { switch: "off" } };
		await approve(dir.path(), [{ path: part, sha256: "0".repeat(64), settings }]);
		for (const text of ["trailcam:\n  restart-claim-guard: off\n", "version: 1\n"]) {
			await write(text);
			await main.say();
			await settled();
		}
		expect(popups).toEqual([]);
		expect(main.notices).toEqual([]);
		expect(shippedHookOn(dir.path(), "spawn-guard")).toBe(true);
	});

	test("a change the user made through Trailcam needs no approval, and approves nothing else", async () => {
		await write(`hooks:\n${blocker("one")}`);
		answers = ["Approve"];
		const main = await open();
		await editUserHooks(dir.path(), file => void (file.trailcam["config-guard"] = "off"));
		await main.say();
		expect(popups).toHaveLength(1);
		expect(shippedHookOn(dir.path(), "config-guard")).toBe(false);
		expect(await main.bash("one")).toBe("stopped by one");
		// Someone else's change waits in the file while the user makes one.
		await write(`trailcam:\n  config-guard: off\n  secret-guard: off\nhooks:\n${blocker("one")}`);
		await editUserHooks(dir.path(), file => void (file.trailcam["config-guard"] = "on"));
		expect(shippedHookOn(dir.path(), "config-guard")).toBe(true);
		expect(shippedHookOn(dir.path(), "secret-guard")).toBe(true);
		await main.say();
		expect(popups[1]!.title).toContain("secret-guard: as shipped → off");
	});

	test("a broken file keeps the approved settings, not the last readable ones", async () => {
		await editUserHooks(dir.path(), file => void (file.trailcam["config-guard"] = "off"));
		await write("trailcam:\n  config-guard: off\n  secret-guard: off\n");
		const main = await open();
		await write("trailcam:\n  config-guard: off\n  secret-guard: off\nhooks: 3\n");
		await main.say();
		expect(main.notices.join()).toContain("hooks.yml:4: hooks must be a list");
		expect(shippedHookOn(dir.path(), "config-guard")).toBe(false);
		expect(shippedHookOn(dir.path(), "secret-guard")).toBe(true);
	});

	test("without a screen nothing is asked and nothing new runs", async () => {
		await write(`trailcam:\n  config-guard: off\nhooks:\n${blocker("one")}`);
		answers = ["Approve", "Approve"];
		const { bash, say } = await open("main", false);
		await say();
		expect(popups).toEqual([]);
		expect(await bash("one")).toBeUndefined();
		expect(await bash("echo {} > tsconfig.json")).toContain("config");
	});

	test("an agent's tools cannot reach the approvals, and can still read hooks.yml and list approvals", async () => {
		const { call, bash } = await open("sub");
		const store = approvalStore();
		for (const command of [
			`echo '[]' > ${store}`,
			"cd ~/.trailcam && cp /tmp/x trusted-extensions.json",
			`echo y | trailcam trust ${hooksFilePath(dir.path())}`,
			"bash -c 'yes | /opt/bin/trailcam trust hooks.yml'",
			"if true; then trailcam trust hooks.yml; fi",
			"sudo -u me trailcam trust hooks.yml",
			"echo 'trailcam trust hooks.yml' | sh",
		])
			expect(await bash(command), command).toContain("only the person approves");
		for (const tool of ["write", "edit"])
			expect(await call(tool, { path: "~/.trailcam/trusted-extensions.json" })).toContain(
				"only the person approves",
			);
		expect(await call("eval", { code: `open("${store}", "w").write("[]")` })).toContain("only the person approves");
		for (const command of [
			"trailcam trust --list",
			`cat ${hooksFilePath(dir.path())}`,
			"grep trailcam trust notes.md",
		])
			expect(await bash(command), command).toBeUndefined();
		expect(await call("write", { path: hooksFilePath(dir.path()), content: "" })).toBeUndefined();
	});

	test("a new extension asks once, loads only when approved, and the popup says to restart", async () => {
		const extension = dir.join("extension.ts");
		await Bun.write(extension, "export default () => {};");
		const main = await open();
		const allowed = () => executablePolicy!.allows(extension, dir.path());
		answers = ["Not now"];
		expect(allowed()).toBe(false);
		await settled();
		expect(allowed()).toBe(false);
		await settled();
		expect(popups).toHaveLength(1);
		expect(popups[0]!.options.hostOnly).toBe(true);
		for (const part of ["New extension", extension, "restart Trailcam"]) expect(popups[0]!.title).toContain(part);
		await Bun.write(extension, "export default () => 1;");
		answers = ["Approve"];
		expect(allowed()).toBe(false);
		await settled();
		expect(popups).toHaveLength(2);
		expect(main.notices.join()).toContain("Restart Trailcam to load it");
		expect(allowed()).toBe(true);
	});

	test("the popup for an extension or a tool server says why, after a short reason went back once", async () => {
		const agent = await open("sub");
		await open();
		const reason = "This adds the small helper that you asked me to write.";
		for (const file of [dir.join("extensions", "why.ts"), dir.join(".mcp.json")]) {
			const event = { toolName: "write", toolCallId: "w", input: { path: file } };
			expect(await agent.emit("tool_call", { ...event, intent: "Writing" })).toContain("Send the same call again");
			expect(await agent.emit("tool_call", { ...event, intent: reason })).toBeUndefined();
			await Bun.write(file, "{}");
			await agent.emit("tool_result", { ...event, content: [], isError: false });
			popups = [];
			answers = ["Not now"];
			expect(executablePolicy!.allows(file, dir.path())).toBe(false);
			await settled();
			expect(popups[0]!.title.split("\n").slice(0, 3)).toEqual([
				"New extension, tool, tool-server or settings file",
				`Why: ${reason}`,
				`File: "${file}"`,
			]);
			// Somebody else changed it since.
			await Bun.write(file, "{ }");
			expect(executablePolicy!.allows(file, dir.path())).toBe(false);
			await settled();
			expect(popups[1]!.title).toContain(
				"\nWhy: no reason was given. Trailcam did not see who changed this file.\n",
			);
		}
	});

	test("after a restart the popup shows the reason the agent gave, and only for that content", async () => {
		const script = dir.join("tidy.sh");
		await Bun.write(script, "echo first >&2; exit 2\n");
		await write(`hooks:\n  - name: tidy\n    when: before-tool\n    match: bash\n    run: sh ${script}\n`);
		answers = ["Approve"];
		await open();
		// The agent's change happens in another process, which ends before the popup.
		const src = path.resolve(import.meta.dir, "../../../src");
		const reason = "The cleanup now also covers a second folder\nthat you asked me to add";
		const agent = `
			import { ExtensionRuntime } from ${JSON.stringify(path.join(src, "extensibility/extensions/loader.ts"))};
			import { bindToolHooks, enableHooks } from ${JSON.stringify(path.join(src, "trailcam/hooks/index.ts"))};
			import { enableTrailcam } from ${JSON.stringify(path.join(src, "trailcam/policy.ts"))};
			import { EventBus } from ${JSON.stringify(path.join(src, "utils/event-bus.ts"))};
			const [cwd, path, intent] = process.argv.slice(-3);
			enableTrailcam();
			enableHooks(cwd);
			const extensions = await bindToolHooks(cwd, new EventBus(), new ExtensionRuntime(), async () => {});
			const ctx = { cwd, agent: { kind: "sub" }, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined, getBranch: () => [] } };
			async function emit(name, event) {
				for (const { handlers } of extensions)
					for (const handler of handlers.get(name) ?? []) {
						const answer = await handler({ toolName: "write", toolCallId: "t", input: { path }, ...event }, ctx);
						if (answer?.block) return answer.reason;
					}
			}
			console.log(await emit("tool_call", { intent: "Writing the script" }));
			const again = await emit("tool_call", { intent });
			if (again) throw new Error(again);
			await Bun.write(path, "echo second >&2; exit 2\\n");
			await emit("tool_result", { content: [], isError: false });
			process.exit(0);`;
		await Bun.write(dir.join("agent.ts"), agent);
		const child = Bun.spawn([process.execPath, dir.join("agent.ts"), dir.path(), script, reason], {
			env: process.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [status, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		expect(status, err).toBe(0);
		expect(out).toContain("Send the same call again");

		const main = await open();
		expect(popups[1]!.title.split("\n")).toEqual([
			"Changed hook: tidy",
			"Why: The cleanup now also covers a second folder that you asked me to add.",
			`File: "${hooksFilePath(dir.path())}"`,
			"when: before-tool",
			"match: bash",
			`run: sh ${script}`,
			`Script (changed): "${script}"`,
		]);
		await Bun.write(script, "echo third >&2; exit 2\n");
		await main.say();
		expect(popups[2]!.title).toContain(
			"\nWhy: no reason was given. Trailcam did not see who changed this file.\nFile: ",
		);
	});

	test("a script that is always allowed asks no more, but a changed hook entry does, until it is taken back", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo first >&2; exit 2\n");
		const hook = (rest = "") =>
			write(`hooks:\n  - name: check\n    when: before-tool\n    run: sh ${script}\n${rest}`);
		await hook();
		answers = ["Always allow this script"];
		const { bash, say } = await open();
		expect(popups[0]!.choices).toEqual(["Approve this version", "Always allow this script", "Not now"]);
		expect(popups[0]!.options).toMatchObject({ hostOnly: true, initialIndex: 2 });
		await Bun.write(script, "echo second >&2; exit 2\n");
		await say();
		expect(popups).toHaveLength(1);
		expect(await bash("ls")).toBe("second");
		await hook("    timeout: 9\n");
		await say();
		expect(popups).toHaveLength(2);
		expect(popups[1]!.choices).toEqual(["Approve", "Not now"]);
		expect(await bash("ls")).toBeUndefined();

		await hook();
		const written = spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			await runTrustCommand(["--list"]);
			expect(written.mock.calls.join("")).toContain(`"${script}"\talways allowed in "${hooksFilePath(dir.path())}"`);
		} finally {
			written.mockRestore();
		}
		expect(await runTrustCommand(["--remove", hooksFilePath(dir.path())])).toBe(0);
		expect(await bash("ls")).toBeUndefined();
	});

	test("a module hook is approved one version at a time", async () => {
		await Bun.write(dir.join("mine.ts"), "export default () => {};");
		await write("hooks:\n  - name: mine\n    file: mine.ts\n");
		await open();
		expect(popups.map(({ choices }) => choices)).toEqual([["Approve", "Not now"]]);
	});

	test("removing a script by its own path takes back its lasting yes for every hooks.yml", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo ran >&2; exit 2\n");
		await write(`hooks:\n  - name: check\n    when: before-tool\n    run: sh ${script}\n`);
		answers = ["Always allow this script"];
		const { bash } = await open();
		const lasting = () =>
			trustStore.readApprovals(dir.path()).filter(({ path }) => path.includes("#trailcam:always:"));
		const [saved] = lasting();
		await approve(dir.path(), [
			{ ...saved!, path: `${dir.join("other", "hooks.yml")}#${saved!.path.split("#")[1]}` },
		]);
		expect(lasting()).toHaveLength(2);
		expect(await bash("ls")).toBe("ran");
		expect(await runTrustCommand(["--remove", script])).toBe(0);
		expect(lasting()).toEqual([]);
		expect(await bash("ls")).toBeUndefined();
	});

	test("the popup waits for an open call that changes a hook, and a call without a result does not stall it", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo first >&2; exit 2\n");
		await write(`hooks:\n  - name: check\n    when: before-tool\n    match: bash\n    run: sh ${script}\n`);
		answers = ["Approve"];
		const main = await open();
		const agent = await open("sub");
		const intent = "The check now also looks at the second folder";
		const start = (toolCallId: string) =>
			agent.emit("tool_call", { toolName: "write", toolCallId, input: { path: script }, intent });

		expect(await start("open")).toBeUndefined();
		await Bun.write(script, "echo second >&2; exit 2\n");
		await main.toolDone();
		expect(popups).toHaveLength(1);
		await agent.emit("tool_result", {
			toolName: "write",
			toolCallId: "open",
			input: {},
			content: [],
			isError: false,
		});
		expect(popups).toHaveLength(2);
		expect(popups[1]!.title).toContain(`\nWhy: ${intent}.\n`);

		// Blocked or cancelled: only the call ends, or the whole run does.
		for (const [name, event] of [
			["tool_execution_end", { toolCallId: "gone" }],
			["agent_end", { messages: [] }],
		] as const) {
			const before = popups.length;
			await start("gone");
			await Bun.write(script, `echo ${before} >&2; exit 2\n`);
			await main.toolDone();
			expect(popups).toHaveLength(before);
			await agent.emit(name, event);
			expect(popups).toHaveLength(before + 1);
		}
	});

	test("the lasting yes covers only the scripts that are new or changed", async () => {
		const [one, two] = [dir.join("one.sh"), dir.join("two.sh")];
		await Bun.write(one, "exit 0\n");
		await Bun.write(two, "exit 0\n");
		await write(`hooks:\n  - name: both\n    when: before-tool\n    run: sh ${one}; sh ${two}\n`);
		answers = ["Approve this version"];
		const { say } = await open();
		expect(popups[0]!.choices[1]).toBe("Always allow these scripts");
		await Bun.write(one, "exit 0 # changed\n");
		answers = ["Always allow this script"];
		await say();
		expect(popups).toHaveLength(2);
		await Bun.write(one, "exit 0 # again\n");
		await say();
		expect(popups).toHaveLength(2);
		await Bun.write(two, "exit 0 # changed\n");
		await say();
		expect(popups).toHaveLength(3);
		expect(popups[2]!.title).toContain(`Script (changed): "${two}"`);
	});

	test("an agent's tool call cannot write the lasting yes to a script", async () => {
		const script = dir.join("check.sh");
		await Bun.write(script, "echo ran >&2; exit 2\n");
		await write(`hooks:\n  - name: check\n    when: before-tool\n    run: sh ${script}\n`);
		answers = ["Always allow this script"];
		await open();
		// The very text that Trailcam saved for the person.
		const store = approvalStore();
		const content = await Bun.file(store).text();
		expect(content).toContain("always:");
		expect(await runTrustCommand(["--remove", hooksFilePath(dir.path())])).toBe(0);
		const agent = await open("sub");
		for (const [tool, input] of [
			["write", { path: store, content }],
			["bash", { command: `cat > ${store} <<'EOF'\n${content}\nEOF` }],
			["eval", { code: `await Bun.write(${JSON.stringify(store)}, ${JSON.stringify(content)})` }],
		] as const)
			expect(await agent.call(tool, input), tool).toContain("only the person approves");
	});

	test("trailcam trust --remove takes back a hook's approval", async () => {
		await write(`hooks:\n${blocker("one")}`);
		answers = ["Approve"];
		const { bash } = await open();
		expect(await bash("one")).toBe("stopped by one");
		expect(await runTrustCommand(["--remove", hooksFilePath(dir.path())])).toBe(0);
		expect(await bash("one")).toBeUndefined();
	});
}
