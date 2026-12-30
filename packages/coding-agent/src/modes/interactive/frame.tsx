/** @jsxImportSource @thesiclab/trailcam-tui */
/**
 * The interactive app's screen before and after a session exists: the
 * {@link Shell}, the {@link Composer} in the `composer` slot (with the status
 * line in its chrome once a session binds one), the welcome card at the top
 * of the transcript, and every dock HUD's view mounted in its slot over its
 * model.
 *
 * The CLI may build and start one early (prepaint), so the first frame shows
 * while the session loads; the interactive mode adopts it. Otherwise the mode
 * builds its own.
 */
import { initialWorkspaceScreen } from "./workspace-screen";
import {
	type Accessor,
	computed,
	createRoot,
	effect,
	type JSXNode,
	type KeyEvent,
	structuralEffect,
	nativeSupports,
	type Signal,
	signal,
	type UiNode,
	untrack,
} from "@thesiclab/trailcam-tui";
import type { ResizeScrollback, TerminalDriverOptions } from "@thesiclab/trailcam-tui/driver/index";
import { setBlobFiles } from "@thesiclab/trailcam-tui/native/blobs";
import { floats } from "@thesiclab/trailcam-tui/native/reconcile";
import {
	DEFAULT_SPINNER_INTERVAL_MS,
	defineRolePainter,
	EMPTY_BLOCK,
	staticEnvironment,
} from "@thesiclab/trailcam-tui/term/paint";
import type { ScreenMode, SelectionMotion, TranscriptScroll } from "@thesiclab/trailcam-tui/term/backend";
import { renderBlock } from "@thesiclab/trailcam-tui/term/render";
import { BG_DEFAULT } from "@thesiclab/trailcam-tui/theme/color";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { getBlobsDir } from "@thesiclab/trailcam-utils";
import { BlobStore, terminalBlobFiles } from "../../session/blob-store";
import { setTerminalSymbolPreset } from "../../ui/theme/service";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { configuredProviderIcon, PROVIDER_ICON_SIDE, ternLogo } from "../../config/provider-icons";
import chalk from "@thesiclab/trailcam-utils/chalk";
import {
	type CredentialBadge,
	credentialStatusInstalled,
	formatCredentialBadge,
	watchCredentialBadge,
} from "../../ui/status/credential-badge";
import type { ComposerBarItem } from "../../config/status-line-schema";
import { Composer, ComposerChips } from "../../ui/composer";
import { editInEditorLive, getTernEditorCommand } from "../../utils/external-editor";
import { waitingOnUser } from "../../utils/run-status";
import {
	DeferredCommand,
	DeferredCommandModel,
	EditorGap,
	HookWidgets,
	HookWidgetsModel,
	HudPills,
	HudPillsModel,
	JobLines,
	JobLinesModel,
	ModelCycleModel,
	ModelCycleTrack,
	PendingShellRuns,
	ProgressHud,
	ProgressHudModel,
	QueuedMessages,
	QueueModel,
	StatusContent,
	StatusHud,
	StatusHudModel,
	SubagentHud,
	SubagentHudModel,
	Tangents,
	TangentsModel,
	TodoHud,
	TodoHudModel,
	Tray,
	TrayModel,
} from "../../ui/dock";
import { WorkShelf } from "../../ui/dock/work-shelf";
import { labTheme } from "../../ui/scene/lab";
import { type Place, type Places, SPLIT_MIN, textColumns } from "../../ui/scene/page";
import { hasTabOnlyFooter, KeyRows, type KeysModel, Scene, type SceneModel, type Trail } from "../../ui/scene/scene";
import type { Item17State } from "../../trailcam/item17-home";
import { actionKey, activeKeyStyle, formatTooltipKey } from "../../ui/keys/hints";
import { holdSettle, type Shell, Shell as ShellClass, type TranscriptBlock, ViewList } from "../../ui/shell";
import {
	type ComposerBarAction,
	type ComposerBarRoutes,
	composerFacts,
	isComposerBarAction,
} from "../../ui/status/composer-facts";
import type { StatusContext } from "../../ui/status/facts";
import { type ActivityFooter, createStatusLine, shapePlacement } from "../../ui/status/status-line";
import { paintActivityFooter } from "../../ui/styles/dock/status";
import { termOf } from "../../ui/styles/messages/fill";
import { composerShape, SCREEN_SHAPE, type StatusAttachment } from "../../ui/styles/composer/shapes";
import { welcomeTip } from "../../ui/welcome/tips";
import { Welcome, WelcomeModel } from "../../ui/welcome/welcome";
import type { DockModels, StatusLineView } from "../types";

/** Fullscreen transcript scroll actions and the scroll each asks for. */
const TRANSCRIPT_SCROLL_KEYS: readonly (readonly [Keybinding, TranscriptScroll])[] = [
	["app.transcript.pageUp", "page-up"],
	["app.transcript.pageDown", "page-down"],
	["app.transcript.halfPageUp", "half-up"],
	["app.transcript.halfPageDown", "half-down"],
	["app.transcript.previousPrompt", "previous-prompt"],
	["app.transcript.nextPrompt", "next-prompt"],
	["app.transcript.lineUp", "line-up"],
	["app.transcript.lineDown", "line-down"],
	["app.transcript.top", "start"],
	["app.transcript.bottom", "end"],
];

