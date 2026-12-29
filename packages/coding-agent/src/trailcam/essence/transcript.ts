// SPDX-License-Identifier: MIT
// Adapted from Essence adapters/omp, relicensed MIT by its author.
// Copyright (c) 2026 Essence contributors.
import * as fs from "node:fs";
import type { AgentMessage } from "@thesiclab/trailcam-agent-core";
import type { AssistantMessage, UserMessage } from "@thesiclab/trailcam-ai";
import { parseTextSignature } from "@thesiclab/trailcam-ai/providers/openai-shared";
import type { ExtensionContext } from "../../extensibility/extensions/types";
import type { SessionEntry } from "../../session/session-entries";

const toolNames: Record<string, string> = {
	bash: "Bash",
	edit: "Edit",
	glob: "Glob",
	grep: "Grep",
	read: "Read",
	write: "Write",
};

export function claudeToolName(name: string): string {
	return Object.hasOwn(toolNames, name) ? toolNames[name] : name;
}

export function claudeToolInput(name: string, input: object): Record<string, unknown> {
	if ((name === "read" || name === "edit" || name === "write") && "path" in input && typeof input.path === "string") {
		return { ...input, file_path: input.path };
	}
	return input as Record<string, unknown>;
}

export function visibleText(content: readonly { type: string }[] | undefined): { type: "text"; text: string }[] {
	const blocks: { type: "text"; text: string }[] = [];
	for (const part of content ?? []) {
		if (part.type === "text" && "text" in part && typeof part.text === "string") {
			blocks.push({ type: "text", text: part.text });
		}
	}
	return blocks;
}

/** A reply's answer, without the commentary some models mark apart from it. */
export function finalText(msg: AssistantMessage): string {
	return msg.content
		.filter(
			p =>
				p.type === "text" &&
				(!p.textSignature || (parseTextSignature(p.textSignature)?.phase ?? "final_answer") === "final_answer"),
		)
		.map(p => (p.type === "text" ? p.text : ""))
		.join("\n");
}

/** The message the person typed that started this turn; undefined when something else did. */
export function typedMessage(messages: readonly AgentMessage[]): UserMessage | undefined {
	const user = messages.findLast(m => m.role === "user" || (m.role === "custom" && m.attribution === "user"));
	return user?.role === "user" && user.attribution === "user" && !user.synthetic && !user.parentIrc ? user : undefined;
}

function claudeRow(entry: SessionEntry): object | undefined {
	const identity = { uuid: entry.id, timestamp: entry.timestamp };
	if (entry.type === "compaction") {
		return { ...identity, type: "user", isCompactSummary: true, message: { content: "" } };
	}
	if (entry.type !== "message") return;
	const { message } = entry;
	switch (message.role) {
		case "user": {
			const content = typeof message.content === "string" ? message.content : visibleText(message.content);
			return { ...identity, type: "user", message: { content } };
		}
		case "assistant": {
			const content: object[] = [];
			for (const part of message.content) {
				if (part.type === "text") content.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") {
					content.push({
						type: "tool_use",
						id: part.id,
						name: claudeToolName(part.name),
						input: claudeToolInput(part.name, part.arguments),
					});
				}
			}
			return {
				...identity,
				type: "assistant",
				message: {
					content,
					model: message.model,
					usage: {
						input_tokens: message.usage.input,
						cache_read_input_tokens: message.usage.cacheRead,
						cache_creation_input_tokens: message.usage.cacheWrite,
					},
				},
			};
		}
		case "toolResult":
			return {
				...identity,
				type: "user",
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: message.toolCallId,
							content: visibleText(message.content),
							is_error: message.isError,
						},
					],
				},
			};
	}
}

/** Essence readers keep byte offsets into Claude-shaped JSONL; never rewrite the sidecar on a branch change. */
export function createTranscriptProjection(): (manager: ExtensionContext["sessionManager"]) => string | undefined {
	let cursor: { file: string; device: number; inode: number; size: number; ids: Set<string> } | undefined;
	return manager => {
		const sessionFile = manager.getSessionFile();
		if (!sessionFile || !fs.existsSync(sessionFile)) return;
		const file = `${sessionFile}.essence-hooks`;
		let fd: number | undefined;
		try {
			const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDWR } = fs.constants;
			fd = fs.openSync(file, O_RDWR | O_APPEND | O_CREAT | (O_NOFOLLOW ?? 0) | O_NONBLOCK, 0o600);
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1) return;
			if (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) return;
			if (
				cursor?.file !== file ||
				cursor.device !== stat.dev ||
				cursor.inode !== stat.ino ||
				cursor.size !== stat.size
			) {
				const data = fs.readFileSync(fd, "utf8");
				if (data && !data.endsWith("\n")) return;
				const rows: unknown[] = Bun.JSONL.parse(data);
				const ids = new Set<string>();
				for (const row of rows) {
					if (row && typeof row === "object" && "uuid" in row && typeof row.uuid === "string") ids.add(row.uuid);
				}
				cursor = { file, device: stat.dev, inode: stat.ino, size: stat.size, ids };
			}
			const branch = manager.getBranch();
			let start = branch.length;
			while (start > 0 && !cursor.ids.has(branch[start - 1].id)) start--;
			let append = "";
			for (; start < branch.length; start++) {
				const entry = branch[start];
				const row = claudeRow(entry);
				if (!row) continue;
				append += `${JSON.stringify(row)}\n`;
				cursor.ids.add(entry.id);
			}
			if (append) {
				fs.writeFileSync(fd, append);
				cursor.size += Buffer.byteLength(append);
			}
			return file;
		} catch {
			cursor = undefined;
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	};
}
