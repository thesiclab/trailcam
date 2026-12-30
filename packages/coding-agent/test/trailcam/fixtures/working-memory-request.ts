import { mkdirSync } from "node:fs";
import { getBundledModel } from "@thesiclab/trailcam-catalog/models";
import {
	messageEnd,
	messageStart,
	textEvents,
	toolUseBlock,
	wholeBlock,
	type AnthropicEvent,
} from "../../../../ai/test/helpers/tai10-anthropic";
import { sseResponse } from "../../../../ai/test/helpers/tai5";
import { Settings } from "../../../src/config/settings";
import { createNoOpUIContext } from "../../../src/extensibility/extensions/noop-ui-context";
import type { ExtensionFactory } from "../../../src/extensibility/extensions/types";
import { initializeExtensions } from "../../../src/modes/runtime-init";
import { SessionManager } from "../../../src/session/session-manager";
import { EssenceClient } from "../../../src/trailcam/essence/client";
import { EssenceProfile } from "../../../src/trailcam/essence/consent";
import { LearningOwners } from "../../../src/trailcam/essence/learning-owners";
import { MemoryRuntime } from "../../../src/trailcam/essence/memory";
import { LeanSessionKit } from "../../helpers/sdk-lean-session";

// IDs, user prompts, model replies and source contents deliberately share no marker by accident.
export const id = {
	rules: "landscape:calendar",
	match: "landscape:orchard",
	omitted: "landscape:floodplain",
	browse: "landscape:quarry",
};
export const mark = {
	identity: "IDENTITY-c62f",
	rules: "RULES-72fe",
	excerpt: "EXCERPT-b44c",
	tail: "TAIL-32cd",
	edited: "REVISION-dc67",
	omitted: "UNSENT-93bb",
	browse: "BROWSED-19ad",
	summary: "SUMMARY-272b",
};
function stream(events: AnthropicEvent[]) {
	return sseResponse(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
}
export const ok = () => stream(textEvents("Received."));
export const readMemory = (callId: string, documentId: string) =>
	stream([
		messageStart(),
		...toolUseBlock(0, callId, "essence_read", JSON.stringify({ id: documentId })),
		...messageEnd("tool_use"),
	]);
export const readFile = (path: string, callId = "toolu_file") =>
	stream([messageStart(), ...toolUseBlock(0, callId, "read", JSON.stringify({ path })), ...messageEnd("tool_use")]);
export const createPlan = (items: string[]) =>
	stream([
		messageStart(),
		...toolUseBlock(
			0,
			"toolu_plan",
			"todo",
			JSON.stringify({ op: "init", list: [{ phase: "Private phase", items }] }),
		),
		...messageEnd("tool_use"),
	]);
export const summary = () =>
	stream([
		messageStart(),
		...wholeBlock(0, { type: "compaction", content: mark.summary, signature: "sig-fixture" }),
		...messageEnd("compaction"),
	]);

/** This is the receiving Messages API, not a prompt preview, streamFn replacement, or onPayload spy. */
export class RequestFixture {
	readonly kit = new LeanSessionKit("working-request-", { keys: ["anthropic"] });
	readonly bodies: string[] = [];
	readonly replies: (() => Response | Promise<Response>)[] = [];
	readonly server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request: Request) => {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages")
				return new Response(null, { status: 404 });
			this.bodies.push(await request.text());
			return (this.replies.shift() ?? ok)();
		},
	});
	readonly cwd = this.kit.dir.join("project");
	readonly profile = new EssenceProfile(this.kit.dir.path(), "fixture", this.cwd);
	readonly binding = {
		mode: "fresh",
		scope: "personal",
		path: this.profile.freshPath,
		learning: false,
		context: { landscape: id.rules },
	} as const;
	revision = mark.excerpt;
	readonly reads: string[] = [];
	readonly client = new EssenceClient(async req => {
		const page = (id: string, text: string, omitted = false) => ({ id, text, omitted });
		let result: unknown;
		switch (req.op) {
			case "describe":
				result = {
					packageVersion: "3.8.0",
					protocol: { major: 1, minor: 0 },
					storeFormats: { read: [1], write: [1] },
					capabilities: { store: 1, context: 1, browse: 1 },
				};
				break;
			case "store.inspect":
				result = {
					kind: "native",
					format: 1,
					writable: true,
					migrationRequired: false,
					documents: { portrait: 1, landscapes: 4, months: 0 },
				};
				break;
			case "context.select":
				result =
					req.args.event === "input"
						? {
								items: String(req.args.query).includes("harvest")
									? [page(id.match, this.revision, true), page(id.rules, mark.rules)]
									: [],
								omittedIds: [id.omitted],
							}
						: { items: [page("portrait", mark.identity), page(id.rules, mark.rules)], omittedIds: [] };
				break;
			case "browse.list":
				result = {
					items:
						req.args.kind === "landscape"
							? [
									{ id: id.match, title: "Orchard", triggers: ["harvest"] },
									{ id: id.browse, title: "Quarry" },
								]
							: [],
					nextCursor: null,
				};
				break;
			case "browse.read": {
				const key = String(req.args.id);
				const pages: Record<string, string> = {
					[id.match]: `${this.revision}\n${mark.tail}`,
					[id.browse]: mark.browse,
					[id.omitted]: mark.omitted,
					[id.rules]: mark.rules,
					portrait: mark.identity,
				};
				if (!Object.hasOwn(pages, key)) throw new Error(`Unexpected fixture document: ${key}`);
				this.reads.push(key);
				result = { id: key, text: pages[key], baseHash: "a".repeat(64), nextCursor: null };
				break;
			}
			default:
				throw new Error(`Unexpected companion operation: ${req.op}`);
		}
		return { v: 1, id: req.id, ok: true, result };
	});
	async init() {
		mkdirSync(this.cwd);
		mkdirSync(this.profile.freshPath, { recursive: true, mode: 0o700 });
		await this.profile.save(undefined, this.binding);
	}
	async chat(options: { manager?: SessionManager; extensions?: ExtensionFactory[] } = {}) {
		const manager = options.manager ?? SessionManager.create(this.cwd, this.kit.dir.join("sessions"));
		const runtime = new MemoryRuntime(() => this.profile, this.client, new LearningOwners(null));
		const session = await this.kit.start({
			cwd: this.cwd,
			tuiTranscript: true,
			sessionManager: manager,
			rules: [],
			cacheWarming: "off",
			getApiKey: async model => {
				if (model.baseUrl !== this.server.url.origin) throw new Error("Only the fixture endpoint is allowed");
				return "test-key";
			},
			settings: Settings.isolated({ "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 }),
			model: {
				...getBundledModel("anthropic", "claude-opus-5-5"),
				baseUrl: this.server.url.origin,
				remoteCompaction: { api: "anthropic-messages", enabled: true },
			},
			extensions: [pi => runtime.register(pi), ...(options.extensions ?? [])],
		});
		const ui = createNoOpUIContext(() => false);
		await initializeExtensions(session, {
			mode: "tui",
			uiContext: ui,
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});
		return {
			session,
			manager,
			browse: async () => {
				const choices = ["Landscapes", `Quarry · ${id.browse}`, "Back"];
				ui.select = async (_title, options) => {
					const next = choices.shift();
					if (!next || !options.includes(next)) throw new Error("Fixture browse choice was not available");
					return next;
				};
				await runtime.menu(
					"browse",
					session.extensionRunner!.createContext(),
					this.binding,
					await this.client.describe(),
					false,
				);
			},
		};
	}
	async [Symbol.asyncDispose]() {
		try {
			await this.kit[Symbol.asyncDispose]();
		} finally {
			this.server.stop(true);
		}
	}
}
