import { prompt } from "@thesiclab/trailcam-utils";
import { isSubagentToolSession } from "../irc/messaging";
import { ToolError } from "../tools/tool-errors";
import { getEnabledEvalPreludes } from "../eval/preludes";
import buildingPage from "../prompts/help/building.md" with { type: "text" };
import repliesPage from "../prompts/help/replies.md" with { type: "text" };
import helpReferenceDoc from "../prompts/internal-urls/help-reference.md" with { type: "text" };
import type { ReplyFormats, ToolSession } from "../tools";
import { parseHelpUrl } from "../tools/doc-topics";
import { getEvalDocTopics } from "../tools/eval-doc-topics";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeHost, SchemeSpec } from "./types";

/** Pages the system prompt links that belong to no tool, by name. */
const HELP_PAGES: Readonly<Record<string, (session: ToolSession) => string>> = {
	// A `/tan` copy keeps the main chat's prompt, so it gets the page that prompt describes: `tanFork` is left out.
	building: ({ taskDepth, advisor }) =>
		prompt.render(buildingPage, { subagent: isSubagentToolSession({ taskDepth, advisor }) }),
	replies: session => {
		const formats = session.replyFormats?.() ?? PLAIN_REPLIES;
		return prompt.render(repliesPage, {
			...formats,
			visuals: formats.renderMermaid || formats.renderSvg || formats.renderEmbeds || formats.autoGraph,
		});
	},
};

const PLAIN_REPLIES: ReplyFormats = {
	interactiveChrome: false,
	renderMermaid: false,
	renderSvg: false,
	renderEmbeds: false,
	autoGraph: false,
	renderBlocks: false,
	reactions: false,
};

/**
 * Handler for `help://<tool>/<topic>`: the reference docs a tool description
 * links, served read-only.
 *
 * URL forms:
 * - help://<tool> - Lists that tool's doc topics
 * - help://<tool>/<topic> - Reads one topic
 * - help://building, help://replies - Read a page that belongs to no tool
 */
export class HelpProtocolHandler implements ProtocolHandler {
	readonly scheme = "help";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: true,
		compactTranscript: true,
	};

	promptReference(host: SchemeHost): string | undefined {
		return host.canRead ? helpReferenceDoc.trim() : undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const session = context?.session;
		if (!session) throw new ToolError("help:// requires a tool session.");
		const target = parseHelpUrl(url.href);
		if (!target) throw new ToolError(`Invalid help:// URL: ${url.href}. Use help://<tool-name>/<topic>.`);
		const { tool, topic } = target;
		if (!tool) throw new ToolError("help:// needs a tool and topic: use help://<tool>/<topic>.");
		const page = topic === null && Object.hasOwn(HELP_PAGES, tool) ? HELP_PAGES[tool] : undefined;
		const content =
			page?.(session) ?? (topic === null ? this.#listTopics(session, tool) : this.#topic(session, tool, topic));
		return { url: url.href, content, contentType: "text/plain", size: Buffer.byteLength(content) };
	}

	/** `help://<tool>`: one line per doc topic, each `help://<tool>/<topic>`. */
	#listTopics(session: ToolSession, name: string): string {
		const topics = this.#topics(session, name);
		const lines: string[] = [];
		for (const topic in topics) lines.push(`help://${name}/${topic}`);
		return lines.join("\n");
	}

	/** `help://<tool>/<topic>`: one named doc topic. */
	#topic(session: ToolSession, name: string, topic: string): string {
		const topics = this.#topics(session, name);
		const doc = topics[topic];
		if (doc === undefined) {
			const available: string[] = [];
			for (const key in topics) available.push(key);
			throw new ToolError(`Unknown topic '${topic}' for ${name}. Available: ${available.join(", ")}.`);
		}
		return doc;
	}

	/** A tool's doc topics; a session without eval still serves the eval docs its assignments link. */
	#topics(session: ToolSession, name: string): Readonly<Record<string, string>> {
		const tool = session.getToolByName?.(name);
		const topics =
			tool?.docTopics?.() ??
			(name === "eval" && !tool
				? getEvalDocTopics({ preludes: getEnabledEvalPreludes(session.getEvalPreludes?.() ?? []) })
				: undefined);
		if (!topics) {
			throw new ToolError(tool ? `Tool '${name}' has no doc topics.` : `No tool '${name}' in this session.`);
		}
		return topics;
	}
}
