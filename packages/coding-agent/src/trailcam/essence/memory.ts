import { logger, untilAborted } from "@thesiclab/trailcam-utils";
import * as prompt from "@thesiclab/trailcam-utils/prompt";
import {
	type IncludePrivateSource,
	privateChatBaseUrl,
	setPrivateChatReference,
} from "../../session/private-chat-reference";
import { essenceSource } from "../../session/working-memory";
import {
	collabGuestConnected,
	collabRoomOpen,
	privateTurnId,
	shouldHidePrivateTurnHistory,
} from "../../session/collab-private-turn";
import { withPrivateDialog } from "../../modes/controllers/private-dialog";
import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolResultEvent,
} from "../../extensibility/extensions/types";
import { AgentRegistry, type AgentRegistryApi } from "../../registry/agent-registry";
import { browse, openDocument, pickDocument, searchMemory } from "./browser";
import { PageEditor } from "./pages";
import { type Description, EssenceClient, EssenceError } from "./client";
import { type Consent, type EssenceProfile, storeIdentity } from "./consent";
import { budget, Content, display, inspectablePortion, kindOf, type LoadEvent, type Moment, nameLine } from "./content";
import { OpenChat } from "./scrapbook";
import type { Settings } from "../../config/settings";
import { resolveApproval, resolveApprovalFromContext } from "../../tools/approval";
import type { LearningOwners } from "./learning-owners";
import { learningSession } from "./learning-journal";
import { masker } from "../small-model";
import { choosePage, recentTurns } from "./page-picker";
import { rememberWord, wantsRemembered } from "./remember";
import { LiveRecall, recallCue } from "./recall";
import notes from "./session-notes.md" with { type: "text" };
import identityInstructions from "./identity-instructions.md" with { type: "text" };
import essenceInstructions from "./memory-instructions.md" with { type: "text" };
import whoYouAre from "../../prompts/system/who-you-are.md" with { type: "text" };
import { type EssenceAccess, essenceTools } from "./tools";

function receipt(bound?: Consent) {
	return bound && bound.mode !== "off"
		? JSON.stringify([bound.mode, bound.scope, bound.path, bound.context])
		: undefined;
}

/** Recheck the same binding under the profile lock, not just when opening an editor. */
export function boundContent(
	profile: EssenceProfile,
	bound: Exclude<Consent, { mode: "off" }>,
	client: EssenceClient,
	writable: boolean,
	expectedIdentity?: string,
	active: () => boolean = () => true,
) {
	const expected = receipt(bound);
	return new Content(client, bound.path, profile.file, writing => {
		if (!active())
			throw new Error("The editor is no longer active. Reopen /essence browse in the original, unshared session.");
		if (receipt(profile.read()) !== expected) throw new Error("Binding changed. Reopen /essence.");
		if (expectedIdentity !== undefined && storeIdentity(bound.path) !== expectedIdentity)
			throw new EssenceError("conflict");
		if (writing && (!writable || bound.mode !== "fresh")) throw new Error("This binding is read-only.");
	});
}

