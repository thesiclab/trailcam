import { withPrivateDialog } from "../../modes/controllers/private-dialog";
import { collabRoomOpen } from "../../session/collab-private-turn";
import { isFreshWorkspaceMember } from "../../modes/interactive/workspace-screen";
import * as fs from "node:fs";
import * as path from "node:path";
import * as logger from "@thesiclab/trailcam-utils/logger";
import * as prompt from "@thesiclab/trailcam-utils/prompt";
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { findScopedSettings } from "../../config/settings";
import type { ExtensionContext, ExtensionFactory, ExtensionUIContext } from "../../extensibility/extensions/types";
import { launchHome } from "../trust-store";
import { type Description, EssenceClient, EssenceError, type Inventory } from "./client";
import { LearningRuntime } from "./learning";
import { MemoryRuntime } from "./memory";
import { LearningOwners } from "./learning-owners";
import { type CheckSettings, checkStatus, NativeChecks, onNewCheckInput } from "./checks";
import { recoverOwnedChange, reviewChanges } from "./review";
import { learningSession } from "./learning-journal";
import { type Consent, EssenceProfile, storeIdentity } from "./consent";
import { editIdentity, identityInterview } from "./interview";
import { EssenceBuiltins } from "./builtins";
import { verifiedAddress } from "../small-model";
import { choosePageModel, pageModel } from "./page-picker";
import { cfgEssencePageModel } from "./settings";
import { createPrivateStore, interruptedPublish } from "./starter";
import notes from "./session-notes.md" with { type: "text" };

type SetupUI = Pick<ExtensionUIContext, "select" | "input" | "confirm">;

/** Keep live getters and handler signals; never mirror profile consent or store contents to guests. */
function hostEssenceContext(ctx: ExtensionContext): ExtensionContext {
	const ui = ctx.ui;
	const dialogs = {
		select: (title, choices, opts) => ui.select(title, choices, { ...opts, hostOnly: true }),
		confirm: (title, message, opts) => ui.confirm(title, message, { ...opts, hostOnly: true }),
		input: (title, placeholder, opts) => ui.input(title, placeholder, { ...opts, hostOnly: true }),
		editor: (title, text, opts, editor) => ui.editor(title, text, { ...opts, hostOnly: true }, editor),
	} satisfies Pick<ExtensionUIContext, "select" | "confirm" | "input" | "editor">;
	return Object.create(ctx, {
		ui: { value: Object.setPrototypeOf(dialogs, ui) },
	});
}
const fresh = "Start fresh";
const existing = "Use an existing store";
const off = "Off";
const cancel = "Cancel";
const turnOn = "Turn Essence on";
const turnOff = "Turn Essence off";
const undoMigration = "Undo migration";
const gotIt = "Got it";
const interview = "Identity interview: who your agent should be";
const editIdentityMenu = "Edit Identity: change the text yourself";
const pageModelMenu = "Page model: which model picks the memory page";
export const learningOffText = "Learning is off; /essence → Learning → Enable learning turns it on.";
const noticeFile = (profile: EssenceProfile) => path.join(path.dirname(profile.file), "essence-notice");
function noticeAcknowledged(profile: EssenceProfile) {
	// An earlier version recorded its acknowledgement alongside the interview reminder state.
	return (
		fs.existsSync(noticeFile(profile)) ||
		fs.existsSync(path.join(path.dirname(profile.file), "essence-interview.json"))
	);
}
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "?");
function details(profile: EssenceProfile, store: string, scope: string, chat: string, learning?: string) {
	return [
		`Profile: ${clean(profile.name)} · Scope: ${scope}`,
		`Store: ${clean(store)}`,
		"Stored locally: portrait, landscapes and monthly sketches.",
		`Chat: ${clean(chat)}. Chat memory is sent only when Trailcam can verify that model's destination.`,
		learning ?? "Learning: off. Synthesis provider/model: none.",
	];
}
/** The one notice a person always gets: Essence is on, what it is, and where to turn it off. */
export function essenceOnNotice(learning: boolean) {
	return [
		"Essence is on.",
		"Essence keeps a portrait, landscapes and a sketchbook on this computer. Trailcam shares selected memory with your chat model when it can verify the destination.",
		learning
			? "Learning can send parts of your chats and memory to the synthesis model shown in /essence → Learning. It defaults to a supported chat model."
			: "Learning is off. On first setup it starts automatically only with a chat model that supports synthesis. You can choose another synthesis model in /essence → Learning.",
		"Use /essence to change what is shared or turn Essence off. Your files are kept.",
	].join("\n");
}
function inventory(store: Inventory) {
	const d = store.documents;
	return `${store.kind}, format ${store.format}: ${d.portrait} portrait, ${d.landscapes} landscapes, ${d.months} monthly sketches.`;
}
function compatible(store: Inventory, engine: Description) {
	if (!engine.storeFormats.read.includes(store.format)) throw new EssenceError("unsupported_format");
}
const keepLearning = "Use it and keep learning";
const migrateAndLearn = "Migrate it and keep learning";
const readOnly = "Use it read-only";
/**
 * Returns the consent when it binds an existing store writable, so the caller turns learning and checks on.
 * A learning grant this profile already holds for the same scope moves to the new store.
 */