const TRANSCRIPT_SELECTION_KEYS: readonly (readonly [Keybinding, SelectionMotion])[] = [
	["app.transcript.selectLeft", "left"],
	["app.transcript.selectRight", "right"],
	["app.transcript.selectUp", "up"],
	["app.transcript.selectDown", "down"],
	["app.transcript.selectLineStart", "line-start"],
	["app.transcript.selectLineEnd", "line-end"],
	["app.transcript.clearSelection", "clear"],
];

/** See {@link AppFrame.places}: a dialog that the open page draws takes no rows in the dock. */
defineRolePainter("col", "trailcam.dialog", (node, cx) => {
	const child = node.children()[0];
	if (!child || termOf<{ held(): boolean }>(node).held?.()) return EMPTY_BLOCK;
	return cx.paint(child, cx.width, cx.height);
});

/** How the frame starts. */
export interface AppFrameOptions {
	readonly version: string;
	/** Composer shape id (`composer.shape`). */
	readonly shape: string;
	/** `startup.quiet`: no welcome card. */
	readonly quiet?: boolean;
	/** The tab the woods screen starts on (`chat`). */
	readonly place?: Place;
	/**
	 * The welcome intro is due: the interactive mode plays it ({@link AppFrame.playWelcomeIntro})
	 * or skips it, and the card stays live until then.
	 */
	readonly intro?: boolean;
	readonly vim?: boolean;
	readonly autocompleteMaxVisible?: number;
	/** `showHardwareCursor`: the terminal's cursor marks the caret (else the composer draws one). */
	readonly hardwareCursor?: boolean;
	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	readonly imeSafeCursor?: boolean;
	/**
	 * The terminal the frame starts on, whoever starts it (headless hosts and tests hand the
	 * interactive mode an unstarted frame on in-memory streams); {@link AppFrameStartOptions} add to it.
	 */
	readonly terminal?: {
		readonly driver?: TerminalDriverOptions;
		readonly native?: boolean;
		/** Read-only status feed for embedded/test terminals; never a project setting. */
		readonly watchCredentials?: typeof watchCredentialBadge;
		/** The terminal clock painters read (scripted replays); default the wall clock. */
		readonly clock?: Accessor<number>;
	};
}

/** What the photo and its bar say already; the row under the keys leaves it out. */
const SAID_ABOVE: ReadonlySet<string> = new Set(["session_name", "context_pct", "context_total"]);

/** What the live session adds to the bar ({@link AppFrame.setStatusLine}): its controls' routes and its own inputs. */
interface LiveBar {
	readonly actions: ComposerBarRoutes;
	readonly effortLevels?: Accessor<readonly string[]>;
	readonly rate?: Accessor<number | undefined>;
	/** `composer.providerIcon`: lead the model name with the provider's configured icon. */
	readonly providerIcon?: Accessor<boolean>;
	/** `composer.bar`: what the bar shows, in order. */
	readonly bar?: Accessor<readonly ComposerBarItem[]>;
}

/** How {@link AppFrame.start} starts the shell. */
export interface AppFrameStartOptions {
	/** The native surface's title (Tern). */
	readonly title?: string;
	readonly clearHistory?: boolean;
	/** `tui.resizeScrollback`. */
	readonly resizeScrollback: ResizeScrollback;
	/** Driver options (test streams). */
	readonly driver?: TerminalDriverOptions;
	/** Render natively when the terminal speaks TSP (default true; headless renders pass false). */
	readonly native?: boolean;
}

