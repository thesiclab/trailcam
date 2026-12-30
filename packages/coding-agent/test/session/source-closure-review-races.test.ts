import { expect, mock, spyOn, test } from "bun:test";
import { createAssistantMessageEventStream } from "@thesiclab/trailcam-ai";
import { CodexSteerPump } from "@thesiclab/trailcam-ai/providers/openai-codex/live-steering";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import { Settings } from "../../src/config/settings";
import * as smol from "../../src/session/compaction/smolscan";
import * as streamPolicy from "../../src/session/settings-stream-fn";
import { changeSource, closureRevision } from "../../src/session/source-closure";
import { fileSource, workingMemory } from "../../src/session/working-memory";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { assistantMsg, userMsg } from "../utilities";

// This ID has no file or content. Neither test opens a socket or reads a request body.
const source = fileSource("fixture-id.txt");
const model = { ...getBundledModel("openai", "gpt-4o-mini")!, baseUrl: "http://127.0.0.1:1/v1" };

test("a pending continuation cannot pass the active SDK request's admission guard after closure changes", async () => {
	await using kit = new LeanSessionKit("source-admission-", { keys: [model.provider] });
	const active = Promise.withResolvers<() => void>();
	const finish = Promise.withResolvers<void>();
	const dispatch = mock(async (_responseId: string) => ({ accepted: true as const, id: "fixture-steer" }));
	const provider = spyOn(streamPolicy, "createSettingsAwareStreamFn").mockReturnValue((_model, _context, options) => {
		const stream = createAssistantMessageEventStream();
		const admit = options?.beforeDispatch;
		if (!admit) throw new Error("Fixture did not receive the SDK admission guard");
		const message = assistantMsg("Done.");
		admit();
		stream.push({ type: "start", partial: message });
		active.resolve(admit);
		void finish.promise.then(() => stream.push({ type: "done", reason: "stop", message }));
		return stream;
	});
	try {
		const session = await kit.start({ model, toolNames: [], rules: [], cacheWarming: "off" });
		const manager = session.sessionManager;
		workingMemory(manager).publish({ sources: [source], partial: false });
		const prompt = session.prompt("Start the fixture response.");
		try {
			const admit = await Promise.race([
				active.promise,
				prompt.then(() => {
					throw new Error("No active response");
				}),
			]);
			// Use the actual steer pump, stopping at a socket spy. No frame leaves the process.
			for (const change of [false, true]) {
				const preparing = Promise.withResolvers<void>();
				const ready = Promise.withResolvers<void>();
				const settled = Promise.withResolvers<"accepted" | "deferred">();
				const pump = new CodexSteerPump(
					{
						wait: async () => {},
						claim: async signal => {
							preparing.resolve();
							await ready.promise;
							if (signal.aborted) return;
							return {
								messages: [userMsg("Continue.")],
								accept: () => settled.resolve("accepted"),
								reject: () => settled.resolve("deferred"),
							};
						},
					},
					{ steer: dispatch },
					() => [{ role: "user", content: "Continue." }],
					admit,
				);
				pump.start("fixture-response-id");
				await preparing.promise;
				if (change) expect(changeSource(manager, source.id, "close", "user").ok).toBe(true);
				ready.resolve();
				expect(await settled.promise).toBe(change ? "deferred" : "accepted");
				const outcome = await pump.finish();
				expect(outcome.submitted).toBe(!change);
				expect(dispatch).toHaveBeenCalledTimes(1);
			}
		} finally {
			finish.resolve();
			await prompt;
		}
	} finally {
		provider.mockRestore();
	}
}, 30_000);

test("smolscan does not submit a stale projection to its driver after waiting for credentials", async () => {
	await using kit = new LeanSessionKit("source-compaction-", { keys: [model.provider] });
	const session = await kit.start({
		model,
		toolNames: [],
		rules: [],
		cacheWarming: "off",
		settings: Settings.isolated({ modelRoles: { smol: `${model.provider}/${model.id}` } }),
	});
	const manager = session.sessionManager;
	for (const message of [userMsg("One"), assistantMsg("First"), userMsg("Two"), assistantMsg("Second")]) {
		session.agent.appendMessage(message);
		manager.appendMessage(message);
	}
	workingMemory(manager).publish({ sources: [source], partial: false });
	const waiting = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<string>();
	const models = spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
	const auth = spyOn(kit.modelRegistry, "getApiKey").mockImplementation(async () => {
		waiting.resolve();
		return resume.promise;
	});
	// Spy at dispatch admission, not at the provider: no payloads, credentials or messages are inspected.
	const dispatch = spyOn(smol, "runSmolscanCompaction").mockResolvedValue(undefined);
	const operation = session.compact(undefined, { mode: "smolscan" }).then(
		() => undefined,
		error => error,
	);
	try {
		await Promise.race([
			waiting.promise,
			operation.then(error => {
				throw error ?? new Error("No credential wait");
			}),
		]);
		const revision = closureRevision(manager);
		expect(changeSource(manager, source.id, "close", "user").ok).toBe(true);
		expect(closureRevision(manager)).not.toBe(revision);
		resume.resolve("test-key");
		expect(await operation).toHaveProperty("name", "CompactionCancelledError");
		expect(dispatch).not.toHaveBeenCalled();
		// A retry at the new, unchanged revision reaches the driver normally.
		await expect(session.compact(undefined, { mode: "smolscan" })).rejects.toThrow("Nothing to compact");
		expect(dispatch).toHaveBeenCalledTimes(1);
	} finally {
		resume.resolve("test-key");
		await operation;
		dispatch.mockRestore();
		auth.mockRestore();
		models.mockRestore();
	}
}, 30_000);
