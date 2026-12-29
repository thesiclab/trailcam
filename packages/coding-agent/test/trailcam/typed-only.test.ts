import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { unregisterCustomApis } from "@thesiclab/trailcam-ai/api-registry";
import { createMockModel, registerMockApi } from "@thesiclab/trailcam-ai/providers/mock";
import type { RichTextPart } from "@thesiclab/trailcam-wire";
import type { EvalPreludeDefinition } from "../../src/eval/preludes";
import { submitInteractiveInput } from "../../src/main";
import type { AgentSession } from "../../src/session/agent-session";
import { predictionQuestion } from "../../src/session/composer-prediction-request";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { learningSlices } from "../../src/trailcam/essence/learning-slice";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { createModeHarness } from "../helpers/tcodingagen19";
import { initRepo } from "../helpers/tcodingagen38";

const API_SOURCE = "trailcam-test/typed-only";
afterEach(() => unregisterCustomApis(API_SOURCE));

/** What the next-message guess and Essence learning would send of this session. */
function sent(session: AgentSession) {
	const branch = session.sessionManager.getBranch();
	return [predictionQuestion(session) ?? "", JSON.stringify([...learningSlices(branch, 0, branch.length - 1)])];
}

test.each<[string, string, readonly RichTextPart[], RegExp]>([
	["a paste", "Fix this: SECRET LOG", ["Fix this: ", { type: "paste", n: 1, content: "SECRET LOG" }], /Fix this:/],
	["a file command", "/deploycheck prod", ["/deploycheck prod"], /Hello there/],
	["a prompt template", "/template prod", ["/template prod"], /Hello there/],
	["a custom command", "/custom prod", ["/custom prod"], /Hello there/],
])(
	"%s reaches the chat model, but not the guess or learning, also after a resume",
	async (_name, text, richText, typed) => {
		registerMockApi(API_SOURCE);
		await using kit = new LeanSessionKit("trailcam-typed-only-", { keys: ["mock"] });
		const model = createMockModel({ handler: { content: ["Done."] } });
		const options = {
			model,
			slashCommands: [{ name: "deploycheck", description: "", content: "SECRET LOG $ARGUMENTS", source: "test" }],
			promptTemplates: [{ name: "template", description: "", content: "SECRET LOG $ARGUMENTS", source: "test" }],
		};
		const session = await kit.start({
			...options,
			sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
		});
		session.setMCPPromptCommands([
			{
				path: "custom.ts",
				resolvedPath: "/custom.ts",
				source: "project",
				command: { name: "custom", description: "", execute: () => "SECRET LOG" },
			},
		]);
		await session.prompt("Hello there", { richText: ["Hello there"] });
		await session.prompt(text, { richText });
		expect(JSON.stringify(model.calls.at(-1)!.context.messages)).toContain("SECRET LOG");
		const file = session.sessionFile!;
		await session.sessionManager.flush();
		const before = sent(session);
		await kit.disposeSessions();
		const resumed = await kit.start({ ...options, sessionManager: await SessionManager.open(file) });
		for (const request of [...before, ...sent(resumed)]) {
			expect(request).toMatch(typed);
			expect(request).not.toContain("SECRET LOG");
		}
	},
);

/** The person's side of what learning would send of this session. */
function learned(session: AgentSession) {
	const branch = session.sessionManager.getBranch();
	return [...learningSlices(branch, 0, branch.length - 1)].flatMap(slice =>
		"messages" in slice ? slice.messages.filter(m => m.role === "user").map(m => m.text) : [],
	);
}

/** An interactive session with a scripted model; `next` runs the next submission, typed or automatic. */
async function interactive() {
	const model = createMockModel({ handler: { content: ["Done."] } });
	const harness = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
	});
	const { mode, session } = harness;
	await mode.init({ suppressWelcomeIntro: true });
	return {
		...harness,
		model,
		async next(text?: string) {
			const input = mode.getUserInput();
			if (text !== undefined) {
				mode.composer.setDraft(text);
				mode.composer.submit();
			}
			await submitInteractiveInput(mode, session, await input);
			await session.waitForIdle();
		},
	};
}

test("the prompt of a built-in command is not learned from, only the words typed after its name", async () => {
	const { dir, session, model, next, dispose } = await interactive();
	try {
		await initRepo(dir);
		await Bun.write(path.join(dir, "note.txt"), "change\n");
		vi.spyOn(session, "getAdvertisedEvalPreludes").mockReturnValue([{ name: "commit" } as EvalPreludeDefinition]);
		await next("Keep subjects short");
		await next("/commit");
		await next("/commit in two parts");
		const request = JSON.stringify(model.calls.at(-1)!.context.messages);
		expect(request).toContain("The user ran `/commit` with: in two parts");
		expect(request).not.toContain('"typed"');
		expect(learned(session)).toEqual(["Keep subjects short", "in two parts"]);
	} finally {
		await dispose();
	}
});

test("a /loop message is learned from once, not again for each repeat", async () => {
	const { mode, session, model, next, dispose } = await interactive();
	try {
		await next("/loop 2 Check the oven");
		await next();
		mode.disableLoopMode();
		expect(model.calls).toHaveLength(2);
		expect(JSON.stringify(model.calls[1]!.context.messages).split("Check the oven")).toHaveLength(3);
		expect(learned(session)).toEqual(["Check the oven"]);
	} finally {
		await dispose();
	}
});

test("a queued message keeps who wrote it", async () => {
	registerMockApi(API_SOURCE);
	await using kit = new LeanSessionKit("trailcam-typed-only-", { keys: ["mock"] });
	const running = Promise.withResolvers<void>();
	const queued = Promise.withResolvers<void>();
	const model = createMockModel({
		handler: async () => {
			running.resolve();
			await queued.promise;
			return { content: ["Done."] };
		},
	});
	const session = await kit.start({ model });
	const first = session.prompt("Hello there", { richText: ["Hello there"] });
	await running.promise;
	await session.prompt("FIRST COMMAND PROMPT", { streamingBehavior: "steer", typed: "steered words" });
	await session.steer("LOOP REPEAT", undefined, { typed: "" });
	await session.followUp("SECOND COMMAND PROMPT", undefined, { typed: "queued words" });
	queued.resolve();
	await first;
	await session.waitForIdle();
	expect(learned(session)).toEqual(["Hello there", "steered words", "queued words"]);
});

test("a message without composer data still counts as typed, as older versions stored it", async () => {
	registerMockApi(API_SOURCE);
	await using kit = new LeanSessionKit("trailcam-typed-only-", { keys: ["mock"] });
	const session = await kit.start({ model: createMockModel({ handler: { content: ["Done."] } }) });
	await session.prompt("I like short answers");
	expect(learned(session)).toEqual(["I like short answers"]);
});
