import { afterEach, describe, expect, it, vi } from "bun:test";
import { Type } from "@thesiclab/trailcam-omptype/typebox";
import { Agent, type AgentMessage, type AgentTool } from "@thesiclab/trailcam-agent-core";
import type { Context, ImageContent } from "@thesiclab/trailcam-ai";
import { createMockModel, type MockResponseSource } from "@thesiclab/trailcam-ai/providers/mock";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import type { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { ExtensionRuntime } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/runner";
import type { BeforeAgentStartEvent, Extension } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@thesiclab/trailcam-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@thesiclab/trailcam-coding-agent/session/agent-session-types";
import { convertToLlm } from "@thesiclab/trailcam-coding-agent/session/messages";
import { SessionManager } from "@thesiclab/trailcam-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@thesiclab/trailcam-coding-agent/session/session-provider-boundary";

const BASE = ["base identity", "base tools"];
const PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

function extension(name: string, handler: (event: BeforeAgentStartEvent) => Promise<unknown>): Extension {
	return {
		path: name,
		resolvedPath: name,
		handlers: new Map([
			["before_agent_start", [async (...args: unknown[]) => handler(args[0] as BeforeAgentStartEvent)]],
		]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function tool(name: string, run: () => Promise<void> = async () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			await run();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};
}

const makeTools = () => [tool("old_tool"), tool("new_tool")];

/** A pause point: `pause` signals `started` and blocks until `release` resolves. */
function gate() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started,
		release,
		pause: async () => {
			started.resolve();
			await release.promise;
		},
	};
}

const queued = (text: string) => ({ content: [{ type: "text" as const, text }] });
const userOrCustom = (messages: AgentMessage[]) =>
	messages.filter(message => message.role === "user" || message.role === "custom");
const customOf = (messages: AgentMessage[], type: string) =>
	messages.filter(message => message.role === "custom" && message.customType === type);

describe("queued user delivery policy", () => {
	let session: AgentSession;

	afterEach(async () => {
		await session?.dispose();
		vi.restoreAllMocks();
	});

	function setup(
		responses: MockResponseSource = Array.from({ length: 8 }, () => ({ content: ["done"] })),
		rebuildSystemPrompt?: AgentSessionConfig["rebuildSystemPrompt"],
		options: { settings?: Settings; tools?: AgentTool[]; policy?: boolean } = {},
	) {
		const mock = createMockModel({ responses });
		const requests: Context[] = [];
		const events: BeforeAgentStartEvent[] = [];
		const delivered: AgentMessage[] = [];
		const manager = SessionManager.inMemory();
		// Only credential and model lookups are needed; requests use the local scripted provider.
		const registry = { getApiKey: async () => "test-key", find: () => undefined } as unknown as ModelRegistry;
		let beforePrepare: (() => Promise<void>) | undefined;
		const extensions = [
			extension("policy", async event => {
				events.push(structuredClone(event));
				await beforePrepare?.();
				if (options.policy === false) return undefined;
				const mode = manager
					.getBranch()
					.findLast(entry => entry.type === "custom" && entry.customType === "policy-mode");
				const data = mode?.type === "custom" ? mode.data : undefined;
				const enabled = !data || typeof data !== "object" || !("enabled" in data) || data.enabled !== false;
				return {
					systemPrompt: enabled ? [...event.systemPrompt, `policy:${event.prompt}`] : event.systemPrompt,
					message: { customType: "prepared-context", content: `context:${event.prompt}`, display: false },
				};
			}),
			extension("independent", async event =>
				options.policy === false ? undefined : { systemPrompt: [...event.systemPrompt, "independent policy"] },
			),
		];
		const runner = new ExtensionRunner(extensions, new ExtensionRuntime(), manager.getCwd(), manager, registry);
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: BASE, tools: options.tools ?? [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: (model, context, options) => {
				requests.push({
					systemPrompt: [...(context.systemPrompt ?? [])],
					messages: structuredClone(context.messages),
					tools: context.tools ? [...context.tools] : undefined,
				});
				return mock.stream(model, context, options);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			modelRegistry: registry,
			extensionRunner: runner,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			toolRegistry: new Map(options.tools?.map(tool => [tool.name, tool])),
			builtInToolNames: options.tools?.map(tool => tool.name),
			rebuildSystemPrompt,
		});
		session.subscribe(event => {
			if (event.type === "message_end") delivered.push(event.message);
		});
		/** Joined system prompt of the request at `index` (negative counts from the end). */
		const prompt = (index: number) => requests.at(index)?.systemPrompt?.join("\n") ?? "";
		return {
			agent,
			requests,
			events,
			delivered,
			manager,
			extensions,
			prompt,
			/** Asserts the request at `index` carries `present` and not `absent`. */
			expectPrompt: (index: number, present: string, absent: string | RegExp) => {
				expect(prompt(index)).toContain(present);
				expect(prompt(index)).not.toMatch(absent);
			},
			toolsAt: (index: number) => requests.at(index)?.tools?.map(tool => tool.name),
			pausePreparation: (fn?: () => Promise<void>) => {
				beforePrepare = fn;
			},
			/** Holds preparation at the policy hook, runs `stop` there, then releases it. */
			interrupt: async (start: () => Promise<unknown>, stop: () => Promise<unknown> = () => session.abort()) => {
				const held = gate();
				beforePrepare = held.pause;
				const run = start();
				await held.started.promise;
				const stopped = stop();
				held.release.resolve();
				await Promise.all([run, stopped]);
				beforePrepare = undefined;
			},
		};
	}

	/** A session whose base prompt names its active tools, so switching tools changes the base. */
	async function setupTools() {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"tools.commands": false,
		});
		const fixture = setup(
			undefined,
			async toolNames => ({ systemPrompt: [...BASE, `tools:${toolNames.join(",")}`] }),
			{ settings, tools: makeTools() },
		);
		await session.setActiveToolsByName(["old_tool"]);
		return fixture;
	}

	it("prepares idle steer and follow-up from saved policy, never for synthetic continuations", async () => {
		const { requests, manager, events, delivered } = setup();
		await session.steer("first queued task");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("off steer");
		await session.waitForIdle();
		manager.appendCustomEntry("policy-mode", { enabled: true });
		await session.followUp("on follow-up");
		await session.waitForIdle();
		await session.followUp("internal continuation", undefined, { synthetic: true });
		await session.waitForIdle();
		const on = [...BASE, "policy:on follow-up", "independent policy"];
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:first queued task", "independent policy"],
			[...BASE, "independent policy"],
			on,
			on,
		]);
		expect(events.map(event => event.prompt)).toEqual(["first queued task", "off steer", "on follow-up"]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:first queued task", attribution: "user" },
			{ content: "context:off steer" },
			{ content: "context:on follow-up" },
		]);
	});

	it("refreshes policy for live queued work without preparing tool-free iterations again", async () => {
		const held = gate();
		const { requests, manager, events } = setup([
			async () => {
				await held.pause();
				return { content: ["first response"] };
			},
			{ content: ["queued response"] },
		]);
		const prompt = session.prompt("running");
		await held.started.promise;
		manager.appendCustomEntry("policy-mode", { enabled: false });
		await session.steer("live steer");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:running", "independent policy"],
			[...BASE, "independent policy"],
		]);
		expect(events.map(event => event.prompt)).toEqual(["running", "live steer"]);
	});

	it("prepares all actual user bodies in a batch and preserves skill identity and companions", async () => {
		const { agent, requests, delivered, events } = setup();
		agent.setSteeringMode("all");
		const companion: AgentMessage = {
			role: "custom",
			customType: "workflow-notice",
			content: "hidden notice",
			display: false,
			attribution: "user",
			timestamp: 1,
		};
		const skill: AgentMessage = {
			role: "custom",
			customType: "skill-prompt",
			content: [{ type: "text", text: "expanded " }, { type: "text", text: "skill body" }, PNG],
			display: true,
			attribution: "user",
			details: { name: "review", args: "focus", __queueChipText: "/skill:review focus" },
			timestamp: 2,
		};
		agent.steer(companion);
		agent.steer(skill);
		await session.steer("second task");
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["expanded skill body\n\nsecond task"]);
		expect(events[0].images).toEqual([PNG]);
		expect(requests[0].systemPrompt).toEqual([
			...BASE,
			"policy:expanded skill body\n\nsecond task",
			"independent policy",
		]);
		expect(customOf(delivered, "skill-prompt")).toEqual([skill]);
		expect(customOf(delivered, "workflow-notice")).toEqual([companion]);
	});

	it.each<[string, string[], boolean, string[]]>([
		["uses a changed", [...BASE, "updated tool policy"], false, [...BASE, "updated tool policy"]],
		["does not re-enter handlers for a no-op", [...BASE], true, [...BASE, "policy:first", "independent policy"]],
	])("%s base refreshed by a handler in the same request", async (_, rebuilt, policy, expected) => {
		const { requests, events, pausePreparation } = setup(undefined, async () => ({ systemPrompt: rebuilt }), {
			policy,
		});
		pausePreparation(() => session.proposeHeadRefresh());
		await session.steer("first");
		await session.waitForIdle();
		expect(events).toHaveLength(1);
		expect(requests.map(request => request.systemPrompt)).toEqual([expected]);
	});

	it.each(["ordinary", "queued"] as const)(
		"rederives %s overrides from current tools and publishes only the successful context",
		async delivery => {
			const fx = await setupTools();
			let attempts = 0;
			fx.extensions.push(
				extension("attempt-context", async () => ({
					message: { customType: "attempt-context", content: `attempt-context-${++attempts}`, display: false },
				})),
			);
			// Repeating the same tool selection on retry must converge, not invalidate it again.
			fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
			if (delivery === "ordinary") await session.prompt("first");
			else await session.steer("first");
			await session.waitForIdle();
			expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
			for (const part of ["policy:first", "independent policy"]) expect(fx.prompt(0)).toContain(part);
			fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
			const context = JSON.stringify(fx.requests[0].messages);
			expect(context.match(/attempt-context-2/g)).toHaveLength(1);
			expect(context).not.toContain("attempt-context-1");
			expect(context.match(/context:first/g)).toHaveLength(1);
			expect(fx.delivered.filter(message => message.role === "user")).toMatchObject([queued("first")]);
		},
	);

	it("preserves absolute overrides and their downstream chain after a source-base retry", async () => {
		const fx = await setupTools();
		// An absolute policy can intentionally mention old/base text. Never infer a patch from it.
		const absolute = "tools:old_tool is a historical example; use only this absolute policy";
		fx.extensions.push(
			extension("absolute", async () => ({ systemPrompt: absolute })),
			extension("after-absolute", async event => ({ systemPrompt: [...event.systemPrompt, "absolute follower"] })),
		);
		fx.pausePreparation(() => session.setActiveToolsByName(["new_tool"]));
		await session.steer("absolute policy");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
		expect(fx.requests[0].systemPrompt).toEqual([absolute, "absolute follower"]);
	});

	it("retries a base change during returned-image normalization before publishing the request", async () => {
		const fx = await setupTools();
		fx.extensions.push(
			extension("image-context", async () => ({
				message: { customType: "image-context", content: [PNG], display: false },
			})),
		);
		const normalizeImages = SessionProviderBoundary.prototype.normalizeImagesForModel;
		let changed = false;
		vi.spyOn(SessionProviderBoundary.prototype, "normalizeImagesForModel").mockImplementation(async function (
			this: SessionProviderBoundary,
			images,
		) {
			const normalized = await normalizeImages.call(this, images);
			if (!changed) {
				changed = true;
				await session.setActiveToolsByName(["new_tool"]);
			}
			return normalized;
		});
		await session.steer("image policy");
		await session.waitForIdle();
		expect(fx.requests.map(request => request.tools?.map(tool => tool.name))).toEqual([["new_tool"]]);
		fx.expectPrompt(0, "tools:new_tool", "tools:old_tool");
		expect(fx.prompt(0)).toContain("policy:image policy");
		expect(JSON.stringify(fx.requests[0].messages).match(/"type":"image"/g)).toHaveLength(1);
	});

	it.each(["ordinary", "queued"] as const)(
		"bounds repeated %s source-base churn and retains the original without publishing staged work",
		async delivery => {
			const fx = await setupTools();
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			let attempts = 0;
			fx.pausePreparation(() => session.setActiveToolsByName([++attempts % 2 === 1 ? "new_tool" : "old_tool"]));
			if (delivery === "ordinary") {
				await expect(session.prompt("retain original")).rejects.toThrow("System prompt changed");
				expect(dropped).toEqual(["retain original"]);
			} else {
				// Use the real queue transaction without the session's idle scheduler swallowing its error.
				fx.agent.steer({ role: "user", ...queued("retain original"), timestamp: 1 });
				await expect(fx.agent.continue()).rejects.toThrow("System prompt changed");
				expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("retain original")]);
			}
			expect(fx.events).toHaveLength(3);
			expect(fx.requests).toEqual([]);
			expect(userOrCustom(fx.delivered)).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toContain("policy:retain original");

			fx.pausePreparation();
			await session.prompt("resumed original");
			await session.waitForIdle();
			// A queued original is still waiting, so it goes out first; a dropped ordinary one never does.
			const [sent, other] = delivery === "queued" ? ["retain", "resumed"] : ["resumed", "retain"];
			fx.expectPrompt(0, `policy:${sent} original`, `policy:${other} original`);
		},
	);

	it("pauses automatic draining after live queued policy exhaustion until an explicit retry", async () => {
		const held = gate();
		const { agent, requests, delivered, extensions } = setup(
			[
				{ content: ["existing turn"] },
				async () => {
					await held.pause();
					return { content: ["running turn"] };
				},
				{ content: ["queued response"] },
				{ content: ["explicit resume response"] },
			],
			async toolNames => ({ systemPrompt: [...BASE, `tools:${toolNames.join(",")}`] }),
			{ tools: makeTools() },
		);
		await session.setActiveToolsByName(["old_tool"]);
		let attempts = 0;
		extensions.push(
			extension("churn", async event => {
				if (event.prompt === "retain original" && ++attempts <= 3) {
					// Stabilize after three changes so a broken scheduler retries once more, not forever.
					await session.setActiveToolsByName([attempts % 2 === 1 ? "new_tool" : "old_tool"]);
				}
			}),
		);
		await session.prompt("existing work");
		await session.steer("running work");
		await held.started.promise;
		await session.steer("retain original");
		held.release.resolve();
		await session.waitForIdle();

		const errors = () => delivered.filter(message => message.role === "assistant" && message.stopReason === "error");
		expect(attempts).toBe(3);
		expect(requests).toHaveLength(2);
		expect(agent.peekSteeringQueue()).toMatchObject([
			{ role: "user", ...queued("retain original"), attribution: "user" },
		]);
		const [error, ...extraErrors] = errors();
		expect(extraErrors).toEqual([]);
		expect(error?.role === "assistant" && error.errorMessage).toContain("System prompt changed");
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:existing work" },
			{ content: "context:running work" },
		]);

		await session.followUp("resume paused queue");
		await session.waitForIdle();
		expect(attempts).toBe(4);
		expect(requests).toHaveLength(4);
		expect(requests[2].tools?.map(tool => tool.name)).toEqual(["new_tool"]);
		expect(requests[2].systemPrompt).toContain("policy:retain original");
		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["existing work", "running work", "retain original", "resume paused queue"].map(queued),
		);
		expect(errors()).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("lets cancellation during retry retain the queued original", async () => {
		const fx = await setupTools();
		const retry = gate();
		let attempts = 0;
		fx.pausePreparation(async () => {
			await session.setActiveToolsByName(["new_tool"]);
			if (++attempts === 2) await retry.pause();
		});
		await session.steer("cancel retry");
		await retry.started.promise;
		const abort = session.abort();
		retry.release.resolve();
		await abort;
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toContain("policy:cancel retry");
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("cancel retry")]);

		fx.pausePreparation();
		await session.prompt("resume cancelled retry");
		await session.waitForIdle();
		expect(fx.requests.length).toBeGreaterThan(0);
		expect(fx.agent.hasQueuedMessages()).toBe(false);
	});

	it("declines a source-base change after preparation without partially committing context", async () => {
		const fx = await setupTools();
		const prepare = fx.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Session queue preparation was not installed");
		fx.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			const preparation = await prepare(messages, signal, queue);
			await session.setActiveToolsByName(["new_tool"]);
			return preparation;
		};
		await session.steer("changed before commit");
		await session.waitForIdle();
		expect(fx.requests).toEqual([]);
		expect(userOrCustom(fx.delivered)).toEqual([]);
		expect(session.systemPrompt.join("\n")).not.toContain("policy:changed before commit");
		expect(fx.agent.peekSteeringQueue()).toMatchObject([queued("changed before commit")]);

		fx.agent.prepareQueuedMessages = prepare;
		await session.prompt("resume commit");
		await session.waitForIdle();
		expect(fx.toolsAt(0)).toEqual(["new_tool"]);
	});

	it("does not apply late policy or context after abort during an extension hook", async () => {
		const held = gate();
		const { agent, requests, delivered, pausePreparation } = setup();
		pausePreparation(held.pause);
		await session.steer("cancel preparation");
		await held.started.promise;
		const abort = session.abort();
		held.release.resolve();
		await abort;
		expect(requests).toEqual([]);
		expect(userOrCustom(delivered)).toEqual([]);
		expect(session.systemPrompt).toEqual(BASE);
		expect(agent.peekSteeringQueue()).toMatchObject([queued("cancel preparation")]);
	});

	it("does not commit an ordinary prompt's stale policy after abort during preparation", async () => {
		const { requests, interrupt } = setup();
		await interrupt(() => session.prompt("cancel ordinary"));
		expect(requests).toEqual([]);
		expect(session.systemPrompt).toEqual(BASE);
	});

	it("prepares a steer after a running tool settles, not on subsequent tool iterations", async () => {
		const held = gate();
		const { agent, requests, events, delivered } = setup([
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: [{ type: "toolCall", name: "work", arguments: {} }] },
			{ content: ["finished"] },
		]);
		let calls = 0;
		agent.setTools([
			tool("work", async () => {
				if (calls++ === 0) await held.pause();
			}),
		]);
		const prompt = session.prompt("initial work");
		await held.started.promise;
		await session.steer("changed work");
		held.release.resolve();
		await prompt;
		await session.waitForIdle();
		expect(events.map(event => event.prompt)).toEqual(["initial work", "changed work"]);
		expect(requests.map(request => request.systemPrompt)).toEqual([
			[...BASE, "policy:initial work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
			[...BASE, "policy:changed work", "independent policy"],
		]);
		expect(customOf(delivered, "prepared-context")).toMatchObject([
			{ content: "context:initial work" },
			{ content: "context:changed work" },
		]);
	});

	/** Holds every model call after the first; `onFirstCall` runs inside the first call's hook. */
	function holdSecondModelCall(agent: Agent, onFirstCall: () => Promise<void> = async () => {}) {
		const held = gate();
		let calls = 0;
		const remove = agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) return onFirstCall();
			if (calls === 2) held.started.resolve();
			await held.release.promise;
		});
		return { ...held, remove };
	}

	it.each(["steering", "followUp"] as const)(
		"withdraws %s input already dequeued for the next model call when interrupted",
		async queue => {
			const { agent, delivered } = setup();
			const image: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
			const enqueue = (text: string) =>
				queue === "steering" ? session.steer(text, [image]) : session.followUp(text, [image]);
			// Queued during the first call, dequeued when it ends, held before the transcript records it.
			const held = holdSecondModelCall(agent, () => enqueue("dequeued input"));
			const ends: AgentMessage[][] = [];
			session.subscribe(event => {
				if (event.type === "agent_end") ends.push(event.messages);
			});
			const run = session.prompt("first task");
			await held.started.promise;
			expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);
			await enqueue("queued after");

			const restored = session.clearQueue({ forInterrupt: true });
			const abort = session.abort();
			held.release.resolve();
			await abort;
			await run;
			held.remove();

			// Neither the aborted turn, a requeue, nor the run's agent_end records it or its context.
			expect(ends).not.toEqual([]);
			expect(
				[...delivered, ...ends.flat()].filter(message =>
					/dequeued input|queued after/.test(JSON.stringify(message)),
				),
			).toEqual([]);
			// The input dequeued first is restored first.
			expect(restored).toEqual({
				steering: [],
				followUp: [],
				[queue]: [
					{ text: "dequeued input", images: [image], richText: ["dequeued input"] },
					{ text: "queued after", images: [image], richText: ["queued after"] },
				],
			});
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		},
	);

	it("withdraws dequeued steering and follow-up into their own queues when interrupted", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent);
		// Queued as the first response yields, so one yield-point drain dequeues both.
		agent.setOnBeforeYield(async () => {
			agent.setOnBeforeYield(undefined);
			await session.steer("dequeued steer");
			await session.followUp("dequeued follow-up");
		});
		const run = session.prompt("first task");
		await held.started.promise;
		expect([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]).toEqual([]);

		const restored = session.clearQueue({ forInterrupt: true });
		const abort = session.abort();
		held.release.resolve();
		await abort;
		await run;
		held.remove();

		expect(delivered.filter(message => JSON.stringify(message).includes("dequeued"))).toEqual([]);
		expect(restored).toEqual({
			steering: [{ text: "dequeued steer", images: undefined, richText: ["dequeued steer"] }],
			followUp: [{ text: "dequeued follow-up", images: undefined, richText: ["dequeued follow-up"] }],
		});
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("leaves input dequeued for the next model call to the continuing run on a plain queue clear", async () => {
		const { agent, delivered } = setup();
		const held = holdSecondModelCall(agent, () => session.steer("dequeued input"));
		const run = session.prompt("first task");
		await held.started.promise;

		// Alt+Up only takes back what is still queued; the run keeps the batch it already took.
		expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
		held.release.resolve();
		await run;
		held.remove();

		expect(delivered.filter(message => message.role === "user")).toMatchObject(
			["first task", "dequeued input"].map(queued),
		);
	});
});