type Bound = Exclude<Consent, { mode: "off" }>;
/** Chat context is on for every binding; the only stored choice is an optional action-rules landscape. */
export type ContextGrant = { landscape?: string };
export function validContext(v: unknown): v is ContextGrant {
	if (!v || typeof v !== "object" || Array.isArray(v)) return false;
	const g = v as Record<string, unknown>;
	return (
		Object.keys(g).every(k => k === "landscape") &&
		(g.landscape === undefined || (typeof g.landscape === "string" && kindOf(g.landscape) === "landscape"))
	);
}
/** The chat model in use, when its transport destination can be verified (#111). Memory follows it. */
interface Destination {
	model: string;
	wireModel: string;
	endpoint: string;
	key: string;
}
function destination(model: ExtensionContext["model"]): Destination | undefined {
	const baseUrl = model && privateChatBaseUrl(model);
	if (!model || !baseUrl) return;
	const target = {
		model: `${model.provider}/${model.id}`,
		wireModel: model.requestModelId ?? model.id,
		endpoint: new Bun.CryptoHasher("sha256").update(baseUrl).digest("hex"),
	};
	return { ...target, key: JSON.stringify(target) };
}
// 16 KiB of reference text per prompt: identity + action rules, newest sketches, prompt-matched landscapes, headers.
const coreBudget = 12_288;
const sketchBudget = 3_072;
/** Room for the list of all landscapes, one line each. */
const listBudget = 6_144;
/** Room for the words above the memory and the document labels. */
const headerBudget = 2_304;
const matchBudget = 3_072;
/** With cards: room for one whole landscape page and five cards. */
const pickBudget = 20_480;
/** The most a message waits for its landscape to be chosen, the companion's ranking included. */
const pickLimitMs = 3_000;
const landscapeRereadLimit = 3;
const rereadType = "essence-reread";
const rememberType = "essence-remember";
const menuNames = {
	browse: "Browse memory",
	search: "Search memory",
	sketch: "Sketchbook",
	context: "Chat context",
} as const;
export type MemoryCommand = keyof typeof menuNames;
interface Selection {
	documents: Map<string, string>;
	omitted: Set<string>;
	/** The list of all landscapes, as the companion wrote it. */
	list: string;
}
/** The Identity section holds at most the template's comment and the user's name. */
function emptyIdentity(core: Selection) {
	const section = core.documents.get("portrait") ?? "";
	return !section
		.replace(/^### 1\. [^\n]*/, "")
		.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
		.trim()
		.replace(nameLine, "")
		.trim();
}
/** The act a tool call is about, for the cards shown before it, and whom or what it is about. */
function moment(event: ToolCallEvent, agents: Pick<AgentRegistryApi, "list">) {
	const input = event.input as Record<string, unknown>;
	if (event.toolName === "bash") {
		// The companion decides whether the command merges a pull request.
		const { command } = input;
		if (typeof command === "string" && /merge/i.test(command)) return { action: { command }, about: command };
	} else if (event.toolName === "task") {
		const tasks = Array.isArray(input.tasks) ? input.tasks : [input];
		const about = JSON.stringify(tasks.map(task => task?.name ?? task?.task));
		return { action: { before: "build" as Moment }, about };
	} else if (event.toolName === "write" && typeof input.path === "string") {
		const id = /^agent:\/\/([^/?#]+)$/.exec(input.path)?.[1];
		if (id && agents.list().some(a => a.id === id && a.kind === "sub" && a.status === "running"))
			return { action: { before: "orders" as Moment }, about: id };
	}
}
interface Loaded {
	session: string;
	actionRules?: string;
	receipt: string;
	destination: string;
	core: Selection;
	match?: Selection;
	live?: LiveRecall;
	engine: Description;
	writable: boolean;
}

export class MemoryRuntime {
	readonly chat = new OpenChat();
	#loaded?: Loaded;
	#generation = 0;
	#pending?: Promise<void>;
	#unverified = new Set<string>();
	/** The last name saved in this session, for its undo: the companion's change history does not list it. */
	#named?: { receipt?: string; from: string; to: string; undo(): Promise<void> };
	/** Counts Identity saves, so a load that read the store before one reads it again. */
	#identityWrites = 0;
	#tools?: (on: boolean) => Promise<void>;
	/** Acts stopped once to show their cards; the next call about the same thing goes through. */
	#stopped = new Set<string>();
	/** The companion's counted pages, sent back with the next message. */
	#counts?: string;
	/**
	 * The system prompt leaves "Who you are" to the memory block while the Essence tools are active, but one sent before
	 * Essence was turned on mid-chat still says it: then the block does not say it again.
	 */
	#promptSaysWho = false;
	/** The last message asked about: preparing the same turn again neither waits nor pays twice. */
	#picked?: { key: string; page: string | null | undefined };
	/** The last turn asked about whether to remember something: once answered, preparing it again neither waits nor pays twice. */
	#rememberAsked?: { key: string; wanted: Promise<boolean | undefined> };
	/** Whether the agent has essence_save, and the person's own setting that blocks it. */
	#save?: { active(): boolean; deniedBy(): string | undefined };
	#toldDenied = false;
	constructor(
		private profile: () => EssenceProfile,
		private client: EssenceClient,
		private owners: LearningOwners,
		private canShare = () => true,
		private agents: Pick<AgentRegistryApi, "list"> = AgentRegistry.global(),
		private pageModel: (ctx: ExtensionContext) => ExtensionContext["model"] = () => undefined,
		private settings: () => Settings | undefined = () => undefined,
	) {}
	store(bound: Bound, writable: boolean, expectedIdentity?: string) {
		return boundContent(this.profile(), bound, this.client, writable, expectedIdentity);
	}
	private bound(ctx: ExtensionContext) {
		if (
			!ctx.hasUI ||
			ctx.mode !== "tui" ||
			!ctx.sessionManager.getSessionFile() ||
			!learningSession(ctx.sessionManager.getHeader())
		)
			return;
		const profile = this.profile();
		let bound: Consent | undefined;
		try {
			bound = profile.read();
		} catch (error) {
			if (!(error instanceof EssenceError)) throw error;
			// The store is unreadable, but a binding still suppresses the Essence hook native replaced.
			const saved = profile.readForManagement();
			this.owners.activateEvents(
				["SessionStart"],
				saved && saved.mode !== "off" ? this.owners.auto(["SessionStart"]) : undefined,
			);
			return;
		}
		const on = bound && bound.mode !== "off" ? bound : undefined;
		this.owners.activateEvents(["SessionStart"], on ? this.owners.auto(["SessionStart"]) : undefined);
		return on && this.owners.native("SessionStart") ? on : undefined;
	}
	private reload(ctx: ExtensionContext, event: Exclude<LoadEvent, "input">, persist?: () => Promise<void>) {
		return this.transition(async generation => {
			if (persist) await persist();
			await this.load(ctx, event, generation);
		});
	}
	private transition(update: (generation: number) => Promise<void>) {
		const generation = ++this.#generation;
		this.#loaded = undefined;
		const previous = this.#pending;
		const result = withPrivateDialog(async () => {
			if (previous) await previous;
			await update(generation);
		});
		// A failed consent write is reported to its caller; it must not prevent the next chat.
		const settled = result
			.then(
				() => {},
				() => {},
			)
			.finally(() => {
				if (this.#pending === settled) this.#pending = undefined;
			});
		this.#pending = settled;
		return result.finally(() => settled);
	}
	private async load(ctx: ExtensionContext, event: Exclude<LoadEvent, "input">, generation: number) {
		try {
			if (generation !== this.#generation) return;
			const bound = this.bound(ctx);
			const target = bound && destination(ctx.model);
			setPrivateChatReference(
				ctx.sessionManager,
				target
					? {
							model: target.model,
							wireModel: target.wireModel,
							endpoint: target.endpoint,
							read: include => (generation === this.#generation ? this.projection(ctx, include) : undefined),
						}
					: undefined,
			);
			if (!bound || !target) return;
			const session = ctx.sessionManager.getSessionId();
			const engine = await this.client.describe();
			if (engine.capabilities.context !== 1) throw new Error("Context v1 is unavailable. Browsing is independent.");
			const inventory = await this.client.inspect(bound.path);
			if (!engine.storeFormats.read.includes(inventory.format)) throw new EssenceError("unsupported_format");
			const writes = this.#identityWrites;
			let core = await this.core(bound, engine, event);
			// An Identity saved while this load read the store goes in the next request (#249).
			if (writes !== this.#identityWrites) core = await this.core(bound, engine, event);
			if (generation === this.#generation && session === ctx.sessionManager.getSessionId()) {
				const writable =
					bound.mode === "fresh" &&
					inventory.kind === "native" &&
					inventory.writable &&
					!inventory.migrationRequired &&
					engine.storeFormats.write.includes(inventory.format);
				this.#loaded = {
					session,
					receipt: receipt(bound)!,
					destination: target.key,
					core,
					engine,
					writable,
					actionRules: bound.context?.landscape,
				};
				await this.#tools?.(true);
				// Only the portrait's Identity goes to chat; the model reads the rest with essence_read (#249).
				const omitted = [...core.omitted].filter(id => id !== "portrait" || !core.documents.has("portrait"));
				if (omitted.length)
					ctx.ui.notify(`Essence: ${omitted.join(", ")} not included in full. Open /essence context.`, "info");
			}
		} catch (e) {
			ctx.ui.notify(`Essence context: ${display(e instanceof Error ? e.message : "unavailable")}`, "warning");
		}
	}
	/** The portrait's Identity, the action-rules landscape and, when the companion has them, the newest sketches and the landscape list. */
	private core(bound: Bound, engine: Description, event: Exclude<LoadEvent, "input">) {
		const list = engine.capabilities.landscapeList === 1 ? listBudget : 0;
		return this.store(bound, false).select(
			event,
			coreBudget + list,
			bound.context?.landscape,
			undefined,
			engine.capabilities.recentSketches === 1 ? sketchBudget : 0,
			engine.capabilities.cards === 1,
			list,
		);
	}
	/** Open an edit against this binding and portrait revision, refreshing chat memory only after a save. */
	async identityEdit(bound: Bound) {
		const edit = await this.store(bound, true, storeIdentity(bound.path)).identityEdit();
		return {
			body: edit.body,
			save: async (text: string) => {
				await edit.save(text);
				// The text is saved by now: when the refresh fails, the next message loads memory again.
				await this.identitySaved(bound).catch(() => {
					this.#loaded = undefined;
				});
			},
		};
	}
	private async identitySaved(bound: Bound) {
		const writes = ++this.#identityWrites;
		const state = this.#loaded;
		if (!state || state.receipt !== receipt(bound)) return;
		const core = await this.core(bound, state.engine, "switch");
		if (this.#loaded === state && writes === this.#identityWrites) state.core = core;
	}
	private async nameEdit(bound: Bound) {
		const store = this.store(bound, true, storeIdentity(bound.path));
		if (!nameLine.test((await store.identityEdit()).body))
			throw new Error(
				"This Identity has no name line, so nothing was saved. The user can add one as its first line in /essence → Edit Identity: **The user's name:** not known yet",
			);
		return {
			save: async (to: string) => {
				const transaction = await store.setName(to);
				// The name may have changed while the user was asked, so the companion says what undo restores.
				const restored = await store.undoRestores(transaction).catch(() => "");
				const from = nameLine.exec(restored)?.[1];
				this.#named =
					from === undefined
						? undefined
						: { receipt: receipt(bound), from, to, undo: () => store.undo(transaction) };
				await this.identitySaved(bound);
			},
		};
	}
	/** The name change of this session that `/essence` can undo in this store. */
	nameChange(bound: Bound) {
		const named = this.#named;
		if (!named || named.receipt !== receipt(bound)) return;
		return {
			from: display(named.from),
			to: display(named.to),
			undo: async () => {
				await named.undo();
				this.#named = undefined;
				await this.identitySaved(bound);
			},
		};
	}
	register(pi: ExtensionAPI) {
		const [read, search, note, save, name] = essenceTools(ctx => this.access(ctx));
		pi.registerTool(read);
		pi.registerTool(search);
		pi.registerTool(note);
		pi.registerTool(save);
		pi.registerTool(name);
		const all = [read.name, search.name, note.name, save.name, name.name];
		this.#save = {
			active: () => pi.getActiveTools().includes(save.name),
			deniedBy: () => {
				const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings: this.settings() });
				const { policy, policyKey } = resolveApproval(save, {}, approvalMode, userPolicies);
				return policy === "deny" ? policyKey : undefined;
			},
		};
		// The tools exist only while memory is attached, so a chat without Essence never sees them.
		// Search needs a companion with localSearch v1 (Essence 3.10.0), and the name one with userName v1.
		const needs: Record<string, string> = { [search.name]: "localSearch", [name.name]: "userName" };
		this.#tools = async on => {
			const names = on
				? all.filter(tool => !needs[tool] || this.#loaded?.engine.capabilities[needs[tool]] === 1)
				: all;
			const active = pi.getActiveTools();
			if (on && !names.every(name => active.includes(name)))
				await pi.setActiveTools([...new Set([...active, ...names])]);
			else if (!on && names.some(name => active.includes(name)))
				await pi.setActiveTools(active.filter(name => !names.includes(name)));
		};
		pi.on("session_start", (_, ctx) =>
			this.reload(ctx, ctx.sessionManager.getBranch().some(e => e.type === "message") ? "resume" : "start"),
		);
		pi.on("session_switch", (_, ctx) => this.reload(ctx, "switch"));
		pi.on("session_compact", (_, ctx) => this.reload(ctx, "compact"));
		pi.on("session_shutdown", (_, ctx) => {
			this.#generation++;
			this.#loaded = undefined;
			setPrivateChatReference(ctx.sessionManager, undefined);
		});
		pi.on("tool_call", async (event, ctx) => {
			if (ctx.agent.kind !== "main" || shouldHidePrivateTurnHistory(ctx.sessionManager)) return;
			try {
				const cards = await this.cardsBefore(event, ctx);
				if (cards === false) return; // The retry promised by an explicit Before card.
				if (cards) return { block: true, reason: prompt.render(notes, { before: cards }).trim() };
				if (await this.recall(event, ctx))
					return {
						block: true,
						reason:
							"Stopped before this action. Check the recalled procedure in your private memory, then retry.",
					};
			} catch (e) {
				ctx.ui.notify(`Essence cards: ${display(e instanceof Error ? e.message : "unavailable")}`, "warning");
			}
		});
		pi.on("tool_result", async (event, ctx) => {
			await this.recall(event, ctx);
		});
		pi.on("before_agent_start", (event, ctx) =>
			withPrivateDialog(async () => {
				const message = await this.prepare(event, ctx);
				const on = this.attached(ctx);
				await this.#tools?.(on);
				if (!on) return;
				this.#promptSaysWho = event.systemPrompt.some(block => block.includes(whoYouAre.trim()));
				return {
					systemPrompt: [...event.systemPrompt, essenceInstructions],
					...(message && { message: { ...message, display: false, attribution: "agent" } }),
				};
			}),
		);
	}
	/** The cards with a `Before:` line for the act this call starts, the first time it is called. */
	private async cardsBefore(event: ToolCallEvent, ctx: ExtensionContext) {
		const act = moment(event, this.agents);
		const a = act && this.access(ctx);
		if (!a || a.engine.capabilities.cards !== 1) return;
		const key = `${event.toolName}\n${act.about}`;
		if (this.#stopped.delete(key)) return false;
		const cards = await a.store.before(act.action);
		if (!cards.length) return;
		this.#stopped.add(key);
		return cards.join("\n\n");
	}
	/** Rank against this private turn only. Never pass a tool observation to the page picker or Learning. */
	private async recall(event: ToolCallEvent | ToolResultEvent, ctx: ExtensionContext) {
		try {
			const state = this.#loaded;
			const turn = privateTurnId(ctx.sessionManager);
			if (
				!turn ||
				state?.engine.capabilities.cards !== 1 ||
				ctx.agent.kind !== "main" ||
				shouldHidePrivateTurnHistory(ctx.sessionManager)
			)
				return;
			const cue = this.canShare() && recallCue(event, masker(ctx));
			if (!cue) return;
			const access = this.access(ctx);
			if (!access) return;
			if (state.live?.turn !== turn) state.live = new LiveRecall(turn);
			const live = state.live;
			const current = () =>
				this.#loaded === state &&
				state.live === live &&
				privateTurnId(ctx.sessionManager) === turn &&
				!shouldHidePrivateTurnHistory(ctx.sessionManager) &&
				this.attached(ctx);
			const added = await live.match(
				cue,
				access.store,
				pickBudget,
				current,
				(id, text) =>
					!!(state.core.documents.get(id)?.includes(text) || state.match?.documents.get(id)?.includes(text)),
			);
			return added && current();
		} catch {
			// Optional recall fails open; diagnostics must not contain private tool or companion data.
			return false;
		}
	}
	private async prepare(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
		while (this.#pending) await this.#pending;
		const bound = this.bound(ctx);
		if (!bound) return;
		const target = destination(ctx.model);
		if (!target) {
			// Never leave the previous model's reference armed for a destination we cannot verify.
			this.#loaded = undefined;
			setPrivateChatReference(ctx.sessionManager, undefined);
			const name = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
			if (name && !this.#unverified.has(name)) {
				this.#unverified.add(name);
				ctx.ui.notify(
					`Essence memory is not sent to ${display(name)}: Trailcam cannot verify where its requests go.`,
					"info",
				);
			}
			return;
		}
		if (
			!this.#loaded ||
			this.#loaded.receipt !== receipt(bound) ||
			this.#loaded.session !== ctx.sessionManager.getSessionId() ||
			this.#loaded.destination !== target.key
		) {
			await this.reload(ctx, "switch");
		}
		const state = this.#loaded;
		if (!state) return;
		state.match = undefined;
		state.live = undefined;
		if (event.reason !== "prompt" || !event.prompt.trim()) return;
		if (state.receipt !== receipt(bound) || state.session !== ctx.sessionManager.getSessionId()) return;
		const store = this.store(bound, false);
		const cards = state.engine.capabilities.cards === 1;
		const match = async () => {
			try {
				// Four bytes per scalar in UTF-8; bound the copy even for a very long pasted prompt.
				const query = event.prompt.slice(0, 16_000).toWellFormed();
				const core = [...state.core.documents.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
				const room = cards ? pickBudget : Math.min(matchBudget, budget - headerBudget - core);
				state.match =
					cards && state.engine.capabilities.landscapeShortlist === 1
						? await this.pick(ctx, store, room, query, event.prompt)
						: await store.select("input", room, undefined, query, 0, cards);
			} catch (e) {
				ctx.ui.notify(`Essence matches: ${display(e instanceof Error ? e.message : "unavailable")}`, "warning");
			}
		};
		const [, reread, remember] = await Promise.all([
			match(),
			// An Essence without cards sends only the start of each match, so the agent is told to read them.
			!cards && state.engine.capabilities.browse === 1 ? this.landscapeRereads(store, event.prompt, ctx) : undefined,
			this.remember(event.typed ?? [], ctx, state),
		]);
		if (this.#loaded !== state || !(reread || remember)) return;
		return {
			customType: reread ? rereadType : rememberType,
			content: [reread, remember].filter(Boolean).join("\n\n"),
		};
	}
	/** The note for a turn in which the person typed that they want something remembered. */
	private async remember(typed: readonly string[], ctx: ExtensionContext, state: Loaded) {
		const texts = typed.filter(text => !text.startsWith("/") && rememberWord.test(text));
		if (
			!texts.length ||
			!state.writable ||
			state.engine.capabilities.proposal !== 1 ||
			!this.#save?.active() ||
			ctx.agent.kind !== "main" ||
			!this.canShare() ||
			shouldHidePrivateTurnHistory(ctx.sessionManager)
		)
			return;
		const denied = this.#save.deniedBy();
		if (denied) {
			if (!this.#toldDenied)
				ctx.ui.notify(`Essence cannot save: your setting tools.approval.${denied} is deny.`, "info");
			this.#toldDenied = true;
			return;
		}
		const branch = ctx.sessionManager.getBranch();
		const last = branch.findLast(entry => entry.type === "message")?.id;
		const key = JSON.stringify([state.session, last, texts]);
		let asked = this.#rememberAsked;
		if (asked?.key !== key) {
			const answers = Promise.all(
				texts.map(text => wantsRemembered(ctx, this.settings(), text, branch, masker(ctx))),
			);
			// A yes decides; otherwise one missing answer leaves the turn unanswered.
			asked = {
				key,
				wanted: answers.then(all => all.includes(true) || (all.includes(undefined) ? undefined : false)),
			};
			this.#rememberAsked = asked;
		}
		const wanted = await asked.wanted;
		if (wanted === undefined && this.#rememberAsked === asked) this.#rememberAsked = undefined;
		if (wanted) return prompt.render(notes, { remember: true }).trim();
	}
	/** The landscape and cards for a message: the companion ranks, then a small model may choose from its shortlist. */
	private async pick(
		ctx: ExtensionContext,
		store: Content,
		room: number,
		query: string,
		message: string,
	): Promise<Selection> {
		const deadline = AbortSignal.timeout(pickLimitMs);
		const mask = masker(ctx);
		const branch = ctx.sessionManager.getBranch();
		const conversation = recentTurns(branch, mask);
		const ranked = await store.select("input", room, undefined, query, 0, true, 0, {
			shortlist: true,
			conversation,
			...(this.#counts && { counts: this.#counts }),
		});
		this.#counts = ranked.counts ?? this.#counts;
		// Only while memory may be shared.
		const model =
			ranked.shortlist.length && this.canShare() && !collabGuestConnected(ctx.sessionManager)
				? this.pageModel(ctx)
				: undefined;
		if (!model) return ranked;
		const pages = ranked.shortlist.map(({ id, about }) => ({ id, about: mask(about) }));
		const last = branch.findLast(entry => entry.type === "message")?.id;
		const key = JSON.stringify([ctx.sessionManager.getSessionId(), last, message]);
		try {
			if (this.#picked?.key !== key) {
				this.#picked = { key, page: undefined };
				const page = await untilAborted(deadline, () =>
					choosePage(ctx, model, pages, mask(message), conversation, deadline),
				);
				if (this.#picked.key === key) this.#picked.page = page;
			}
			const { page } = this.#picked;
			if (page === undefined || (page && ranked.documents.has(page))) return ranked;
			if (page)
				return await untilAborted(deadline, () =>
					store.select("input", room, undefined, query, 0, true, 0, { landscape: page }),
				);
			for (const id of ranked.documents.keys()) {
				if (kindOf(id) !== "landscape") continue;
				ranked.documents.delete(id);
				ranked.omitted.delete(id);
			}
		} catch (e) {
			logger.debug("Essence page choice failed; using the ranking", { error: String(e) });
		}
		return ranked;
	}
	private async landscapeRereads(store: Content, query: string, ctx: ExtensionContext) {
		// Use delivered notices and recorded tool calls, not preparations that may be retried.
		const seen = new Set<string>();
		const reminded = new Set<string>();
		const read = new Set<string>();
		const lines: string[] = [];
		let replied = false;
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "compaction") break;
			if (entry.type === "message") {
				const { message } = entry;
				if (message.role === "user") {
					replied = false;
					read.clear();
				} else if (message.role === "assistant") {
					replied ||= message.stopReason === "stop" || message.stopReason === "length";
					for (const part of message.content) {
						if (part.type === "toolCall" && part.name === "essence_read" && typeof part.arguments.id === "string")
							read.add(part.arguments.id);
					}
				}
				continue;
			}
			if (entry.type !== "custom_message" || entry.customType !== rereadType || typeof entry.content !== "string")
				continue;
			for (const match of entry.content.matchAll(
				/^\[Reread( missed)?: (landscape:[\w.-]+)\] (?:Read it in full before you reply\.|You were asked to read it in full and did not\.)/gm,
			)) {
				const id = match[2]!;
				if (match[1]) {
					reminded.add(id);
				} else {
					seen.add(id);
					if (replied && !read.has(id) && !reminded.has(id) && lines.length < landscapeRereadLimit) {
						lines.push(prompt.render(notes, { missed: id }).trim());
						reminded.add(id);
					}
				}
			}
		}
		try {
			let cursor: number | null = 0;
			while (cursor !== null && lines.length < landscapeRereadLimit) {
				const page = await store.list("landscape", cursor);
				for (const { id, triggers } of page.items) {
					if (
						seen.has(id) ||
						!triggers?.some(trigger => {
							const phrase = trigger.trim();
							if (!phrase) return false;
							const word = "[\\p{L}\\p{M}\\p{N}_]";
							return new RegExp(`(?<!${word})${RegExp.escape(phrase)}(?!${word})`, "iu").test(query);
						})
					)
						continue;
					seen.add(id);
					lines.push(prompt.render(notes, { landscape: id }).trim());
					if (lines.length === landscapeRereadLimit) break;
				}
				cursor = page.next;
			}
		} catch (e) {
			ctx.ui.notify(`Essence reread: ${display(e instanceof Error ? e.message : "unavailable")}`, "warning");
		}
		return lines.length ? lines.join("\n") : undefined;
	}
	/** Store access for the model's tools: only while memory is attached to a private turn (#111: no collab guest). */
	access(ctx: ExtensionContext): EssenceAccess | undefined {
		if (this.#pending || !this.attached(ctx) || !privateTurnId(ctx.sessionManager)) return;
		const state = this.#loaded!;
		const bound = this.bound(ctx)!;
		const model = ctx.model!;
		const store = this.store(bound, state.writable);
		const sessionId = ctx.sessionManager.getSessionId();
		return {
			store,
			engine: state.engine,
			writable: state.writable,
			automatic: bound.mode === "fresh" && !!bound.learning && bound.learning.policy === "automatic",
			profileId: this.profile().name,
			sessionId,
			actionRules: state.actionRules,
			model: { provider: model.provider, id: model.id },
			nameEdit: () => this.nameEdit(bound),
			scrapbookNote: text => {
				// First, so that no other chat sorts the note while this one is open.
				this.chat.hold(this.profile(), sessionId, true);
				return store.addScrapbookNote(sessionId, text);
			},
		};
	}
	/** True when memory is attached to the current model's requests; tools and instructions follow the same gate. */
	attached(ctx: ExtensionContext): boolean {
		if (!this.canShare()) return false;
		const state = this.#loaded;
		const bound = this.bound(ctx);
		return (
			!!state &&
			state.session === ctx.sessionManager.getSessionId() &&
			state.receipt === receipt(bound) &&
			state.destination === destination(ctx.model)?.key
		);
	}
	private projection(ctx: ExtensionContext, include?: IncludePrivateSource): string | undefined {
		if (this.#pending || !this.attached(ctx)) return;
		const state = this.#loaded!;
		const owner = include && privateTurnId(ctx.sessionManager) && !collabRoomOpen(ctx.sessionManager);
		const includePage = (id: string, text: string, partial: boolean, reason: string, markFull: boolean) => {
			if (!include) return true;
			const source = essenceSource(id, "Automatic", partial);
			const rules = id.replace(/^cards:/, "landscape:") === state.actionRules;
			if (rules) {
				source.closable = false;
				source.group = "Fixed";
				source.form = "protected";
				source.label = "Configured action rules";
			} else if (markFull && source.closable && !partial) source.form = "full";
			const portion =
				owner && source.closable ? inspectablePortion(id, text, state.actionRules, masker(ctx)) : undefined;
			return include(
				{ ...source, bytes: Buffer.byteLength(text), reason: rules ? "Configured action rules" : reason },
				portion && { ...portion, frame: `[${id}]\n${text}` },
			);
		};
		// Ephemeral, user-level text: not a transcript entry. What the agent may do with its Identity stands here, next
		// to the Identity itself.
		let content = "Essence memory (your own notes):";
		const empty = emptyIdentity(state.core);
		if (state.writable)
			content += `\n${prompt.render(identityInstructions, { empty, userName: state.engine.capabilities.userName === 1 }).trim()}`;
		if (empty && !this.#promptSaysWho) content += `\n\n# Who you are\n${whoYouAre.trim()}`;
		let bytes = Buffer.byteLength(content);
		const cards = state.engine.capabilities.cards === 1;
		const limit = (cards ? headerBudget + coreBudget + pickBudget : budget) + Buffer.byteLength(state.core.list);
		if (
			state.core.list &&
			(!include ||
				include({
					...essenceSource("index", "Automatic"),
					bytes: Buffer.byteLength(state.core.list.trimEnd()),
					reason: "Landscape index",
				}))
		) {
			content += `\n\n${state.core.list.trimEnd()}`;
			bytes = Buffer.byteLength(content);
		}
		for (const selection of [state.core, state.match]) {
			if (!selection) continue;
			for (const [id, text] of selection.documents) {
				const matched = selection === state.match;
				const rest = cards && matched && selection.omitted.has(id);
				// The action rules are above already; a page cut there is worth repeating only when it is whole here.
				if (matched && state.core.documents.has(id) && !(cards && !rest && state.core.omitted.has(id))) continue;
				const heading = id === "portrait" && !empty && !this.#promptSaysWho ? "# Who you are\n" : "";
				const block = `\n\n${heading}[${id}]\n${text}${rest ? `\n${prompt.render(notes, { rest: id }).trim()}` : ""}`;
				const blockBytes = Buffer.byteLength(block);
				if (bytes + blockBytes > limit) {
					selection.omitted.add(id);
					continue;
				}
				const partial = selection.omitted.has(id) || id.startsWith("month:");
				const reason =
					id === "portrait"
						? "Identity section"
						: matched
							? "Prompt match"
							: id.startsWith("month:")
								? "Recent sketches"
								: "Configured action rules";
				if (!includePage(id, text, partial, reason, true)) continue;
				content += block;
				bytes += blockBytes;
			}
			// Core has first claim; live procedures must fit before the original prompt's matches.
			const live = state.live;
			if (
				selection === state.core &&
				live &&
				live.turn === privateTurnId(ctx.sessionManager) &&
				!shouldHidePrivateTurnHistory(ctx.sessionManager)
			) {
				const blocks = live.project((id, partial, excerpt) =>
					includePage(id, excerpt, partial, "Matched during tool use", false),
				);
				content += blocks;
				bytes += Buffer.byteLength(blocks);
			}
		}
		return content;
	}
	options(engine: Description) {
		return Object.values(menuNames).filter(
			name => name !== menuNames.search || engine.capabilities.localSearch === 1,
		);
	}
	async menu(
		action: string,
		ctx: ExtensionContext,
		bound: Bound,
		engine: Description,
		writable: boolean,
		browser?: { signal: AbortSignal; active(): boolean },
	) {
		const cmd = (Object.keys(menuNames) as MemoryCommand[]).find(k => menuNames[k] === action || k === action);
		if (!cmd) return false;
		const store = this.store(bound, writable);
		if (cmd === "search") {
			if (engine.capabilities.localSearch !== 1)
				throw new Error("Searching memory requires a companion with localSearch v1 (Essence 3.10.0 or later).");
			await searchMemory(ctx.ui, store, engine.capabilities.sectionRead === 1, writable);
			return true;
		}
		if (cmd !== "context") {
			if (engine.capabilities.browse !== 1) throw new Error("Browsing requires companion browse v1.");
			const append = writable && engine.capabilities.sketch === 1;
			if (cmd === "sketch" && !append)
				ctx.ui.notify(
					writable ? "Append unavailable: companion lacks sketch v1." : "Read-only sketchbook.",
					"info",
				);
			let edits: PageEditor | undefined;
			if (cmd === "browse" && writable && engine.capabilities.humanEdit === 1 && browser) {
				const active = () => !browser.signal.aborted && browser.active();
				if (active())
					edits = new PageEditor(
						boundContent(this.profile(), bound, this.client, true, storeIdentity(bound.path), active),
						browser.signal,
						active,
					);
			}
			await browse(ctx.ui, store, writable, cmd === "sketch", append, engine.capabilities.stories === 1, edits);
			return true;
		}
		// A load in flight (a resume, a model switch) decides what is loaded.
		while (this.#pending) await this.#pending;
		const state = this.#loaded?.receipt === receipt(bound) ? this.#loaded : undefined;
		const omitted = [...new Set([...(state?.core.omitted ?? []), ...(state?.match?.omitted ?? [])])];
		const target = destination(ctx.model);
		const landscape = bound.context?.landscape;
		const selected = await ctx.ui.select(
			[
				"Essence • Chat context",
				target
					? `Sent to: ${display(target.model)} (request model ${display(target.wireModel)}), the model you chat with`
					: `Sent to: nobody. ${ctx.model ? `${display(`${ctx.model.provider}/${ctx.model.id}`)} has no verifiable destination.` : "No chat model is selected."}`,
				`Action rules: ${landscape ?? "none"}`,
				`Session context owner: ${this.owners.status("SessionStart")}`,
				`Loaded: ${state ? [...new Set([...state.core.documents.keys(), ...(state.match?.documents.keys() ?? [])])].join(", ") || "none" : "none"}`,
				`Omitted or partial: ${omitted.join(", ") || "none"}. Other documents stay local unless matched.`,
				"To stop sharing memory, turn Essence off in /essence.",
			].join("\n"),
			[
				...omitted.map(id => `Open ${id}`),
				...(engine.capabilities.browse === 1 ? ["Choose action rules"] : []),
				...(landscape ? ["Clear action rules"] : []),
				"Back",
			],
		);
		if (selected?.startsWith("Open ") && omitted.includes(selected.slice(5))) {
			if (engine.capabilities.browse !== 1) throw new Error("Opening a document requires browse v1.");
			await openDocument(ctx.ui, store, selected.slice(5), writable);
		} else if (selected === "Choose action rules" || selected === "Clear action rules") {
			const next = selected === "Choose action rules" ? await pickDocument(ctx.ui, store, "landscape") : undefined;
			if (selected === "Choose action rules" && !next) return true;
			await this.reload(ctx, "switch", () =>
				this.profile().save(bound, { ...bound, context: next ? { landscape: next } : {} }),
			);
		}
		return true;
	}
}
