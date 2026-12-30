import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@thesiclab/trailcam-ai";
import type { ExtensionContext } from "../../src/extensibility/extensions/types";
import { buildBranchContext } from "../../src/session/session-context";
import { SessionManager } from "../../src/session/session-manager";
import {
	changeSource,
	closedSources,
	filterClosedMessages,
	filterClosureEntries,
} from "../../src/session/source-closure";
import { essenceSource, fileSource, type WorkingSource, workingMemory } from "../../src/session/working-memory";
import type { GrepToolDetails } from "../../src/tools/details/grep";
import type { ReadToolDetails } from "../../src/tools/details/read";
import { type EssenceAccess, essenceTools } from "../../src/trailcam/essence/tools";

const root = "/synthetic/project";
const closedFile = fileSource(`${root}/notes.txt`);
function close(chat: SessionManager, source: WorkingSource, actor: "user" | "agent" = "user") {
	workingMemory(chat).publish({ sources: [source], partial: false });
	expect(changeSource(chat, source.id, "close", actor).ok).toBe(true);
	return closedSources(chat);
}
function assistant(call: ToolCall): AssistantMessage {
	return {
		role: "assistant",
		content: [call],
		timestamp: 3,
		model: "fixture",
		provider: "openai",
		api: "openai-responses",
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
function result(call: ToolCall, details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [],
		details,
		isError: false,
		timestamp: 4,
	};
}

describe("source selection from inert tool records", () => {
	it("resolves a relative grep match using the recorded cwd before deciding whether to keep its result", () => {
		const chat = SessionManager.inMemory(root);
		const policy = close(chat, closedFile);
		const call: ToolCall = {
			type: "toolCall",
			name: "grep",
			id: "grep-1",
			arguments: { path: ".", pattern: "example" },
		};
		const details = {
			cwd: root,
			searchPath: root,
			files: ["notes.txt"],
			fileMatches: [{ path: "notes.txt", count: 1 }],
		} satisfies GrepToolDetails;
		expect(fileSource(resolve(details.cwd, details.files[0]!)).id).toBe(closedFile.id);
		const projected = filterClosedMessages([assistant(call), result(call, details)], policy);
		expect(projected.filter(m => m.role === "toolResult").map(m => m.toolCallId)).not.toContain(call.id);
	});

	it("matches a compound read by its recorded resolved component links", () => {
		const chat = SessionManager.inMemory(root);
		const policy = close(chat, closedFile);
		const call: ToolCall = {
			type: "toolCall",
			name: "read",
			id: "read-2",
			arguments: { path: "public.txt;notes.txt" },
		};
		const details = {
			displayReadTargets: ["public.txt", "notes.txt"],
			displayReadTargetLinks: [`${root}/public.txt`, `${root}/notes.txt`],
		} satisfies ReadToolDetails;
		expect(fileSource(details.displayReadTargetLinks[1]!).id).toBe(closedFile.id);
		const projected = filterClosedMessages([assistant(call), result(call, details)], policy);
		expect(projected.filter(m => m.role === "toolResult").map(m => m.toolCallId)).not.toContain(call.id);
	});
});

describe("source projection preserves unrelated working context", () => {
	it("keeps an unrelated compacted tail when the first kept entry is the closed source", () => {
		const chat = SessionManager.inMemory(root);
		chat.appendMessage({ role: "user", content: "Start the calendar draft.", timestamp: 1 });
		const firstKept = chat.appendMessage({
			role: "fileMention",
			files: [{ path: `${root}/notes.txt`, content: "" }],
			timestamp: 2,
		});
		const tail = { role: "user" as const, content: "Schedule it for Tuesday.", timestamp: 3 };
		chat.appendMessage(tail);
		chat.appendCompaction("Calendar draft in progress.", undefined, firstKept, 40);
		const policy = close(chat, closedFile);
		const original = chat.getModelBranch();
		expect(buildBranchContext(original).messages).toContainEqual(tail);
		const projected = filterClosureEntries(original, policy);
		expect(buildBranchContext(projected).messages).toContainEqual(tail);
	});

	it("omits native inspections of a closed video file read and retains inspections of a different file", () => {
		const records = (id: string) => {
			const path = `${root}/${id}.mp4`;
			const read: ToolCall = { type: "toolCall", name: "read", id: `read-${id}`, arguments: { path: `${id}.mp4` } };
			const details = {
				resolvedPath: path,
				meta: { source: { type: "path", value: path } },
			} satisfies ReadToolDetails;
			const reference: ToolResultMessage = {
				...result(read, details),
				content: [{ type: "video", videoId: id, mimeType: "video/mp4", sourcePath: `local://${id}` }],
			};
			const frame: ToolCall = {
				type: "toolCall",
				name: "video_read",
				id: `frame-${id}`,
				arguments: { action: "read", video_id: id, start_seconds: 0, end_seconds: 1, modalities: ["frames"] },
				providerMetadata: {
					type: "video_read",
					execution: "client",
					providerItemId: `item-${id}`,
					videoId: id,
					startSeconds: 0,
					endSeconds: 1,
					modalities: ["frames"],
				},
			};
			const inspection: ToolResultMessage = {
				...result(frame, { action: "read", videoId: id }),
				providerMetadata: { type: "video_read", execution: "client", output: { frames: [] } },
			};
			return [assistant(read), reference, assistant(frame), inspection];
		};
		const policy = close(SessionManager.inMemory(root), fileSource(`${root}/first.mp4`));
		const open = records("second");
		const projected = filterClosedMessages([...records("first"), ...open], policy);
		expect(
			projected.flatMap(m =>
				m.role === "assistant" ? m.content.flatMap(b => (b.type === "toolCall" ? [b.id] : [])) : [],
			),
		).toEqual(["read-second", "frame-second"]);
		expect(projected.flatMap(m => (m.role === "toolResult" ? [m.toolCallId] : []))).toEqual([
			"read-second",
			"frame-second",
		]);
		expect(projected).toContainEqual(open[3]);
	});

	it("preserves a separate open video's native frame result when a text file is closed", () => {
		const chat = SessionManager.inMemory(root);
		const policy = close(chat, closedFile);
		const call: ToolCall = {
			type: "toolCall",
			name: "video_read",
			id: "call_video|vrc_1",
			arguments: {
				action: "read",
				video_id: "vid_fixture",
				start_seconds: 1,
				end_seconds: 2,
				modalities: ["frames"],
			},
			providerMetadata: {
				type: "video_read",
				providerItemId: "vrc_1",
				execution: "client",
				videoId: "vid_fixture",
				startSeconds: 1,
				endSeconds: 2,
				modalities: ["frames"],
			},
		};
		const frameResult: ToolResultMessage = {
			...result(call),
			content: [{ type: "text", text: "One frame" }],
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: { frames: [{ timestamp_seconds: 1, image_url: "data:image/png;base64,AQ==" }] },
			},
		};
		const projected = filterClosedMessages(
			[{ ...assistant(call), responseId: "old-response-id" }, frameResult],
			policy,
		);
		const turn = projected.find(m => m.role === "assistant");
		expect(turn?.responseId).toBeUndefined();
		const projectedCall = turn?.content.find(b => b.type === "toolCall");
		expect(projectedCall?.providerMetadata).toEqual(call.providerMetadata);
		const kept = projected.find(m => m.role === "toolResult" && m.toolCallId === call.id);
		expect(kept?.role === "toolResult" ? kept.providerMetadata : undefined).toEqual(frameResult.providerMetadata);
	});

	it("keeps an agent closure when Essence reports that the requested section does not exist", async () => {
		const chat = SessionManager.inMemory(root);
		const id = "landscape:orchard";
		const source = essenceSource(id, "Manual", true);
		close(chat, source, "agent");
		const params = { id, section: "Harvest" };
		const call: ToolCall = { type: "toolCall", name: "essence_read", id: "section-1", arguments: params };
		chat.appendMessage(assistant(call));
		// Exercise Essence's real missing-section response without a companion, files or network.
		const access = {
			store: { section: async () => [] },
			engine: { capabilities: { browse: 1, sectionRead: 1 } },
		} as unknown as EssenceAccess;
		const [read] = essenceTools(() => access);
		const response = await read.execute(call.id, params, undefined, undefined, {} as ExtensionContext);
		expect(response.content).toContainEqual({ type: "text", text: `[${id}] No section “Harvest”.` });
		chat.appendMessage({ ...result(call), ...response, isError: response.isError ?? false });
		expect(closedSources(chat).get(source.id)?.actor).toBe("agent");
	});
});
