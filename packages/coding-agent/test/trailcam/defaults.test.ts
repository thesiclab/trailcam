import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { resolveAgentModelSelection } from "../../src/config/model-resolver";
import {
	cfgDisplayMessageFrames,
	cfgDisplaySplitToolDetails,
	cfgDisplayToolActivity,
	cfgTuiScreen,
} from "../../src/modes/settings";
import { cfgHideThinkingBlock } from "../../src/session/settings";
import { resolveApproval, resolveApprovalFromContext } from "../../src/tools/approval";
import { cfgTaskEager } from "../../src/task/settings";
import { trailcamValue } from "../../src/trailcam/defaults";

const launcher = path.resolve(import.meta.dir, "../../../../trailcam");

test("Trailcam defaults yield to explicit settings without persisting them", async () => {
	using tmp = TempDir.createSync("trailcam-defaults-");
	const config = tmp.join("config.yml");
	const content = "tools:\n  approval:\n    bash: deny\n    write: prompt\nmodelRoles:\n  default: local/chat\n";
	await Bun.write(config, content);
	const settings = await Settings.loadIsolated({ agentDir: tmp.path(), cwd: tmp.path() });
	const worker = (s: Settings) => resolveAgentModelSelection({ settings: s, agentModel: "@task" }).patterns;
	expect(worker(settings)).toEqual(["local/chat"]);
	expect(settings.grantAuthority().getModelRole("task")).toBeUndefined();
	const approval = resolveApprovalFromContext({ settings });
	expect(approval.approvalMode).toBe("yolo");
	for (const [name, policy] of [
		["bash", "deny"],
		["write", "prompt"],
		["read", "allow"],
	] as const) {
		expect(resolveApproval({ name }, {}, approval.approvalMode, approval.userPolicies).policy).toBe(policy);
	}
	await Bun.write(
		config,
		`${content}tui:\n  screen: inline\ndisplay:\n  toolActivity: detailed\nhideThinkingBlock: false\ntask:\n  eager: default\n`,
	);
	await settings.reloadFromDisk();
	expect(cfgTuiScreen.get(settings)).toBe("inline");
	expect(cfgDisplayToolActivity.get(settings)).toBe("detailed");
	expect(cfgHideThinkingBlock.get(settings)).toBe(false);
	expect(cfgTaskEager.get(settings)).toBe("default");
	const override = settings.overlay({ "tools.approvalMode": "always-ask", modelRoles: { task: "local/worker" } });
	expect(worker(override)).toEqual(["local/worker"]);
	expect(resolveApprovalFromContext({ settings: override }).approvalMode).toBe("always-ask");
	expect(await Bun.file(config).text()).not.toContain("preferred");
});

test("a clean Trailcam session gets the split-screen look, yolo approvals and eager delegation on the main model", async () => {
	using tmp = TempDir.createSync("trailcam-defaults-");
	const settings = await Settings.loadReadOnly({ agentDir: tmp.path(), cwd: tmp.path() });
	expect(cfgTuiScreen.get(settings)).toBe("fullscreen");
	expect(cfgDisplaySplitToolDetails.get(settings)).toBe(true);
	expect(cfgDisplayMessageFrames.get(settings)).toBe(true);
	expect(cfgHideThinkingBlock.get(settings)).toBe(true);
	expect(cfgDisplayToolActivity.get(settings)).toBe("concise");
	expect(resolveApprovalFromContext({ settings }).approvalMode).toBe("yolo");
	expect(cfgTaskEager.get(settings)).toBe("preferred");
	expect(settings.getModelRole("task")).toBeUndefined();
	expect(
		resolveAgentModelSelection({ settings, agentModel: "@task", activeModelPattern: "local/main" }).patterns,
	).toEqual(["local/main"]);
});

test("inline and single-pane preferences do not remove independently selected message frames", () => {
	expect(trailcamValue("display.splitToolDetails", undefined, { tui: { screen: "inline" } })).toBe(false);
	expect(trailcamValue("display.splitToolDetails", false, { tui: { screen: "fullscreen" } })).toBe(false);
	expect(trailcamValue("display.messageFrames", undefined, { tui: { screen: "inline" } })).toBe(true);
	expect(trailcamValue("display.messageFrames", false, {})).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"a clean chat gets the reply footer and the helper instructions; --workshop is a no-op",
	async () => {
		using tmp = TempDir.createSync("trailcam-defaults-cli-");
		const home = tmp.join("home");
		const dir = tmp.join("home", ".trailcam", "agent");
		const requests: { model: string; messages: { role: string; content: unknown }[] }[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: [{ id: "local-chat" }] });
				requests.push((await req.json()) as (typeof requests)[number]);
				const chunk = {
					id: "profile",
					object: "chat.completion.chunk",
					model: "local-chat",
					choices: [{ index: 0, delta: { role: "assistant", content: "Acknowledged." }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		await Bun.write(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: "local-chat", name: "Local chat", contextWindow: 65536, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			path.join(dir, "config.yml"),
			"modelRoles:\n  default: loopback/local-chat\nstartup:\n  checkUpdate: false\n",
		);
		const prompts: string[] = [];
		for (const workshop of [false, true]) {
			requests.length = 0;
			const proc = Bun.spawn(
				[
					launcher,
					...(workshop ? ["--workshop"] : []),
					"-p",
					"--offline",
					"--no-session",
					"--no-title",
					"--no-lsp",
					"--no-extensions",
					"--append-system-prompt",
					"Keep the explicit preference.",
					"Say hello.",
				],
				{
					cwd: tmp.path(),
					env: { HOME: home, PATH: Bun.env.PATH, PI_TEST_RUNTIME: "1" },
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					timeout: 12000,
				},
			);
			const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
			expect({ code, stdout: stdout.trim() }, stderr).toEqual({ code: 0, stdout: "Acknowledged." });
			const request = requests.find(r =>
				r.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("Say hello.")),
			);
			expect(request?.model).toBe("local-chat");
			const system = JSON.stringify(request!.messages.filter(m => m.role === "developer" || m.role === "system"));
			expect(system).toContain("Keep the explicit preference.");
			expect(system).toContain("## About Trailcam");
			expect(system).toContain("Still waiting on you");
			expect(system).toContain("Nothing.");
			expect(system).toContain("Give a big job to a `task` helper in the background");
			prompts.push(system);
		}
		expect(prompts[1]).toBe(prompts[0]);
	},
	30000,
);