export async function chooseEssence(
	ui: SetupUI,
	client: EssenceClient,
	engine: Description,
	profile: EssenceProfile,
	previous: Consent | undefined,
	chat: string,
	checks?: CheckSettings,
): Promise<Consent | undefined> {
	const choice = await ui.select(
		[
			"Essence • Choose a store",
			...details(profile, profile.freshPath, "personal or work (choose next)", chat),
			"Off disconnects this profile without deleting files.",
		].join("\n"),
		[fresh, existing, off, cancel],
	);
	if (!choice || choice === cancel) return;
	if (choice === off) {
		await profile.save(previous, offConsent(previous, profile));
		return;
	}
	if (choice !== fresh && choice !== existing) return;
	const scope = await ui.select("Which scope is this binding for?", ["personal", "work", cancel]);
	if (scope !== "work" && scope !== "personal") return;
	if (choice === fresh) {
		if (!engine.storeFormats.write.includes(1)) throw new EssenceError("unsupported_format");
		if (
			!(await ui.confirm("Create a new profile store?", details(profile, profile.freshPath, scope, chat).join("\n")))
		)
			return;
		await profile.save(previous, { mode: "fresh", path: profile.freshPath, scope, learning: false }, async () => {
			if (fs.lstatSync(profile.freshPath, { throwIfNoEntry: false }))
				throw new Error("That store already exists. Choose Use an existing store; no files were replaced.");
			return createPrivateStore(client, profile.freshPath, scope);
		});
		return;
	}
	const selected = await ui.input("Absolute path of the existing Essence store (inspect only)");
	if (!selected) return;
	if (!path.isAbsolute(selected)) throw new Error("Enter an absolute store path.");
	const store = path.resolve(selected);
	const approvedIdentity = storeIdentity(store);
	const stop = new AbortController();
	const snapshot = await Promise.race([
		client.inspect(store, stop.signal),
		ui
			.select("Inspecting existing store (read-only)…", [cancel], {
				signal: stop.signal,
			})
			.then(() => undefined),
	]).finally(() => stop.abort());
	if (!snapshot) return;
	if (storeIdentity(store) !== approvedIdentity) throw new EssenceError("conflict");
	compatible(snapshot, engine);
	const sameStore = (current: Inventory) =>
		storeIdentity(store) === approvedIdentity &&
		current.kind === snapshot.kind &&
		current.format === snapshot.format &&
		current.writable === snapshot.writable &&
		current.migrationRequired === snapshot.migrationRequired &&
		current.documents.portrait === snapshot.documents.portrait &&
		current.documents.landscapes === snapshot.documents.landscapes &&
		current.documents.months === snapshot.documents.months;
	const writes = engine.storeFormats.write.includes(1);
	const learn =
		writes && snapshot.kind === "native" && snapshot.writable && !snapshot.migrationRequired
			? keepLearning
			: writes && snapshot.kind === "legacy" && snapshot.migrationRequired
				? migrateAndLearn
				: undefined;
	const lines = [...details(profile, store, scope, chat), inventory(snapshot)];
	let how: string | undefined;
	if (learn) {
		how = await ui.select(
			[
				"Essence • Use this existing store",
				...lines,
				learn === migrateAndLearn
					? "Migrating only adds a .essence-store.json marker, changes no document, and can be undone (/essence → Undo migration)."
					: "No migration is needed.",
				"Other programs that write this folder (your own scripts) can make a learning run stop with a conflict; it retries on the next range.",
			].join("\n"),
			[learn, readOnly, cancel],
		);
		if (how !== learn && how !== readOnly) return;
	} else if (
		!(await ui.confirm(
			"Use this existing store read-only?",
			[
				...lines,
				snapshot.migrationRequired
					? "Migration would be needed to write. No migration will run."
					: "No migration is needed.",
				"Shared contents: other profiles or programs can change these files. Bind read-only?",
			].join("\n"),
		))
	)
		return;
	if (how === keepLearning || how === migrateAndLearn) {
		let migrationId: string | undefined;
		const held =
			previous?.mode === "fresh" && previous.learning && previous.learning.route && previous.learning.scope === scope
				? previous.learning
				: undefined;
		const grant = !held
			? false
			: held.storeId === approvedIdentity
				? held
				: { ...held, revision: crypto.randomUUID(), storeId: approvedIdentity };
		// Built after prepare: a migration's id comes from the companion.
		const bound = (): Consent => ({
			mode: "fresh",
			path: store,
			scope,
			learning: grant,
			...(checks && { checks }),
			...(migrationId && { migrationId }),
		});
		await profile.save(
			previous,
			bound,
			async () => {
				const current = await client.inspect(store);
				compatible(current, engine);
				if (!sameStore(current)) throw new EssenceError("conflict");
				if (how === migrateAndLearn) migrationId = (await client.migrate(store)).migrationId;
			},
			approvedIdentity,
		);
		return bound();
	}
	await profile.save(
		previous,
		{ mode: "read-only", path: store, scope, learning: false },
		async () => {
			const current = await client.inspect(store);
			compatible(current, engine);
			if (!sameStore(current)) throw new EssenceError("conflict");
		},
		approvedIdentity,
	);
}
/** After a keep-learning bind: a carried grant stays; otherwise the Enable learning flow asks. Canceling says so. */
export async function learnAfterBind(
	ctx: ExtensionContext,
	bound: Consent,
	engine: Description,
	learning: LearningRuntime,
): Promise<Consent> {
	if (bound.mode === "fresh" && bound.learning) return bound;
	const next = await learning.enable(ctx, bound, engine);
	if (!next) ctx.ui.notify(learningOffText, "info");
	return next ?? bound;
}
/** Off keeps a writable existing store (scope and migration too), so turning Essence on binds it again. */
function offConsent(saved: Consent | undefined, profile: EssenceProfile): Consent {
	if (saved?.mode === "fresh" && saved.path !== profile.freshPath)
		return {
			mode: "off",
			last: { path: saved.path, scope: saved.scope, ...(saved.migrationId && { migrationId: saved.migrationId }) },
		};
	return saved?.mode === "off" ? saved : { mode: "off" };
}