/** See the module docs. */
export class AppFrame {
	readonly shell: Shell = new ShellClass();
	readonly composer: Composer;
	readonly welcome: WelcomeModel;
	readonly hud: DockModels;
	/** `!`/`$` runs waiting for the turn to end (the `pendingShell` slot's stack). */
	readonly pendingShellRuns = new ViewList();
	/** The welcome card's block, while shown. */
	welcomeBlock: TranscriptBlock | undefined;
	/**
	 * A dialog shown in the composer's place (extension prompts, selectors); the composer while undefined.
	 * The terminal swaps the composer out for it; Tern keeps the composer and draws the dialog over it
	 * (see {@link dialogInPlace}).
	 */
	readonly editorArea: Signal<UiNode | undefined> = signal(undefined);
	/**
	 * In Tern, whether a dialog is drawn in the dock (`omp.dock.dialog`, the card rising out of the composer,
	 * which folds under it while it holds the keys): the dialog in {@link editorArea} unless it is a sheet
	 * hoisted over the pane (a picker, an overlay), or a waiting tool approval.
	 */
	readonly dialogInPlace: Accessor<boolean> = computed(() => {
		if (!this.shell.native()) return false;
		const dialog = this.editorArea();
		return (dialog !== undefined && !floats(dialog)) || this.shell.dock.slot("approval").occupied();
	});
	/** The line the drawn bar shows (its nodes read through it); undefined while no bar is drawn. */
	#barLine: Signal<StatusLineView> | undefined;
	/** The session's part of the bar; undefined while the bar is a startup prediction. */
	readonly #barLive: Signal<LiveBar | undefined> = signal(undefined);
	/** Shortest gap between terminal frames, ms (`1000 / tui.maxFps`). */
	readonly frameInterval: Signal<number> = signal(16);
	/** Milliseconds per terminal spinner frame (`tui.motion` / `tui.spinnerInterval`); 0 draws them still. */
	readonly spinnerInterval: Signal<number> = signal(DEFAULT_SPINNER_INTERVAL_MS);
	/** Decorative motion off in the terminal renderer (`tui.motion` reduced or none). */
	readonly reduceMotion: Signal<boolean> = signal(false);
	/** `tui.hyperlinks` as an override of the terminal's capability (`undefined` under `auto`). */
	readonly hyperlinks: Signal<boolean | undefined> = signal(undefined);
	/** `tui.textSizing`: sized headings where the terminal supports them. */
	readonly textSizing: Signal<boolean> = signal(false);
	/** `tui.screen`: where the terminal renderer draws the session. */
	readonly screen: Signal<ScreenMode> = signal<ScreenMode>("inline");
	readonly splitDetails = signal(false);
	/** The scene's steps; undefined until the session mounts its tool pane. */
	readonly trail = signal<Trail | undefined>(undefined);
	/** The tabs of the screen; undefined until the session made their pages. */
	readonly places = signal<Places | undefined>(undefined);
	/** What Item 17 last said; undefined where it is not installed. */
	readonly item17 = signal<Item17State | undefined>(undefined);
	/** The newest notice that went to the chat while another tab was open. */
	readonly unseen = signal<{ readonly text: string; readonly warns: boolean } | undefined>(undefined);
	/** The tab the screen starts on, until the session made the pages. */
	readonly firstPlace: Place;
	/** The open tab. */
	readonly place: Accessor<Place> = () => this.places()?.place() ?? this.firstPlace;
	/** F3 is per terminal. A new workspace child paints before its first focus message. */
	readonly woodsFolded = signal(
		typeof process.send === "function" &&
			process.env.TRAILCAM_WORKSPACE_CHILD === "1" &&
			process.env.TRAILCAM_WORKSPACE_WOODS_FOLDED === "1",
	);
	readonly #woodsTheme = computed(() => labTheme(currentTheme(), this.shell.backgroundDark()));
	readonly #facts = signal<StatusLineView["facts"] | undefined>(undefined);
	/** Whether the woods screen shows: the split view on a plain terminal. */
	readonly #scenic = computed(() => this.splitDetails() && !this.shell.native());
	readonly #onPage = computed(() => this.#scenic() && this.place() !== "chat");
	/** A page owns keyboard focus without borrowing the Chat editor. Dialogs keep their own focus. */
	onPageKey?: (key: KeyEvent) => void;
	readonly pageField = (
		<col
			onKey={key => {
				this.onPageKey?.(key);
				return true;
			}}
		/>
	) as UiNode;
	readonly defaultField = () => (this.#onPage() ? this.pageField : this.composer.field);
	readonly workShelf: WorkShelf;
	readonly pinnedError = signal<string | undefined>(undefined);
	/** Undefined until a status reader reports; even an unavailable source then has a visible badge. */
	readonly credentials = signal<CredentialBadge | undefined>(undefined);
	readonly #credentialBadge = computed(() => {
		const badge = this.credentials();
		return badge && formatCredentialBadge(badge, chalk.level > 0);
	});
	readonly #fixedActivity = computed(
		() => !this.shell.native() && (this.splitDetails() || this.#credentialBadge() !== undefined),
	);

	/** Watch the credential status reader; a no-op where none is installed. */
	startCredentialBadge(): () => void {
		const watch =
			this.#terminal?.watchCredentials ?? (credentialStatusInstalled() ? watchCredentialBadge : undefined);
		if (!watch) return () => {};
		return watch(badge => this.credentials.set(badge));
	}
	readonly copyOnSelect: Signal<boolean> = signal(true);
	readonly wheelLines: Signal<number> = signal(0);
	readonly scrollbar: Signal<boolean> = signal(true);
	readonly exitTranscript: Signal<boolean> = signal(true);
	readonly fullscreenMouse: Signal<boolean> = signal(true);
	readonly #shape: Signal<string>;
	readonly #quiet: Signal<boolean>;
	/** The full start screen shows until the conversation has content; then the stamp-row masthead. */
	readonly #startScreen = signal(true);
	/** Tip rolls, latched when the frame is built so the tip stays put for the session. */
	readonly #rolls = { nag: Math.random(), tip: Math.random() };

	readonly #terminal: AppFrameOptions["terminal"];
	/** The symbol preset follows the shell's renderer (from the first {@link start} on, for the frame's life). */
	#followsNative = false;

	constructor(options: AppFrameOptions) {
		this.#terminal = options.terminal;
		this.firstPlace = options.place ?? "chat";
		this.#shape = signal(options.shape);
		this.#quiet = signal(options.quiet === true);
		this.composer = new Composer({
			shape: options.shape,
			screenShape: () => (this.#scenic() ? SCREEN_SHAPE : undefined),
			vim: options.vim === true,
			caret: options.hardwareCursor === false ? "drawn" : "terminal",
			imeSafeCursor: options.imeSafeCursor === true,
			// Folded under a dialog drawn over it until a click on the folded row gives it the keys back.
			held: () => this.dialogInPlace() && this.shell.focused() !== this.composer.field,
			...(options.autocompleteMaxVisible !== undefined
				? { autocompleteMaxVisible: options.autocompleteMaxVisible }
				: {}),
			symbol: key => currentTheme().symbols.symbol(key),
		});
		this.composer.addActionHandler((act, value) => {
			if (!isComposerBarAction(act)) return false;
			const routes = this.#barLive.peek()?.actions;
			// The prediction's controls wait for the session's: the last click replays on releaseStartupInput.
			if (routes) routes[act](value);
			else this.#startupClick = { act, value };
			return true;
		});
		// The fullscreen transcript's scroll keys go ahead of the editor's page keys (the completion
		// popup keeps its paging; inline no transcript window takes them), and a submitted prompt
		// brings the transcript back to its live end.
		this.composer.addKeyHandler(key => {
			if (key.kind === "release" || this.composer.completing()) return false;
			if (!this.shell.host || this.shell.host.native) return false;
			// A page in the chat's place has the chat's keys.
			if (untrack(this.#scenic) && this.places.peek()?.key(key)) return true;
			const bindings = getKeybindings();
			if (bindings.matches(key, "tui.input.submit")) {
				this.shell.scrollTranscript("end");
				return false;
			}
			if (bindings.matches(key, "app.transcript.search")) return this.shell.host?.openSearch() ?? false;
			if (bindings.matches(key, "app.transcript.copySelection")) return this.shell.host?.copySelection() ?? false;
			const by = TRANSCRIPT_SCROLL_KEYS.find(([action]) => bindings.matches(key, action))?.[1];
			if (by !== undefined) return this.shell.scrollTranscript(by);
			const motion = TRANSCRIPT_SELECTION_KEYS.find(([action]) => bindings.matches(key, action))?.[1];
			return motion !== undefined && (this.shell.host?.extendSelection(motion) ?? false);
		});
		this.welcome = new WelcomeModel(options.version, { intro: options.intro === true });
		const todo = new TodoHudModel();
		const status = new StatusHudModel(todo);
		this.hud = {
			status,
			jobs: new JobLinesModel(() =>
				this.#fixedActivity()
					? "none"
					: status.current()?.kind === "working"
						? "working"
						: status.occupied()
							? "other"
							: "none",
			),
			todo,
			subagents: new SubagentHudModel(),
			queue: new QueueModel(),
			modelCycle: new ModelCycleModel(),
			widgets: new HookWidgetsModel(),
			progress: new ProgressHudModel(status.background, () => !this.#fixedActivity() && status.row() !== undefined),
			deferred: new DeferredCommandModel(),
			pills: new HudPillsModel(),
			tray: new TrayModel(),
			tangents: new TangentsModel(),
		};
		this.workShelf = new WorkShelf(todo, this.hud.subagents);
		this.#mountDock();
		if (!options.quiet) this.showWelcome();
	}

	/**
	 * Start rendering on the process terminal, focus resting on the composer; `clearHistory`
	 * erases the terminal's screen and scrollback with the first frame (a fresh screen for an
	 * inline session).
	 */
	async start(options: AppFrameStartOptions): Promise<void> {
		// Before the host starts: keys typed while it probes the terminal are delivered to the focused node.
		this.shell.setHome(this.editorArea.peek() ?? this.defaultField());
		// Terminals that read our files (kitty `t=f`) get images as paths into the blob store.
		setBlobFiles(terminalBlobFiles(new BlobStore(getBlobsDir())));
		await this.shell.start({
			theme: () => (this.#scenic() ? this.#woodsTheme() : currentTheme()),
			page: () => {
				if (!this.#scenic()) return undefined;
				return { bg: BG_DEFAULT, fg: this.#woodsTheme().fgSgr("text"), text: textColumns };
			},
			// Tern draws omp's session (its composer, omp roles) for this role.
			role: "omp.session",
			...(options.title ? { title: options.title } : {}),
			version: this.welcome.version.peek(),
			driver: {
				resizeScrollback: options.resizeScrollback,
				inheritedScreen: initialWorkspaceScreen(),
				...this.#terminal?.driver,
				...options.driver,
			},
			...((options.native ?? this.#terminal?.native) === undefined
				? {}
				: { native: options.native ?? this.#terminal?.native }),
			frameInterval: this.frameInterval,
			spinnerInterval: this.spinnerInterval,
			reduceMotion: this.reduceMotion,
			hyperlinks: this.hyperlinks,
			textSizing: this.textSizing,
			screen: this.screen,
			copyOnSelect: this.copyOnSelect,
			wheelLines: this.wheelLines,
			scrollbar: this.scrollbar,
			exitTranscript: this.exitTranscript,
			fullscreenMouse: this.fullscreenMouse,
			...(this.#terminal?.clock ? { clock: this.#terminal.clock } : {}),
			// A fresh screen is an inline concern: the fullscreen session leaves the shell's scrollback alone.
			...(options.clearHistory && this.screen.peek() === "inline" ? { clear: true } : {}),
		});
		// Tern draws omp's icons with its own Nerd Font: a native surface uses those symbols whatever the
		// setting (startup re-applying it must not undo that), and a fallback to rows hands the setting back.
		if (this.#followsNative) return;
		this.#followsNative = true;
		createRoot(() =>
			effect(() => {
				const preset = this.shell.native() ? "nerd" : undefined;
				untrack(() => void setTerminalSymbolPreset(preset));
			}),
		);
	}

	/** The composer shape (`composer.shape`, or an extension's). */
	setShape(id: string): void {
		this.#shape.set(id);
		this.composer.setShape(id);
	}

	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	setImeSafeCursor(enabled: boolean): void {
		this.composer.setImeSafeCursor(enabled);
	}

	/** `tui.resizeScrollback` changed: resizes that settle from now on follow `mode` (start takes the initial one). */
	setResizeScrollback(mode: ResizeScrollback): void {
		this.shell.host?.driver.setResizeScrollback(mode);
	}

	/**
	 * Draw the bar. A startup prediction (`live` null) draws the same controls as the live bar; its clicks
	 * wait for the session (see {@link releaseStartupInput}). A line replacing a drawn one (the session's
	 * taking over the prediction) keeps the bar's nodes, so Tern doesn't replay their entrances.
	 */
	setStatusLine(statusLine: StatusLineView | undefined, live: LiveBar | null): void {
		this.#barLive.set(live ?? undefined);
		this.#facts.set(statusLine?.facts);
		if (!statusLine) {
			this.#barLine = undefined;
			this.composer.setStatus(undefined);
			this.composer.setSlots({});
			return;
		}
		if (this.#barLine) {
			this.#barLine.set(statusLine);
			return;
		}
		const shown = (this.#barLine = signal(statusLine));
		const view: StatusLineView = {
			settings: () => shown().settings(),
			// The context line marks the compaction the composer queued for the next send; the terminal
			// bar names the draft's mode.
			facts: computed(() => {
				const facts = shown().facts();
				const pendingCompaction = this.composer.pendingCompaction();
				const draft = this.composer.draftMode();
				// The shelf lists agents; unrelated jobs keep their badge and live widget.
				const shelved = facts.subagents && this.splitDetails() && this.hud.subagents.entries().length;
				if (!pendingCompaction && !draft && !shelved) return facts;
				return {
					...facts,
					...(shelved ? { subagents: 0 } : {}),
					...(pendingCompaction ? { pendingCompaction } : {}),
					...(draft ? { draft } : {}),
				};
			}),
		};
		const placement = computed(() =>
			this.#scenic()
				? { bar: "full" as const, gap: false, autocomplete: false }
				: shapePlacement(composerShape(this.#shape()), this.composer.completing()),
		);
		const status = StatusContent({ model: this.hud.status });
		const footer: ActivityFooter = (cx, bar) => {
			const todo = !this.splitDetails() && this.hud.todo.compact() ? this.hud.todo.window() : undefined;
			const compacting = this.hud.status.row() && this.hud.status.background.visible();
			const details = todo ? `TODO ${todo.closed}/${todo.total}` : "";
			const error = this.pinnedError();
			const unseen = this.#scenic() && this.place() !== "chat" ? this.unseen() : undefined;
			const says = unseen && cx.theme.fg(unseen.warns ? "warning" : "muted", unseen.text);
			return paintActivityFooter(
				cx,
				status,
				error
					? cx.theme.fg("error", `Error: ${error}`)
					: (says ?? (this.#scenic() ? undefined : this.hud.status.idleTrailer())),
				compacting ? `Compacting… ${details}`.trimEnd() : details,
				this.#credentialBadge() ?? "",
				bar && this.#scenic() ? facts : bar,
			);
		};
		const line = createStatusLine({
			settings: view.settings,
			facts: view.facts,
			placement,
			footer: () => (this.#fixedActivity() ? footer : undefined),
		});
		const facts = (
			<status
				role="omp.status"
				term={() => {
					const draft = view.facts().draft !== undefined;
					const folder = this.shell.size().columns >= SPLIT_MIN && this.place() !== "home";
					return {
						groups: "both",
						separator: "none",
						segs: line.bar().filter(seg => {
							const key = seg.key() ?? "";
							// A draft's mode takes the brand's place.
							return !SAID_ABOVE.has(key) && (key !== "pi" || draft) && (key !== "path" || !folder);
						}),
					};
				}}
			/>
		) as UiNode;
		this.composer.setStatus(line.chrome.composerStatus);
		this.#statusPreview = line.preview;
		this.#statusPanel.set(line.panel);
		const composer = composerFacts({
			settings: view.settings,
			facts: view.facts,
			items: () => this.#barLive()?.bar?.(),
		});
		const effortLevels = computed(() => this.#barLive()?.effortLevels?.());
		// Facts change every token; the chip rebuilds only when the mark itself does.
		const providerIcon = computed(
			(): { provider: string; icon?: string; blob?: string } | undefined => {
				const provider = view.facts().model?.provider;
				if (!this.#barLive()?.providerIcon?.() || !provider) return undefined;
				const logo = ternLogo(provider);
				const mark = configuredProviderIcon(provider) ?? (logo ? { icon: logo } : undefined);
				return mark && { provider, ...mark };
			},
			{
				equals: (a, b) => a?.provider === b?.provider && a?.blob === b?.blob && a?.icon === b?.icon,
			},
		);
		// A paste's pen button edits it in a Tern file block beside this pane, each save updating the chip.
		const ternEditor = getTernEditorCommand();
		this.composer.setSlots({
			context: composer.context,
			chips: (
				<ComposerChips
					composer={this.composer}
					annotate={() => this.shell.native() && this.shell.host?.feature("annotate") === true}
					preview={() => this.shell.native()}
					overlays={this.shell.overlays}
					supports={nativeSupports}
					openEditor={
						ternEditor === undefined
							? undefined
							: (text, extension, onSave) => editInEditorLive(ternEditor, text, onSave, { extension })
					}
				/>
			),
			// The model chip. With `statusLine.compactThinkingLevel` the effort ring stands in for its icon
			// (it keeps its own tooltip and click); otherwise the level gets a chip of its own. With
			// `composer.providerIcon`, the provider's icon (its configured one, else Tern's logo, else none) takes
			// the model glyph's place.
			model: (
				<row
					key="model"
					role="omp.composer.model"
					align="center"
					gap="xs"
					tone={composer.modelTone}
					title={() => keyedTitle("Switch model", "app.model.selectTemporary")}
					actions={{ click: "status.model" }}
				>
					{() => {
						const level = composer.effort();
						return level !== undefined && view.settings().compactThinkingLevel ? (
							<effort
								key="effort"
								level={level}
								levels={effortLevels()}
								role="omp.composer.model.effort"
								title={keyedTitle(`Thinking effort: ${level}`, "app.thinking.cycle")}
								actions={{ click: "thinking.cycle" }}
							/>
						) : this.#barLive()?.providerIcon?.() ? undefined : (
							<icon key="icon" name="model" />
						);
					}}
					{() => {
						const mark = providerIcon();
						if (!mark) return undefined;
						return mark.blob ? (
							<image
								key="provider"
								role="omp.composer.model.provider"
								blob={mark.blob}
								alt={mark.provider}
								w={PROVIDER_ICON_SIDE}
								h={PROVIDER_ICON_SIDE}
								max={{ w: "2ch", h: "1lines" }}
							/>
						) : (
							<icon key="provider" name={mark.icon ?? "model"} />
						);
					}}
					<text key="name" spans={composer.model} wrap="none" />
					<icon key="chev" name="chev" />
				</row>
			),
			effort: () => {
				const level = composer.effort();
				if (level === undefined || view.settings().compactThinkingLevel) return undefined;
				return (
					<row
						key="effort"
						role="omp.composer.effort"
						align="center"
						gap="xs"
						title={keyedTitle(`Thinking effort: ${level}`, "app.thinking.cycle")}
						actions={{ click: "thinking.cycle" }}
					>
						<effort key="glyph" level={level} levels={effortLevels()} />
						{level !== "persistent" && <text key="level" text={level} wrap="none" />}
					</row>
				);
			},
			rate: () => {
				const value = this.#barLive()?.rate?.();
				return value === undefined ? undefined : (
					<rate key="rate" role="omp.composer.rate" value={value} unit="tok/s" title="Generation rate" />
				);
			},
			extras: composer.extras,
			usage: composer.usage,
			hostChips: composer.hostChips,
		});
	}

	readonly #statusPanel = signal<JSXNode>(undefined);
	/** The context the bar's startup prediction shows; undefined without one, or once a session's line took over. */
	get predictedContext(): StatusContext | undefined {
		return this.#barLive.peek() ? undefined : this.#barLine?.peek().facts().context;
	}

	/** The prepaint's emergency key handler, held from adoption until the mode's own keys exist. */
	#startupKeys: ((replay?: boolean) => void) | undefined;
	/** The last bar control clicked while the bar was a startup prediction. */
	#startupClick: { readonly act: ComposerBarAction; readonly value: string | undefined } | undefined;

	/** Keep the prepaint's emergency keys (Ctrl+C / Ctrl+D exit) until {@link releaseStartupInput}. */
	holdStartupKeys(release: (replay?: boolean) => void): void {
		this.#startupKeys = release;
	}

	/**
	 * Drop the prepaint key handler. With `replay` (only an initialized input pipeline asks), its buffered
	 * paste and keys go to the composer, then the last click on the predicted bar goes to the session's route.
	 */
	releaseStartupInput(options?: { replay: boolean }): void {
		const release = this.#startupKeys;
		const click = this.#startupClick;
		this.#startupKeys = undefined;
		this.#startupClick = undefined;
		release?.(options?.replay);
		if (click && options?.replay) this.#barLive.peek()?.actions[click.act](click.value);
	}
	#statusPreview: ((attachment: StatusAttachment | undefined) => UiNode) | undefined;

	/**
	 * The status line as the composer's shape draws it on a `columns`-wide terminal (its top chrome's
	 * status at the cells inside the side chrome, or the standalone bar): the settings screen's preview row.
	 */
	statusPreviewRow(columns: number): string | undefined {
		const preview = this.#statusPreview;
		if (!preview) return undefined;
		const shape = composerShape(this.#shape.peek());
		const width = shape.statusAttachment ? Math.max(0, columns - 2 * shape.sideWidth(shape.paddingX)) : columns;
		return renderBlock(preview(shape.statusAttachment), width, { env: staticEnvironment(currentTheme()) }).rows[0];
	}

	/**
	 * The welcome card at the top of the transcript (no-op when shown or quiet): the full start
	 * screen while the conversation is empty, the stamp-row masthead once it has content.
	 */
	showWelcome(): void {
		if (this.welcomeBlock || this.#quiet()) return;
		// The card sits between blank rows, apart from the screen's top and from what follows.
		this.welcomeBlock = this.shell.transcript.append(
			() => {
				// The start screen (and its intro) repaint until the conversation has content: the block settles as the masthead.
				holdSettle(() => this.#startScreen() || this.welcome.live());
				const mark = currentTheme().json.symbols?.overrides?.["icon.omp"];
				// The photo over the chat is the picture of the woods screen.
				return (
					<col hidden={() => this.#scenic()}>
						<spacer size="sm" />
						{() =>
							this.#startScreen() ? (
								<Welcome
									version={this.welcome.version}
									update={this.welcome.update}
									tip={() =>
										welcomeTip({
											nagRoll: this.#rolls.nag,
											tipRoll: this.#rolls.tip,
											preset: currentTheme().symbols.preset,
											tern: this.shell.native(),
										})
									}
									keys={() => ({
										...activeKeyStyle(),
										action: (action: string) => actionKey(action as Keybinding) || undefined,
									})}
									introStart={this.welcome.introStart}
									sighting={() => this.welcome.sighting}
								/>
							) : (
								// A terminal paints the photo's stamp row alone; a native surface keeps the text line.
								<card
									role="omp.welcome.stamp"
									term={() => ({
										version: this.welcome.version(),
										update: this.welcome.update(),
										sighting: this.welcome.sighting,
										mark,
									})}
								>
									<text
										spans={[
											{ t: mark ? `  ${mark}  Trailcam` : "  Trailcam", s: "accent strong" },
											{ t: "  The SiC Lab", s: "muted" },
										]}
									/>
								</card>
							)
						}
						{() => (this.#startScreen() ? <spacer size="sm" /> : undefined)}
					</col>
				);
			},
			{ spacedBelow: true, head: true, inline: true },
		);
		// Final once the conversation has content and the intro is over: it may then retire into scrollback.
		this.shell.transcript.settle(this.welcomeBlock);
	}

	/** The conversation has content: the start screen collapses to the stamp-row masthead. */
	endStartScreen(): void {
		this.#startScreen.set(false);
	}

	/** An emptied conversation (`/new`, a context reset) opens on the full start screen again. */
	resetStartScreen(): void {
		this.#startScreen.set(true);
	}

	/** Play the welcome intro: the logo's gradient sweep in a terminal; Tern animates its own mark. */
	playWelcomeIntro(): void {
		if (this.shell.native()) this.welcome.skipIntro();
		else this.welcome.playIntro();
	}

	/** `startup.quiet` resolved: the welcome card goes, or comes back when it was never shown. */
	setQuiet(quiet: boolean): void {
		this.#quiet.set(quiet);
		if (quiet) this.hideWelcome();
		else this.showWelcome();
	}

	/** Remove the welcome card (a `/clear`, a session switch with a quiet startup). */
	hideWelcome(): void {
		if (!this.welcomeBlock) return;
		this.shell.transcript.remove(this.welcomeBlock);
		this.welcomeBlock = undefined;
	}

	/** `dialog` as the dock draws it: no rows while the open page draws it, and still there for its keys. */
	#unlessHeld(dialog: JSXNode): JSXNode {
		return (
			<col
				role="trailcam.dialog"
				term={{ held: () => dialog !== undefined && this.places()?.page()?.holds?.() === dialog }}
			>
				{dialog}
			</col>
		);
	}

	#mountDock(): void {
		const { dock } = this.shell;
		const hud = this.hud;
		const tabOnlyFooter = () => hasTabOnlyFooter(this.place());
		const scene: SceneModel = {
			trail: this.trail,
			places: this.places,
			place: this.place,
			item17: this.item17,
			facts: () => this.#facts()?.(),
			// A background review holds up no call and reports no blocked run, but it does wait for the user.
			waiting: () =>
				waitingOnUser() ??
				(dock.slot("approval").occupied() ? { state: "blocked", kind: "permission", callIds: [] } : undefined),
			working: () => hud.status.current()?.kind === "working",
			helpers: () => hud.subagents.entries().length,
			screenRows: () => this.shell.size().rows,
			folded: this.woodsFolded,
		};
		this.shell.head.set(() => () => (this.#scenic() ? <Scene model={scene} /> : undefined));
		const keys: KeysModel = {
			place: this.place,
			trail: this.trail,
			typing: () =>
				this.shell.focused() === this.pageField
					? "page"
					: this.shell.focused() !== this.composer.field
						? undefined
						: this.composer.text() === "" && this.composer.pendingImages.length === 0
							? "empty"
							: "draft",
			working: scene.working,
			pane: () => {
				const { columns } = this.shell.size();
				const width = this.place() === "chat" ? this.shell.sidePane()?.(columns)?.width : undefined;
				return width === undefined ? undefined : width < columns ? "beside" : "over";
			},
			screen: this.shell.size,
			interrupt: () => getKeybindings().keysFor("app.interrupt")[0],
			clear: () => getKeybindings().keysFor("app.clear")[0],
			press: id => this.shell.input({ type: "key", key: { id, kind: "press", raw: id === "enter" ? "\r" : "" } }),
		};
		this.shell.foot.set(
			() => () =>
				this.#scenic() ? (
					<col>
						<KeyRows model={keys} />
						{() => (tabOnlyFooter() ? undefined : this.#statusPanel())}
					</col>
				) : undefined,
		);
		dock.wrapAsk = ask => this.#unlessHeld(ask);
		dock.held = () => hud.status.current()?.kind === "working";
		dock.slot("pendingShell").set(() => <PendingShellRuns runs={this.pendingShellRuns} />);
		dock.slot("pendingMessages").set(() => <QueuedMessages model={hud.queue} />);
		dock
			.slot("todo")
			.set(
				() => () =>
					this.splitDetails() && !this.shell.native() ? (
						this.place() === "home" || tabOnlyFooter() ? undefined : (
							this.workShelf.view({ rows: this.shell.size().rows, columns: this.shell.chatColumns() })
						)
					) : (
						<TodoHud model={hud.todo} />
					),
			);
		dock
			.slot("subagents")
			.set(
				() => () =>
					this.splitDetails() && !this.shell.native() ? undefined : <SubagentHud model={hud.subagents} />,
			);
		dock.slot("modelCycle").set(() => <ModelCycleTrack model={hud.modelCycle} />);
		dock.slot("deferredCommand").set(() => <DeferredCommand model={hud.deferred} />);
		dock.slot("progress").set(() => <ProgressHud model={hud.progress} />);
		dock.slot("status").set(() => () => (this.#fixedActivity() ? undefined : <StatusHud model={hud.status} />));
		dock.slot("jobs").set(() => <JobLines model={hud.jobs} />);
		dock
			.slot("attachments")
			.set(
				() => () =>
					this.shell.native() || this.#onPage() ? undefined : <ComposerChips composer={this.composer} />,
			);
		dock
			.slot("editorGap")
			.set(
				() => () =>
					this.#scenic() ? (
						!this.#onPage() && this.shell.size().rows >= 34 ? (
							<spacer size="sm" />
						) : undefined
					) : this.splitDetails() &&
					  !hud.widgets.above().length &&
					  (this.workShelf.active() || this.workShelf.summary()) ? undefined : (
						<EditorGap
							widgets={hud.widgets}
							statusOccupied={() => (!this.#fixedActivity() && hud.status.occupied()) || hud.jobs.occupied()}
							band={() => composerShape(this.#shape()).id === "band"}
						/>
					),
			);
		dock.slot("widgetsAbove").set(() => <HookWidgets model={hud.widgets} placement="aboveEditor" />);
		dock.slot("widgetsBelow").set(() => <HookWidgets model={hud.widgets} placement="belowEditor" />);
		dock.slot("composer").set(() => {
			structuralEffect(() => {
				const home = this.editorArea() ?? this.defaultField();
				const focused = this.shell.focused();
				untrack(() => {
					this.shell.setHome(home);
					if (home === this.pageField && focused === this.composer.field) this.shell.focus(home);
				});
			});
			return (
				<col key="composer" transition="layout" term={{ role: "omp.dock.ask-column" }}>
					{/* A waiting tool approval shares the composer's column, over the editor that takes its typing. */}
					{() => this.#approvalView()}
					{() => this.#dialogView()}
					{() =>
						this.shell.native()
							? this.composer.node
							: (this.editorArea() ?? (this.#onPage() ? this.pageField : this.composer.node))
					}
					{/* Tern draws omp's composer with its own bar: the terminal status bar is the terminal's. */}
					{() => (this.shell.native() || this.#scenic() ? undefined : this.#statusPanel())}
				</col>
			);
		});
		dock.slot("pills").set(() => <HudPills model={hud.pills} />);
		dock.slot("tray").set(() => <Tray model={hud.tray} />);
		dock.slot("tangents").set(() => <Tangents model={hud.tangents} />);
	}

	/**
	 * Tern's dialog over the composer, which stays: a sheet as it is (hoisted over the pane), anything else
	 * in `omp.dock.dialog`, keyed for the composer column's layout transition so it fades in and out over its
	 * place. The terminal draws the dialog in the composer's place instead.
	 */
	#dialogView(): JSXNode {
		const dialog = this.editorArea();
		if (!dialog || !this.shell.native()) return undefined;
		if (floats(dialog)) return dialog;
		return (
			<col key="dialog" role="omp.dock.dialog" motionKey="dialog">
				{dialog}
			</col>
		);
	}

	/**
	 * A waiting tool approval over the composer: in Tern it rises out of the composer as the other dialogs do
	 * (`omp.dock.dialog`, the composer folded to its draft row under it); the terminal draws it as it is.
	 */
	#approvalView(): JSXNode {
		const approval = this.shell.dock.slot("approval");
		if (!this.shell.native()) return approval.occupied() ? this.#unlessHeld(approval.view()) : undefined;
		if (!approval.occupied()) return undefined;
		return (
			<col key="approval" role="omp.dock.dialog" motionKey="dialog">
				{approval.view()}
			</col>
		);
	}
}

/** `label`, then the key bound to `action` after two spaces (the hover title of a control). */
function keyedTitle(label: string, action: Keybinding): string {
	const [key] = getKeybindings().keysFor(action);
	return key === undefined ? label : `${label}  ${formatTooltipKey(key)}`;
}
