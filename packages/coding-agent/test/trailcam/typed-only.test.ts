import { afterEach, expect, test } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { AgentSession } from "../../src/session/agent-session";
import { predictionQuestion } from "../../src/session/composer-prediction-request";
import { SessionManager } from "../../src/session/session-manager";
import { learningSlices } from "../../src/trailcam/essence/learning-slice";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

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
