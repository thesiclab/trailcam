import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";
import { projectManagerInput } from "../../src/trailcam/project-manager/routing";

const launcher = path.resolve(import.meta.dir, "../../../../trailcam");
const wasm = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));

type ModelRequest = {
	model: string;
	tools?: { function?: { name?: string } }[];
	messages: { role: string; content: unknown }[];
};

function reply(model: string, delta: object, finish = "stop") {
	const chunk = {
		id: "reply",
		object: "chat.completion.chunk",
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

async function chat(home: string, cwd: string, turns: [string, string | string[], string?][]) {
	const sessions = path.join(cwd, "sessions");
	await fs.mkdir(sessions, { recursive: true });
	const columns = 200;
	using vt = KittyTerminal.createSync({ columns, rows: 42, wasm });
	let changed = Promise.withResolvers<void>();
	let screen = "";
	await using terminal = new Bun.Terminal({
		cols: columns,
		rows: 42,
		data(_term, bytes) {
			vt.write(bytes);
			const current = vt.text();
			if (current.trim()) screen = current;
			changed.resolve();
			changed = Promise.withResolvers<void>();
		},
	});
	const proc = Bun.spawn([launcher, "--offline", "--no-title", "--no-lsp", "--session-dir", sessions], {
		cwd,
		terminal,
		timeout: 12_000,
		env: {
			HOME: home,
			PATH: process.env.PATH,
			TERM: "xterm-256color",
			PI_TUI_NATIVE: "0",
			OMP_TUI_NATIVE: "0",
			TRAILCAM_NO_ESSENCE: "1",
			BUN_CONFIG_NO_INSTALL: "1",
			AWS_EC2_METADATA_DISABLED: "true",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			NO_PROXY: "127.0.0.1,localhost",
		},
	});
	async function see(text: string) {
		while (!screen.includes(text)) {
			if (proc.exitCode !== null || proc.signalCode) throw new Error(`Missing ${text}:\n${screen}`);
			await Promise.race([changed.promise, proc.exited]);
		}
	}
	try {
		await see("Open Chats");
		terminal.write("\x1bOS");
		for (const [line, expected, key = "\r"] of turns) {
			terminal.write(`${line}${key}`);
			for (const text of typeof expected === "string" ? [expected] : expected) await see(text);
		}
	} finally {
		proc.kill();
		await proc.exited;
	}
	const transcripts = [];
	for await (const file of new Bun.Glob("*.jsonl").scan({ cwd: sessions, absolute: true })) {
		transcripts.push(await Bun.file(file).text());
	}
	return transcripts.join("\n");
}

test.each([
	"$ print(1)",
	"$$\tprint(2)",
	"!! echo local",
	"! echo local",
	"? a side question",
	"-> after this",
	"=> after this",
])("leaves local composer command %j outside dedicated PM routing", text => {
	expect(projectManagerInput(text, undefined, false, true)).toBeUndefined();
});

test("keeps dollar-prefixed prose and explicitly addressed messages in the PM conversation", () => {
	expect(projectManagerInput("$HOME docs", undefined, false, true)).toEqual({ kind: "message", text: "$HOME docs" });
	expect(projectManagerInput("@pm $ print(1)", undefined, false, true)).toEqual({
		kind: "message",
		text: "$ print(1)",
	});
});

test.skipIf(process.platform === "win32")(
	"shows private PM turns and multiline status locally without saving them to the main transcript",
	async () => {
		using tmp = TempDir.createSync("trailcam-pm-pty-");
		const home = tmp.join("home");
		const dir = path.join(home, ".trailcam", "agent");
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		// A profile that has run `trailcam import claude-code` holds its receipt; the coordinator must still open.
		await fs.writeFile(path.join(dir, "claude-code-import.json"), JSON.stringify({ version: 1, projects: {} }), {
			mode: 0o600,
		});
		const models = ["main-chat", "desk-coordinator", "helper-model"].map(id => ({
			id,
			name: id,
			contextWindow: 65536,
			maxTokens: 2048,
			reasoning: false,
		}));
		const calls: ModelRequest[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "GET") return Response.json({ object: "list", data: models });
				const body = (await req.json()) as ModelRequest;
				const user = JSON.stringify(body.messages.filter(m => m.role === "user").map(m => m.content));
				if (user.includes("What is 17 times 23?")) return reply(body.model, { content: "391" });
				calls.push(body);
				if (body.model === "main-chat") {
					if (user.includes("ConsultPM") && !user.includes("MainAgain")) {
						if (body.messages.some(message => message.role === "tool")) {
							return reply(body.model, { content: "Main finished its consultation." });
						}
						return reply(
							body.model,
							{
								tool_calls: [
									{
										index: 0,
										id: "call_project_manager",
										type: "function",
										function: { name: "project_manager", arguments: "{}" },
									},
								],
							},
							"tool_calls",
						);
					}
					return reply(body.model, { content: user.includes("MainAgain") ? "Back at main." : "Private reply." });
				}
				if (user.includes("AskFromDesk")) return reply(body.model, { content: "Dedicated PM reply." });
				const actions = body.messages.filter(m => m.role === "tool").length;
				if (actions === 3) return reply(body.model, { content: "Spec saved." });
				const request = {
					id: "orchard",
					title: "Orchard proposal",
					outcome: "Reviewable spec",
					exclusions: ["Build"],
					decisionMaker: "operator",
					dependencies: [],
					owner: "PM",
					trigger: { event: "spec review" },
					allowedKinds: ["spec"],
					criteria: [
						{
							id: "spec",
							description: "Draft spec",
							proof: {
								description: "Artifact saved for review",
								source: "native-draft",
								target: { resource: "orchard" },
							},
						},
					],
				};
				const draftStep = {
					id: "proposal",
					kind: "spec",
					target: { resource: "orchard" },
					owner: "PM",
					trigger: { event: "show for review" },
					proof: "Private proposal",
					failure: "Report missing draft",
				};
				const args = [
					{ type: "create", request },
					{ type: "plan", requestId: "orchard", step: draftStep },
					{
						requestId: "orchard",
						stepId: "proposal",
						body: "Compare two planting layouts before implementation.",
					},
				];
				return reply(
					body.model,
					{
						tool_calls: [
							{
								index: 0,
								id: `call_${actions}`,
								type: "function",
								function: {
									name: actions === 2 ? "pm_draft" : "pm_update",
									arguments: JSON.stringify(args[actions]),
								},
							},
						],
					},
					"tool_calls",
				);
			},
		});
		await Bun.write(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", auth: "none", models },
				},
			}),
		);
		await Bun.write(
			path.join(dir, "config.yml"),
			JSON.stringify({
				projectManager: { enabled: true },
				modelRoles: {
					default: "loopback/main-chat",
					"project-manager": "loopback/desk-coordinator",
					task: "loopback/helper-model",
				},
				startup: { checkUpdate: false, setupWizard: false },
				composer: { predictions: false },
				retry: { enabled: false },
			}),
		);
		const transcript = await chat(home, tmp.join("first"), [
			["PrivateMainOnly", "Private reply."],
			["@pm Spec only for our orchard", "Spec saved."],
			["/pm open", ["Project Manager · /pm back", "Criterion spec: Draft spec. Proof:"]],
			["!! printf 'Local%sExecuted\\n' Bash", "LocalBashExecuted", "\x1b[13;5u"],
			["AskFromDesk", "Dedicated PM reply."],
			["/pm back", "Returned to main conversation."],
			["/pm hold orchard Await editorial review", "Queue updated."],
			["ConsultPM", ["held: Await editorial review", "Main finished its consultation."]],
			["MainAgain", "Back at main."],
		]);
		const coordinator = calls.filter(call => call.model === "desk-coordinator");
		expect(JSON.stringify(coordinator)).toContain("Spec only for our orchard");
		expect(JSON.stringify(coordinator)).not.toContain("PrivateMainOnly");
		const modelCalls = JSON.stringify(calls);
		expect(modelCalls).not.toContain("LocalBashExecuted");
		expect(modelCalls).not.toContain("Local%sExecuted");
		const mainCalls = JSON.stringify(calls.filter(call => call.model === "main-chat"));
		expect(mainCalls).toContain("Project Manager output displayed in the local terminal.");
		expect(transcript).toContain("PrivateMainOnly");
		for (const privateText of [
			"Spec only for our orchard",
			"Spec saved.",
			"AskFromDesk",
			"Dedicated PM reply.",
			"Orchard proposal",
			"Await editorial review",
		]) {
			expect(transcript).not.toContain(privateText);
			expect(mainCalls).not.toContain(privateText);
		}
		expect(calls.some(call => call.model === "helper-model")).toBe(false);
		const names = coordinator[0]!.tools?.map(tool => tool.function?.name);
		expect(names).toContain("pm_snapshot");
		expect(names).toContain("pm_update");
		expect(names).not.toContain("bash");
		expect(names).not.toContain("task");
		const drafts = path.join(dir, "project-manager", "drafts");
		const [file] = await fs.readdir(drafts);
		expect(await fs.readFile(path.join(drafts, file!), "utf8")).toContain("Compare two planting layouts");
		const beforeStatus = calls.length;
		await chat(home, tmp.join("second"), [["/pm status", "held: Await editorial review"]]);
		expect(calls.length).toBe(beforeStatus);
	},
	30_000,
);