export function nativeEssenceExtension(
	cwd: string,
	interactive: boolean,
	persistent: boolean,
	client = new EssenceClient(),
	owners = new LearningOwners(),
	home = launchHome,
	now: () => number = Date.now,
): ExtensionFactory {
	return pi => {
		// Replacing a slot reuses consent. It isn't first-time setup or a request to change models.
		let replacement = isFreshWorkspaceMember();
		let runtime: LearningRuntime | undefined;
		let checks: NativeChecks | undefined;
		let lifecycle = 0;
		let browserLife = new AbortController();
		let shuttingDown = false;
		let noticeOpen: number | undefined;
		const memory = new MemoryRuntime(
			() => new EssenceProfile(home, getActiveProfile(), cwd),
			client,
			owners,
			() => noticeOpen !== lifecycle && !shuttingDown,
			undefined,
			ctx => pageModel(ctx, settings()),
			() => settings(),
		);
		// Essence turns itself on with the first chat model; startup without one waits for the first prompt.
		let awaitingModel = false;
		// The explicit selection; an automatic fallback before the next typed message is not a learning choice.
		let switched: string | undefined;
		/** The chat model of the last typed message, else of the session's start. */
		let chatted: string | undefined;
		let pageModelAsked = false;
		let typed = false;
		const chatName = (ctx: ExtensionContext) => ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
		// Registered before memory so the first prompt after /login already carries the new memory.
		pi.on("before_agent_start", async (event, ctx) => {
			// A startup check still running decides whether this prompt is the first with a model.
			if (dialog) await dialog;
			const attended = typed && event.reason === "prompt" && ctx.agent.kind === "main";
			const ask =
				attended && (!replacement || chatted !== undefined) && chatted !== chatName(ctx) ? switched : undefined;
			if (attended) {
				switched = undefined;
				chatted = chatName(ctx);
			}
			if (awaitingModel && ctx.model) return open(ctx, true);
			if (ask) return enqueue(() => modelSwitched(ctx, ask));
		});
		pi.on("model_selected", (_event, ctx) => {
			switched = chatName(ctx);
		});
		const settings = () => findScopedSettings() ?? pi.pi.settings;
		const builtins = interactive && persistent ? new EssenceBuiltins(pi, settings, home, now) : undefined;
		pi.on("session_shutdown", async (_event, ctx) => {
			shuttingDown = true;
			lifecycle++;
			browserLife.abort();
			const stopped = checks?.shutdown();
			builtins?.reset();
			runtime?.capture(ctx, "SessionEnd");
			runtime?.stop(true);
			await stopped;
		});
		if (interactive && persistent) memory.register(pi);
		if (persistent) {
			// In every mode: another chat must not sort the scrapbook notes of a chat that is open.
			const hold = (_event: unknown, ctx: ExtensionContext) => {
				if (ctx.agent.kind !== "main" || !ctx.sessionManager.getSessionFile()) return;
				try {
					memory.chat.hold(new EssenceProfile(home, getActiveProfile(), cwd), ctx.sessionManager.getSessionId());
				} catch (error) {
					logger.warn("Essence could not mark this chat as open", { error: String(error) });
				}
			};
			pi.on("session_start", hold);
			pi.on("session_switch", hold);
			pi.on("session_branch", hold);
			pi.on("session_shutdown", () => memory.chat.release());
		}
		const checkSettings = (engine: Description) =>
			engine.capabilities.check === 1 ? { enabled: true, owners: owners.auto(["Stop"]) } : undefined;
		/** Learning and checks start the same way for every writable binding. */
		async function activate(
			ctx: ExtensionContext,
			bound: Consent,
			engine: Description,
			learning: LearningRuntime,
			rules: NativeChecks,
		) {
			const next = await learning.enableAutomatic(ctx, bound, engine);
			rules.activate(next, engine);
			await learning.start(ctx, next, engine);
			return next;
		}
		/**
		 * Bind this profile's private store with chat context, learning and checks on. A writable existing store
		 * that was bound before Essence was turned off is bound again instead.
		 */
		async function setUp(
			ctx: ExtensionContext,
			profile: EssenceProfile,
			previous: Consent | undefined,
			engine: Description,
			learning: LearningRuntime,
			rules: NativeChecks,
		) {
			if (!engine.storeFormats.write.includes(1)) throw new EssenceError("unsupported_format");
			const usable = (info: Inventory) =>
				info.kind === "native" &&
				info.writable &&
				!info.migrationRequired &&
				engine.storeFormats.write.includes(info.format);
			const saved = previous?.mode === "off" ? previous.last : undefined;
			// A last store that is gone or no longer writable leaves the profile's own store.
			let last: (NonNullable<typeof saved> & { identity: string }) | undefined;
			if (saved) {
				try {
					const identity = storeIdentity(saved.path);
					if (usable(await client.inspect(saved.path))) last = { ...saved, identity };
				} catch {
					// No usable store at the old path.
				}
			}
			const store = last?.path ?? profile.freshPath;
			const check = checkSettings(engine);
			const bound: Consent = {
				mode: "fresh",
				path: store,
				scope: last?.scope ?? "personal",
				learning: false,
				...(check && { checks: check }),
				...(last?.migrationId && { migrationId: last.migrationId }),
			};
			await profile.save(previous, bound, async () => {
				if (!last && !fs.lstatSync(store, { throwIfNoEntry: false }))
					return createPrivateStore(client, store, "personal");
				if (!last && interruptedPublish(store)) {
					throw new EssenceError("conflict", "A store appeared during setup. Use /essence to bind it explicitly.");
				}
				const identity = last?.identity ?? storeIdentity(store);
				// Turning Essence back on reuses a writable native store, never anything else.
				if (!usable(await client.inspect(store))) throw new EssenceError("conflict");
				return identity;
			});
			const next = await activate(ctx, bound, engine, learning, rules);
			const note = owners.replacedNote({
				...owners.auto(["SessionStart"]),
				...check?.owners,
				...(next.mode === "fresh" && next.learning ? next.learning.owners : {}),
			});
			if (note) ctx.ui.notify(note, "info");
			return next;
		}
		async function announce(ctx: ExtensionContext, profile: EssenceProfile, bound: Consent, activation: number) {
			if (noticeAcknowledged(profile)) return;
			// An immediate positional prompt can outlast its hook deadline while this modal waits.
			noticeOpen = activation;
			try {
				const choice = await ctx.ui.select(essenceOnNotice(bound.mode === "fresh" && !!bound.learning), [
					gotIt,
					turnOff,
				]);
				if (activation !== lifecycle || (choice !== gotIt && choice !== turnOff)) return;
				if (choice === turnOff) await turnEssenceOff(ctx, profile, bound);
				try {
					fs.writeFileSync(noticeFile(profile), "acknowledged\n", { flag: "wx", mode: 0o600 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			} finally {
				if (noticeOpen === activation) noticeOpen = undefined;
			}
		}
		/** Ask about the page model where the answer matters: Essence is on, can use one, and shares with this chat. */
		async function askPageModel(ctx: ExtensionContext, profile: EssenceProfile, engine: Description) {
			if (engine.capabilities.landscapeShortlist !== 1 || !verifiedAddress(ctx.model)) return;
			if ((profile.read()?.mode ?? "off") === "off") return;
			pageModelAsked = true;
			await choosePageModel(ctx, settings());
		}
		/** The first start: right after the notice, until it is answered once. */
		async function firstPageModel(
			ctx: ExtensionContext,
			profile: EssenceProfile,
			engine: Description,
			activation: number,
		) {
			if (activation !== lifecycle || pageModelAsked || !noticeAcknowledged(profile)) return;
			if (!cfgEssencePageModel.isConfigured(settings().grantAuthority())) await askPageModel(ctx, profile, engine);
		}
		const attends = (ctx: ExtensionContext) =>
			!shuttingDown && interactive && ctx.agent.kind === "main" && ctx.hasUI && ctx.mode === "tui";
		async function modelSwitched(ctx: ExtensionContext, selection: string) {
			if (!attends(ctx) || !persistent || !ctx.sessionManager.getSessionFile()) return;
			if (!learningSession(ctx.sessionManager.getHeader())) return;
			try {
				const profile = new EssenceProfile(home, getActiveProfile(), cwd);
				const saved = profile.read();
				if (!saved || saved.mode === "off") return;
				const activation = lifecycle;
				ctx = hostEssenceContext(ctx);
				const engine = await client.describe();
				await askPageModel(ctx, profile, engine);
				if (activation === lifecycle && selection === chatName(ctx))
					await runtime?.chooseOnSwitch(ctx, saved, engine);
			} catch (error) {
				ctx.ui.notify(`Essence: ${clean(error instanceof Error ? error.message : "Unavailable.")}`, "warning");
			}
		}
		async function turnEssenceOff(ctx: ExtensionContext, profile: EssenceProfile, saved: Consent) {
			await profile.save(saved, offConsent(saved, profile));
			runtime?.stop();
			checks?.activate();
			builtins?.reset();
			ctx.ui.notify("Essence is off. Your files are kept; /essence turns it back on.", "info");
		}
		async function run(ctx: ExtensionContext, startup: boolean, command: string) {
			if (!attends(ctx)) return;
			const activation = lifecycle;
			const session = ctx.sessionManager.getSessionId();
			ctx = hostEssenceContext(ctx);
			if (!persistent || !ctx.sessionManager.getSessionFile()) {
				if (!startup) ctx.ui.notify("Essence: no session persistence. No store is read or bound.", "info");
				return;
			}
			if (!learningSession(ctx.sessionManager.getHeader())) return;
			try {
				const profile = new EssenceProfile(home, getActiveProfile(), cwd);
				const saved = startup ? profile.read() : profile.readForManagement();
				if (startup && (saved?.mode === "off" || (replacement && !saved))) return;
				const learning = (runtime ??= new LearningRuntime(profile, client, owners, note =>
					pi.sendMessage(
						{ customType: "essence-ask", content: prompt.render(notes, note).trim(), display: false },
						{ deliverAs: "nextTurn" },
					),
				));
				const rules = (checks ??= new NativeChecks(profile, client, owners, settings()));
				const chat = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model selected";
				if (
					!startup &&
					saved?.mode === "off" &&
					(await ctx.ui.select(
						`Essence is off for ${clean(profile.name)}. Your files are kept; no provider receives Essence data.`,
						[turnOn, cancel],
					)) !== turnOn
				)
					return;
				let engine: Description;
				try {
					engine = await client.describe();
				} catch (e) {
					rules.activate();
					// No companion installed and nothing set up: Essence is simply not there.
					if (startup && !saved) return;
					if (startup || !saved || saved.mode === "off") throw e;
					const reason = clean(e instanceof Error ? e.message : "Engine unavailable.");
					if (
						await ctx.ui.confirm(
							`${turnOff}?`,
							[
								...details(profile, saved.path, saved.scope, chat),
								reason,
								"Turning Essence off removes only this profile’s binding; files are kept.",
							].join("\n"),
						)
					)
						await turnEssenceOff(ctx, profile, saved);
					return;
				}
				if (!saved || saved.mode === "off") {
					if (interruptedPublish(profile.freshPath) && !(saved?.mode === "off" && saved.last)) {
						if (!startup) await changeStore(ctx, profile, saved, chat, engine, learning, rules, activation);
						return;
					}
					if (!ctx.model) {
						if (startup) awaitingModel = true;
						else
							ctx.ui.notify(
								"Essence turns on with your first chat model. Choose one with /login or /model.",
								"info",
							);
						return;
					}
					awaitingModel = false;
					const bound = await setUp(ctx, profile, saved, engine, learning, rules);
					if (activation !== lifecycle) return;
					if (!saved) await announce(ctx, profile, bound, activation);
					await firstPageModel(ctx, profile, engine, activation);
					if (activation === lifecycle) {
						const current = profile.read();
						if (current?.mode === "fresh") await builtins?.start(ctx, profile, current);
					}
					return;
				}
				const bound = saved;
				let status: string = bound.mode;
				let readable = false,
					writable = false;
				let inspecting = false,
					recoveryConflict = false;
				const inspectBinding = async () => {
					if (JSON.stringify(profile.read()) !== JSON.stringify(bound)) throw new EssenceError("conflict");
					inspecting = true;
					const info = await client.inspect(bound.path);
					inspecting = false;
					compatible(info, engine);
					readable = true;
					writable =
						bound.mode === "fresh" &&
						info.kind === "native" &&
						info.writable &&
						!info.migrationRequired &&
						engine.storeFormats.write.includes(info.format);
					return info;
				};
				try {
					status += ` · ${inventory(await inspectBinding())}`;
				} catch (e) {
					if (startup) throw e;
					recoveryConflict = inspecting && e instanceof EssenceError && e.code === "conflict";
					status += ` (unavailable: ${clean(e instanceof Error ? e.message : "inspect failed")})`;
				}
				if (activation !== lifecycle) return;
				rules.activate(writable ? bound : undefined, engine);
				if (startup) {
					await learning.start(ctx, saved, engine);
					if (activation !== lifecycle) return;
					await builtins?.start(ctx, profile, bound);
					if (activation !== lifecycle || replacement) return;
					// A session that ended without an answer leaves the notice available on relaunch.
					if (writable) await announce(ctx, profile, bound, activation);
					await firstPageModel(ctx, profile, engine, activation);
					return;
				}
				const interviewable = writable && engine.capabilities.browse === 1;
				const named = writable ? memory.nameChange(bound) : undefined;
				const undoName = named && `Undo name change: ${named.to} back to ${named.from}`;
				const options = [
					...(writable ? ["Learning"] : []),
					...(interviewable ? [interview, editIdentityMenu] : []),
					...(undoName ? [undoName] : []),
					...(readable ? memory.options(engine) : []),
					...(readable && engine.capabilities.landscapeShortlist === 1 ? [pageModelMenu] : []),
					"Changes",
					"Checks",
					"Change store",
					...(bound.mode === "fresh" && bound.migrationId ? [undoMigration] : []),
					turnOff,
					cancel,
				];
				const action =
					command ||
					(await ctx.ui.select(
						[
							`Essence: on · ${status}`,
							...details(
								profile,
								bound.path,
								bound.scope,
								chat,
								bound.learning
									? `Learning: ${bound.learning.policy} · ${clean(bound.learning.provider)}/${clean(bound.learning.id)}`
									: undefined,
							),
							`Engine ${engine.packageVersion} · protocol 1.${engine.protocol.minor} · PreCompact: ${owners.status("PreCompact")} · SessionEnd: ${owners.status("SessionEnd")}`,
							checkStatus(bound),
						].join("\n"),
						options,
					));
				if (activation !== lifecycle) return;
				if (action === "Changes" || action === "Checks") {
					if (
						action === "Changes" &&
						recoveryConflict &&
						(await recoverOwnedChange(ctx.ui, profile, bound, client, engine, () => activation === lifecycle))
					) {
						await inspectBinding();
						if (activation !== lifecycle) return;
					}
					if (!readable || (bound.mode === "fresh" && !writable))
						return ctx.ui.notify(
							"Essence store is unavailable. Inspect the binding before continuing.",
							"warning",
						);
					if (action === "Checks") return await rules.menu(ctx.ui, bound, engine);
					return await reviewChanges(ctx.ui, profile, bound, client, engine, () => learning.retry(ctx, bound));
				}
				if (action === "Learning" && writable && bound.mode === "fresh") {
					await learning.menu(ctx, bound, engine);
					return;
				}
				if (action === interview || action === "interview" || action === editIdentityMenu) {
					if (!interviewable) throw new Error("This store cannot take an Identity. Use a writable store.");
					const edit = await memory.identityEdit(bound);
					const change = action === editIdentityMenu ? editIdentity : identityInterview;
					await change(ctx.ui, edit.body, async identity => {
						if (activation !== lifecycle)
							throw new Error("The session changed. Copy your text and open /essence again.");
						await edit.save(identity);
					});
					return;
				}
				if (named && action === undoName) {
					await named.undo();
					return ctx.ui.notify(`Undone. The name in your agent's Identity is ${named.from} again.`, "info");
				}
				if (action === pageModelMenu) return await choosePageModel(ctx, settings());
				if (
					action &&
					readable &&
					(await memory.menu(action, ctx, bound, engine, writable, {
						signal: browserLife.signal,
						active: () =>
							activation === lifecycle &&
							profile.name === (getActiveProfile() ?? "default") &&
							session === ctx.sessionManager.getSessionId() &&
							!collabRoomOpen(ctx.sessionManager),
					}))
				)
					return;
				if (command)
					throw new Error(
						readable
							? "Use /essence browse, search, sketch, context or interview."
							: "Reconnect a compatible store with /essence.",
					);
				if (action === turnOff) return await turnEssenceOff(ctx, profile, saved);
				if (action === undoMigration && bound.mode === "fresh" && bound.migrationId) {
					if (
						!(await ctx.ui.confirm(
							`${undoMigration}?`,
							[
								`Store: ${clean(bound.path)}`,
								"Essence turns off for this profile, then the .essence-store.json marker is removed. Documents are not changed.",
								"The companion refuses when documents changed since the migration; the store then stays migrated.",
							].join("\n"),
						))
					)
						return;
					await turnEssenceOff(ctx, profile, saved);
					try {
						await client.undoMigration(bound.path, bound.migrationId);
					} catch (error) {
						if (!(error instanceof EssenceError && error.code === "conflict")) throw error;
						return ctx.ui.notify(
							"Undo migration refused: the documents changed since the migration, so the store stays migrated. /essence turns Essence back on with this store.",
							"warning",
						);
					}
					await profile.save(profile.readForManagement(), { mode: "off" });
					ctx.ui.notify("Migration undone: the marker is removed and the store is as it was.", "info");
					return;
				}
				if (action === "Change store")
					await changeStore(ctx, profile, saved, chat, engine, learning, rules, activation);
			} catch (error) {
				ctx.ui.notify(`Essence: ${clean(error instanceof Error ? error.message : "Unavailable.")}`, "warning");
			}
		}
		async function changeStore(
			ctx: ExtensionContext,
			profile: EssenceProfile,
			saved: Consent | undefined,
			chat: string,
			engine: Description,
			learning: LearningRuntime,
			rules: NativeChecks,
			activation: number,
		) {
			const learnable = await chooseEssence(ctx.ui, client, engine, profile, saved, chat, checkSettings(engine));
			if (learnable && activation === lifecycle) {
				const next = await learnAfterBind(ctx, learnable, engine, learning);
				rules.activate(next, engine);
				await learning.start(ctx, next, engine);
			}
			const changed = profile.read();
			if (activation === lifecycle) rules.activate(changed, engine);
			if (activation === lifecycle) builtins?.bind(ctx, profile, changed);
			if (changed?.mode !== "fresh" || !changed.learning) learning.stop();
			if (changed && changed.mode !== "off" && JSON.stringify(changed) !== JSON.stringify(saved))
				ctx.ui.notify("Essence connected. Open /essence browse to read memory locally.", "info");
		}
		// A person may spend longer than the session_start hook deadline reading
		// consent. The UI owns the dialog, not the startup event's lifetime.
		let dialog: Promise<void> | undefined;
		function open(ctx: ExtensionContext, startup: boolean, command = "") {
			if (startup && dialog) return dialog;
			return enqueue(() => run(ctx, startup, command));
		}
		/** One Essence flow at a time; a queued one is dropped when the session changes meanwhile. */
		function enqueue(flow: () => Promise<void>) {
			const epoch = lifecycle;
			const invoke = () => withPrivateDialog(flow);
			const next = dialog
				? dialog.then(() => {
						if (epoch === lifecycle) return invoke();
					})
				: invoke();
			const current = next.finally(() => {
				if (dialog === current) dialog = undefined;
			});
			dialog = current;
			return current;
		}
		pi.on("session_start", (_event, ctx) => {
			chatted = chatName(ctx);
			void open(ctx, true);
		});
		pi.on("auto_compaction_start", (_event, ctx) => {
			runtime?.capture(ctx, "PreCompact");
		});
		pi.on("session_compact", (_event, ctx) => {
			runtime?.compacted(ctx);
		});
		pi.on("agent_end", async event => {
			runtime?.schedule();
			if (!event.willContinue) return checks?.finish("failed");
		});
		onNewCheckInput(pi, () => checks);
		// A hidden reminder rides with every message the person types.
		pi.on("input", event => {
			typed = event.source === "interactive";
		});
		pi.on("before_agent_start", async (event, ctx) => {
			if (event.reason !== "prompt" || !typed) return;
			typed = false;
			if (ctx.agent.kind !== "main") return;
			const content = await checks?.reminder().catch(() => undefined);
			if (content)
				return { message: { customType: "essence-reminder", content, display: false, attribution: "agent" } };
		});
		const skipped = (ctx: ExtensionContext, error: unknown) =>
			ctx.ui.notify(
				`Essence check skipped: ${clean(error instanceof Error ? error.message : "Unavailable.")}`,
				"warning",
			);
		pi.on("tool_result", async (event, ctx) => {
			if (ctx.agent.kind !== "main") return;
			try {
				return await checks?.edited(event, ctx.cwd);
			} catch (error) {
				skipped(ctx, error);
			}
		});
		pi.on("session_stop", async (event, ctx) => {
			runtime?.schedule();
			if (
				!interactive ||
				!persistent ||
				ctx.agent.kind !== "main" ||
				!ctx.hasUI ||
				ctx.mode !== "tui" ||
				!ctx.sessionManager.getSessionFile()
			) {
				return;
			}
			try {
				return await checks?.settle(event, ctx.ui);
			} catch (error) {
				skipped(ctx, error);
			}
		});
		pi.on("session_tree", (_event, ctx) => {
			runtime?.branchChanged(ctx);
		});
		pi.on("session_before_switch", (_event, ctx) => {
			runtime?.capture(ctx, "SessionEnd");
		});
		pi.on("session_switch", async (event, ctx) => {
			lifecycle++;
			browserLife.abort();
			browserLife = new AbortController();
			replacement = false;
			switched = undefined;
			chatted = chatName(ctx);
			builtins?.reset();
			dialog = undefined;
			runtime?.stop();
			checks?.activate();
			await checks?.interrupt();
			void open(ctx, true);
		});
		pi.registerCommand("essence", {
			localOperatorOnly: true,
			description: "Essence settings, browse, search, sketch, context or interview",
			icon: "trailcam",
			handler: (args, ctx) => open(ctx, false, args.trim()),
		});
	};
}
