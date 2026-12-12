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
import { trailcamValue, WORKSHOP_WORKER } from "../../src/trailcam/workshop";

const launcher = path.resolve(import.meta.dir, "../../../../trailcam");

test("workshop preferences yield to explicit settings without persisting or granting a model", async () => {
	using tmp = TempDir.createSync("trailcam-workshop-");
	const config = tmp.join("config.yml");
	const content = "tools:\n  approval:\n    bash: deny\n    write: prompt\nmodelRoles:\n  default: local/chat\n";
	await Bun.write(config, content);
	const options = { agentDir: tmp.path(), cwd: tmp.path() };
	const ordinary = await Settings.loadReadOnly(options);
	const workshop = await Settings.loadIsolated({ ...options, workshopProfile: true });
	const worker = (settings: Settings) =>
		resolveAgentModelSelection({ settings, agentModel: "@task", activeModelPattern: "local/chat" }).patterns;
	expect(worker(workshop)).toEqual([WORKSHOP_WORKER]);
	expect(worker(ordinary)).not.toEqual([WORKSHOP_WORKER]);
	expect(workshop.grantAuthority().getModelRole("task")).toBeUndefined();
	expect(workshop.getModelRole("default")).toBe("local/chat");
	expect(cfgTuiScreen.get(workshop)).toBe("fullscreen");
	expect(cfgDisplayToolActivity.get(workshop)).toBe("concise");
	expect(cfgHideThinkingBlock.get(workshop)).toBe(true);
	const approval = resolveApprovalFromContext({ settings: workshop });
	for (const [name, policy] of [
		["bash", "deny"],
		["write", "prompt"],
		["read", "allow"],
	] as const) {
		expect(resolveApproval({ name }, {}, approval.approvalMode, approval.userPolicies).policy).toBe(policy);
	}
	await Bun.write(
		config,
		`${content}tui:\n  screen: inline\ndisplay:\n  toolActivity: detailed\nhideThinkingBlock: false\n`,
	);
	await workshop.reloadFromDisk();
	expect(cfgTuiScreen.get(workshop)).toBe("inline");
	expect(cfgDisplayToolActivity.get(workshop)).toBe("detailed");
	expect(cfgHideThinkingBlock.get(workshop)).toBe(false);
	const override = workshop.overlay({ "tools.approvalMode": "always-ask", modelRoles: { task: "local/worker" } });
	expect(worker(override)).toEqual(["local/worker"]);
	expect(resolveApprovalFromContext({ settings: override }).approvalMode).toBe("always-ask");
	expect(await Bun.file(config).text()).not.toContain(WORKSHOP_WORKER);
});

test("every Trailcam session defaults to the split-screen look; only the workshop changes delegation", async () => {
	using tmp = TempDir.createSync("trailcam-defaults-");
	const settings = await Settings.loadReadOnly({ agentDir: tmp.path(), cwd: tmp.path() });
	expect(settings.workshopProfile).toBe(false);
	expect(cfgTuiScreen.get(settings)).toBe("fullscreen");
	expect(cfgDisplaySplitToolDetails.get(settings)).toBe(true);
	expect(cfgDisplayMessageFrames.get(settings)).toBe(true);
	expect(cfgHideThinkingBlock.get(settings)).toBe(true);
	expect(cfgDisplayToolActivity.get(settings)).toBe("concise");
	expect(cfgTaskEager.get(settings)).not.toBe("preferred");
	expect(settings.getModelRole("task")).toBeUndefined();
});

test("inline and single-pane preferences do not remove independently selected message frames", () => {
	expect(trailcamValue("display.splitToolDetails", undefined, { tui: { screen: "inline" } }, false)).toBe(false);
	expect(trailcamValue("display.splitToolDetails", false, { tui: { screen: "fullscreen" } }, false)).toBe(false);
	expect(trailcamValue("display.messageFrames", undefined, { tui: { screen: "inline" } }, false)).toBe(true);
	expect(trailcamValue("display.messageFrames", false, {}, false)).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"the launch flag changes only the selected chat's provider input and reports a missing worker",
	async () => {
		using tmp = TempDir.createSync("trailcam-workshop-cli-");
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
		for (const workshop of [true, false]) {
			requests.length = 0;
			const proc = Bun.spawn(
				[
					launcher,
					...(workshop ? ["--workshop", "--approval-mode", "always-ask"] : []),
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
			expect(system.includes("Still waiting on you")).toBe(workshop);
			expect(system.includes("Nothing.")).toBe(workshop);
			expect(system.includes("do not poll or wait in the foreground")).toBe(workshop);
			expect(stderr.includes("routine tool approvals: always-ask")).toBe(workshop);
			expect(stderr.includes(`Workshop worker ${WORKSHOP_WORKER} is unavailable`)).toBe(workshop);
		}
	},
	30000,
);
