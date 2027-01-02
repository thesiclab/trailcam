/** Each root chat owns a normal interactive CLI (including its own approval host and terminal).
 * Switching parks only the renderer. The original CLI routes the physical terminal to exactly one
 * member, over private inherited IPC and a PTY; no chat server, socket or shared approval API. */
import { getActiveProfile } from "@thesiclab/trailcam-utils/dirs";
import { type Signal, signal } from "@thesiclab/trailcam-tui";
import type { AudioContent, ImageContent } from "@thesiclab/trailcam-ai";
import type { RichTextPart } from "@thesiclab/trailcam-wire";
import { runtimeFlagsForRespawn } from "../../cli/restart-supervisor";
import { resolveCliEntryCmd, workerEnvFromParent } from "../../subprocess/worker-client";
import type { RetainedScreen } from "@thesiclab/trailcam-tui/driver/contract";
import { isWorkspaceMember, RelayScreen, startsBehind } from "./workspace-screen";
import type { KioskChat, KioskJump } from "../../trailcam/work-kiosk";
import type { SessionWorktree } from "../../worktree/backend";
import type { OpenJob } from "../../ui/scene/home-page";

export interface WorkspaceDraft {
	readonly rich: readonly RichTextPart[];
	readonly images: ImageContent[];
	readonly links: (string | undefined)[];
	readonly audios: AudioContent[];
	readonly audioLinks: (string | undefined)[];
}

/** Never send UI nodes, request controls, tool arguments or transcripts to other chats. */
export type ChatSummary = Omit<OpenJob, "trees" | "request"> & Pick<KioskChat, "work" | "questions" | "publishers">;
export type ChatDestination = {
	id: string;
	jump?: KioskJump;
	open?: { cwd: string; file?: string; draft?: WorkspaceDraft };
};
interface WorkspaceHost {
	readonly woodsFolded: Signal<boolean>;
	suspend(
		run: (screen?: RetainedScreen) => Promise<void>,
		retainedScreen: () => RetainedScreen | undefined,
	): Promise<void>;
	showChat(jump?: KioskJump): void;
	showHome(): void;
	/** With send=true, return only on actual dispatch; refuse by throwing without consuming the editable draft. */
	draft(draft: WorkspaceDraft, send: boolean): Promise<void> | void;
	error(message: string): void;
	/** Unlike error, leaves the running turn's working state alone. */
	warning(message: string): void;
}

const LAUNCH_ERRORS = {
	"no-broker": "Could not confirm exclusive ownership. This chat was not opened.",
	occupied: "That chat is already open in another window.",
	changed: "That saved chat changed before it could be opened. Select it again in History.",
} as const;
export interface WorkspaceRestart {
	cwd: string;
	file?: string;
}
export type FreshCloseFailure = "journal-failed" | "incomplete";
type ToHost =
	| { kind: "state"; chat: ChatSummary }
	| { kind: "fresh"; previous: string; cwd: string; failure?: FreshCloseFailure; worktrees: SessionWorktree[] }
	| { kind: "restart"; previous: string; target: WorkspaceRestart }
	| { kind: "woods"; folded: boolean }
	| { kind: "parked"; to: ChatDestination; screen: RetainedScreen }
	| { kind: "closing"; screen: RetainedScreen }
	| { kind: "open-behind"; cwd: string }
	| { kind: "behind-ready" }
	| { kind: "draft-accepted" }
	| { kind: "draft-declined"; screen: RetainedScreen }
	| { kind: "launch-error"; reason: keyof typeof LAUNCH_ERRORS };
type Focus = {
	kind: "focus";
	screen?: RetainedScreen;
	jump?: KioskJump;
	draft?: WorkspaceDraft;
	error?: string;
	restore?: WorkspaceDraft;
	worktrees?: SessionWorktree[];
};
type ToChat =
	| { kind: "list"; chats: ChatSummary[]; starting: string[]; original: boolean }
	| { kind: "slot-released" }
	| { kind: "error"; message: string }
	| (Focus & { woodsFolded: boolean });
interface Child {
	restart?: WorkspaceRestart;
	job?: ChatSummary;
	error?: string;
	cwd: string;
	terminal: Bun.Terminal;
	send(message: ToChat): void;
	stop(): void;
	opening?: { from: string; jump?: KioskJump; draft?: WorkspaceDraft };
	/** Starting without the terminal. Not selectable until it has parked. */
	behind?: NodeJS.Timeout;
}
const ROOT = "root";
/** A startup question cannot be answered off screen, so a chat that never parks is closed. */
const BEHIND_START_MS = 60_000;

export class LiveWorkspace {
	readonly chats = signal<readonly ChatSummary[]>([]);
	/** Folders of chats still starting in the background: in use, although not listed yet. */
	starting: readonly string[] = [];
	readonly member = isWorkspaceMember();
	/** The terminal owner assigns this role over private IPC, not by chat name or list order. */
	originalSlot = false;
	readonly #worktreesBySlot = new Map<string, SessionWorktree[]>();
	readonly #children = new Map<string, Child>();
	/** Stable directory positions, including a slot temporarily without a process while retrying. */
	readonly #slots = new Set<string>([ROOT]);
	#awaitingFocus = this.member;
	#here: ChatSummary | undefined;
	#active = ROOT;
	#wake?: () => void;
	#afterWake?: KioskJump;
	#switching = false;
	#relaying = false;
	#retainedScreen?: RetainedScreen;
	#physical = new RelayScreen();
	#disposed = false;
	#closingSlot = false;
	#releaseAck?: () => void;
	#relayDone?: (restart?: WorkspaceRestart) => void;
	#recovery?: { retry?: () => void };

	constructor(
		private readonly host: WorkspaceHost,
		private readonly argv: readonly string[],
		private readonly ownedWorktrees: SessionWorktree[] = [],
	) {
		if (this.member) {
			process.on("message", this.#fromHost);
			process.once("disconnect", this.#disconnect);
		}
	}

	readonly #disconnect = () => process.kill(process.pid, "SIGHUP");
	readonly #fromHost = (message: unknown): void => {
		const msg = message as ToChat;
		if (msg?.kind === "slot-released") this.#releaseAck?.();
		else if (msg?.kind === "error") this.host.warning(msg.message);
		else if (msg?.kind === "list") {
			this.originalSlot = msg.original;
			this.starting = msg.starting;
			this.chats.set(msg.chats);
		} else if (msg?.kind === "focus") {
			// A parked chat inherits the active chat's choice. On first focus this child has
			// already been taking input, so its F3 choice is newer than the launch snapshot.
			if (this.#wake) this.host.woodsFolded.set(msg.woodsFolded);
			else if (this.host.woodsFolded.peek() !== msg.woodsFolded) this.woodsToggled();
			this.#focus(msg);
		}
	};
	#focus(msg: Focus): void {
		this.#awaitingFocus = false;
		if (msg.worktrees) this.ownedWorktrees.push(...msg.worktrees);
		this.#retainedScreen = msg.screen;
		if (msg.restore) this.host.showHome();
		else if (!msg.error) {
			// The receipt needs no dialog focus; select it before the first resumed paint.
			if (msg.jump && msg.jump.page !== "memory" && this.#wake) this.#afterWake = msg.jump;
			else this.host.showChat(msg.jump);
		}
		this.#wake?.();
		if (msg.restore) this.host.draft(msg.restore, false);
		if (msg.error) this.host.error(msg.error);
		if (msg.draft) {
			// The source owns recovery until the receiving session actually admits the request.
			this.#awaitingFocus = true;
			void this.#receiveDraft(msg.draft);
		}
	}

	async #receiveDraft(draft: WorkspaceDraft): Promise<void> {
		try {
			await this.host.draft(draft, true);
			if (!this.#disposed) process.send!({ kind: "draft-accepted" } satisfies ToHost);
		} catch {
			if (!this.#disposed)
				this.#park(screen => process.send!({ kind: "draft-declined", screen } satisfies ToHost), this.#disconnect);
		} finally {
			this.#awaitingFocus = false;
		}
	}

	/** The root keeps the terminal's F3 choice even if the active child later closes. */
	woodsToggled(): void {
		if (this.member) process.send!({ kind: "woods", folded: this.host.woodsFolded.peek() } satisfies ToHost);
	}

	update(chat: ChatSummary): void {
		if (this.#disposed) return;
		if (
			this.#here &&
			Object.keys(chat).every(k => this.#here![k as keyof ChatSummary] === chat[k as keyof ChatSummary]) &&
			Object.keys(this.#here).length === Object.keys(chat).length
		)
			return;
		this.#here = chat;
		if (this.member) process.send!({ kind: "state", chat } satisfies ToHost);
		else this.#broadcast();
	}

	#broadcast(): void {
		const chats = Array.from(this.#slots).flatMap(key => {
			const child = this.#children.get(key);
			const chat = key === ROOT && this.#here ? this.#here : child?.behind ? undefined : child?.job;
			return chat ? [chat] : [];
		});
		const starting = Array.from(this.#children.values()).flatMap(child => (child.behind ? [child.cwd] : []));
		this.starting = starting;
		this.chats.set(chats);
		for (const [key, child] of this.#children)
			if (child.job) child.send({ kind: "list", chats, starting, original: key === ROOT });
	}

	/** Returns immediately. Not one more input event is sent to the new owner until the old
	 * renderer has given the terminal back, including its trailing input drain. */
	go(to: ChatDestination): boolean {
		if (this.#disposed || this.#closingSlot || this.#switching || this.#awaitingFocus) {
			if (to.open?.draft) {
				this.host.draft(to.open.draft, false);
				this.host.error("Chat switch in progress. Your request was kept as a draft.");
			}
			return false;
		}
		if (to.id === this.#here?.id) {
			this.host.showChat(to.jump);
			return true;
		}
		this.#park(
			screen => {
				if (this.member) process.send!({ kind: "parked", to, screen } satisfies ToHost);
				else {
					this.#startRelay();
					this.#route(ROOT, to);
				}
			},
			error => {
				if (to.open?.draft) this.host.draft(to.open.draft, false);
				this.host.error(`Could not switch chats: ${String(error)}`);
			},
		);
		return true;
	}

	/** Start a chat without giving it the terminal. Works from a parked chat too: nothing changes hands. */
	openBehind(cwd: string): boolean {
		if (this.#disposed || this.#closingSlot) return false;
		if (this.member) process.send!({ kind: "open-behind", cwd } satisfies ToHost);
		else this.#spawnBehind(cwd);
		return true;
	}
	#spawnBehind(cwd: string): void {
		try {
			this.#spawn(this.#active, Bun.randomUUIDv7(), { cwd }, undefined, undefined, false, true);
		} catch (error) {
			this.#errorInFront(`Could not open chat: ${String(error)}`);
		}
	}
	#errorInFront(message: string): void {
		if (this.#active === ROOT && !this.#relayDone) this.host.warning(message);
		else this.#children.get(this.#active)?.send({ kind: "error", message });
	}
	/** In the new chat, once attached: wait like any parked chat until the user selects it. */
	parkIfBehind(): void {
		if (!startsBehind()) return;
		this.#awaitingFocus = false;
		this.#park(() => process.send!({ kind: "behind-ready" } satisfies ToHost), this.#disconnect);
	}

	/** Before a closing chat quits: the next chat takes the screen as it stands, and the rest happens out of sight. */
	async leave(): Promise<void> {
		if (!this.member || this.#disposed || this.#switching) return;
		const ack = Promise.withResolvers<void>();
		this.#releaseAck = ack.resolve;
		// Without a fullscreen frame to hand over it quits on the terminal, as a single chat does.
		this.#park(
			screen => process.send!({ kind: "closing", screen } satisfies ToHost),
			() => ack.resolve(),
		);
		await ack.promise;
	}

	#park(notify: (screen: RetainedScreen) => void, onError: (err: unknown) => void): void {
		this.#switching = true;
		void this.host
			.suspend(
				async screen => {
					if (!screen) throw new Error("Expected a fullscreen handoff");
					this.#retainedScreen = screen;
					const resume = Promise.withResolvers<void>();
					this.#wake = resume.resolve;
					try {
						notify(screen);
						await resume.promise;
					} finally {
						this.#wake = undefined;
						if (!this.member) this.#stopRelay();
					}
				},
				() => this.#retainedScreen,
			)
			.catch(onError)
			.finally(() => {
				this.#switching = false;
				const jump = this.#afterWake;
				this.#afterWake = undefined;
				if (jump && !this.#disposed) this.host.showChat(jump);
			});
	}

	readonly #input = (bytes: Buffer): void => {
		if (this.#recovery) {
			// A key used to recover is never forwarded to another chat's input/approval host.
			const key = bytes.toString().toLowerCase();
			if (key === "r") this.#recovery.retry?.();
			else if (key === "b") {
				this.#recovery = undefined;
				if (this.#worktreesBySlot.get(this.#active)?.length) {
					process.stdout.write("\r\nKept the closed chat’s worktrees; no replacement took ownership.\r\n");
				}
				this.#worktreesBySlot.delete(this.#active);
				this.#slots.delete(this.#active);
				this.#returnToChat();
			}
			return;
		}
		this.#children.get(this.#active)?.terminal.write(bytes);
	};
	readonly #resize = (): void => {
		this.#children.get(this.#active)?.terminal.resize(process.stdout.columns || 80, process.stdout.rows || 24);
	};
	readonly #hangup = (): void => {
		this.dispose();
		process.kill(process.pid, "SIGHUP");
	};
	#wasRaw = false;
	#startRelay(): void {
		this.#physical = new RelayScreen(); // The root just parked on the alternate screen.
		// fd 1 is the terminal again. Resizes while the driver guarded stdout updated
		// its private tty, not stdout's cached dimensions used to launch the child.
		const stdout = process.stdout as typeof process.stdout & { _refreshSize?(): void };
		stdout._refreshSize?.();
		this.#wasRaw = process.stdin.isRaw;
		process.stdin.setRawMode(true);
		this.#relaying = true;
		process.stdin.on("data", this.#input);
		process.stdin.once("end", this.#hangup);
		process.stdin.once("close", this.#hangup);
		process.stdout.on("resize", this.#resize);
		process.stdin.resume();
	}
	#stopRelay(): void {
		if (!this.#relaying) return;
		this.#relaying = false;
		process.stdin.off("data", this.#input);
		process.stdin.off("end", this.#hangup);
		process.stdin.off("close", this.#hangup);
		process.stdout.off("resize", this.#resize);
		process.stdin.pause();
		if (process.stdin.isTTY) process.stdin.setRawMode(this.#wasRaw);
	}

	#activate(key: string, message: Focus = { kind: "focus" }): void {
		message = { ...message, screen: this.#physical.alternate ? this.#retainedScreen : undefined };
		this.#active = key;
		if (key === ROOT && !this.#relayDone) this.#focus(message);
		else {
			this.#resize();
			this.#children.get(key)!.send({ ...message, woodsFolded: this.host.woodsFolded.peek() });
		}
	}
	#route(from: string, to: ChatDestination): void {
		if (from !== this.#active || this.#disposed) return;
		const existing =
			this.#here?.id === to.id ? ROOT : Array.from(this.#children).find(([, child]) => child.job?.id === to.id)?.[0];
		if (existing) return this.#activate(existing, { kind: "focus", jump: to.jump });
		if (!to.open) return this.#activate(from, { kind: "focus", error: "That chat is no longer open." });
		try {
			this.#spawn(from, to.id, to.open, to.jump);
		} catch (error) {
			this.#activate(from, {
				kind: "focus",
				restore: to.open.draft,
				error: `Could not open chat: ${String(error)}`,
			});
		}
	}

	/** Freeze navigation while the selected chat asks permission. No ownership changes until close succeeds. */
	async replaceHere(
		cwd: string,
		close: () => Promise<boolean | FreshCloseFailure>,
	): Promise<boolean | WorkspaceRestart> {
		if (this.#disposed || this.#closingSlot || this.#awaitingFocus || this.#switching || !this.#here) {
			this.host.error("This chat is not ready for replacement. Try /fresh again once the switch finishes.");
			return false;
		}
		this.#closingSlot = true;
		const previous = this.#here.id;
		try {
			const closed = await close();
			if (!closed) return false;
			const failure = closed === true ? undefined : closed;
			if (this.member) {
				// Wait for the terminal owner to take the slot before exiting this CLI. A late
				// exit/PTY write cannot evict or write over a replacement using the same key.
				const ack = Promise.withResolvers<void>();
				this.#releaseAck = ack.resolve;
				process.send!({ kind: "fresh", previous, cwd, failure, worktrees: this.ownedWorktrees } satisfies ToHost);
				await ack.promise;
				return true;
			}
			// The original process also owns the physical terminal and the other chats' IPC.
			// Retire its agent, NOT its workspace. It now only relays until the last chat exits.
			this.#here = undefined;
			this.#broadcast();
			const done = Promise.withResolvers<WorkspaceRestart | undefined>();
			this.#relayDone = restart => done.resolve(restart);
			this.#worktreesBySlot.set(ROOT, this.ownedWorktrees.splice(0));
			this.#startRelay();
			this.#takeReleasedSlot(ROOT, cwd, failure);
			return (await done.promise) ?? true;
		} finally {
			this.#closingSlot = false;
		}
	}

	/** A replacement original has a PTY, not the physical terminal or restart supervisor. */
	async restartViaOwner(target: WorkspaceRestart): Promise<void> {
		if (!this.member || !this.originalSlot || !this.#here) throw new Error("Not the original workspace slot");
		const ack = Promise.withResolvers<void>();
		this.#releaseAck = ack.resolve;
		process.send!({ kind: "restart", previous: this.#here.id, target } satisfies ToHost);
		await ack.promise;
	}

	#returnToChat(preferred?: string, focus: Focus = { kind: "focus" }): void {
		const key =
			preferred && this.#children.has(preferred)
				? preferred
				: !this.#relayDone || this.#children.has(ROOT)
					? ROOT
					: (Array.from(this.#children).find(([, child]) => !child.behind)?.[0] ??
						this.#children.keys().next().value);
		if (key === undefined) {
			if (focus.error) process.stdout.write(`\r\n${focus.error}\r\n`);
			this.#relayDone?.();
		} else if (this.#children.get(key)?.behind) {
			// It would park after this focus and never wake. behind-ready activates it instead.
			this.#active = key;
			process.stdout.write("\r\nWaiting for the new chat to start.\r\n");
		} else this.#activate(key, focus);
	}

	#takeReleasedSlot(key: string, cwd: string, failure: FreshCloseFailure | undefined): void {
		if (!failure) return this.#replaceSlot(key, cwd);
		this.#active = key;
		this.#retainedScreen = undefined;
		if (failure === "journal-failed") {
			this.#recovery = { retry: () => this.#replaceSlot(key, cwd, true) };
			process.stdout.write(
				"\r\nFinal journal save failed. This chat ended; its last changes may not be saved. No replacement started. [R] Start fresh here or [B]ack/exit.\r\n",
			);
		} else {
			this.#recovery = {};
			process.stdout.write("\r\nChat shutdown did not finish. No replacement started. [B]ack/exit.\r\n");
		}
	}
	#replaceSlot(key: string, cwd: string, journalFailed = false): void {
		this.#recovery = undefined;
		this.#retainedScreen = undefined; // old CLI handed back the PTY, not a retained renderer
		try {
			this.#spawn(key, Bun.randomUUIDv7(), { cwd }, undefined, key, journalFailed);
		} catch {
			this.#children.delete(key);
			this.#offerRetry(key, cwd, journalFailed);
		}
	}
	#offerRetry(key: string, cwd: string, journalFailed: boolean): void {
		this.#active = key;
		this.#recovery = { retry: () => this.#replaceSlot(key, cwd, journalFailed) };
		const history = journalFailed
			? "Final journal save failed; the last changes may not be saved."
			: "History is kept.";
		process.stdout.write(`\r\nFresh chat could not start. ${history} [R]etry here or [B]ack/exit.\r\n`);
	}

	#spawn(
		from: string,
		id: string,
		open: NonNullable<ChatDestination["open"]>,
		jump?: KioskJump,
		slot?: string,
		journalFailed = false,
		behind = false,
	): void {
		// A normal new chat gets another slot; /fresh reuses the exact old key.
		const key = slot ?? Bun.randomUUIDv7();
		const terminal: Bun.Terminal = new Bun.Terminal({
			cols: process.stdout.columns || 80,
			rows: process.stdout.rows || 24,
			name: process.env.TERM,
			data: (_, data) => {
				const child = this.#children.get(key);
				if (this.#active !== key || this.#disposed || child?.terminal !== terminal || child.behind) return;
				process.stdout.write(data);
				this.#physical.observe(data);
			},
		});
		const cmd = resolveCliEntryCmd();
		if (cmd.length > 1) cmd.splice(-1, 0, ...runtimeFlagsForRespawn(process.execArgv));
		cmd.push(
			"--profile",
			getActiveProfile() ?? "default",
			...this.argv,
			"--cwd",
			open.cwd,
			...(open.file ? ["--resume", open.file] : ["--session-id", id]),
		);
		const env = workerEnvFromParent({
			OMP_LAUNCH_CWD: open.cwd,
			TRAILCAM_WORKSPACE_CHILD: "1",
			TRAILCAM_WORKSPACE_SESSION_ID: id,
			TRAILCAM_WORKSPACE_WOODS_FOLDED: this.host.woodsFolded.peek() ? "1" : "0",
			TRAILCAM_WORKSPACE_SCREEN: this.#retainedScreen && !behind ? JSON.stringify(this.#retainedScreen) : "",
			TRAILCAM_WORKSPACE_BEHIND: behind ? "1" : "0",
			// Nothing answers terminal probes off screen, so an inherited TERM_PROGRAM=tern would pass for native.
			...(behind ? { PI_TUI_NATIVE: "0" } : {}),
			TRAILCAM_WORKSPACE_FRESH: slot ? "1" : "0",
		});
		try {
			const proc = Bun.spawn(cmd, {
				cwd: open.cwd,
				env,
				terminal,
				ipc: (raw: unknown) => {
					const child = this.#children.get(key);
					if (!child || child.terminal !== terminal || this.#disposed) return;
					const msg = raw as ToHost;
					if (msg?.kind === "fresh" && child.job?.id === msg.previous && !child.opening && key === this.#active) {
						child.send({ kind: "slot-released" });
						// The departing member no longer owns input, even if B is pressed before its process exits.
						this.#children.delete(key);
						this.#worktreesBySlot.set(key, msg.worktrees);
						this.#broadcast();
						this.#takeReleasedSlot(key, msg.cwd, msg.failure);
					} else if (
						msg?.kind === "restart" &&
						this.#relayDone &&
						key === ROOT &&
						this.#active === key &&
						!child.opening &&
						child.job?.id === msg.previous
					) {
						child.restart = msg.target;
						child.send({ kind: "slot-released" });
					} else if (msg?.kind === "state") {
						const opening = child.opening;
						if ((opening || child.behind) && msg.chat.id !== id) {
							child.stop();
							return;
						}
						const first = child.job === undefined;
						child.job = msg.chat;
						this.#broadcast();
						if (first && opening) {
							if (!opening.draft) child.opening = undefined;
							const worktrees = this.#worktreesBySlot.get(key);
							this.#worktreesBySlot.delete(key);
							this.#activate(key, { kind: "focus", draft: opening.draft, jump: opening.jump, worktrees });
						}
					} else if (msg?.kind === "open-behind") this.#spawnBehind(msg.cwd);
					else if (msg?.kind === "behind-ready" && child.behind) {
						clearTimeout(child.behind);
						child.behind = undefined;
						this.#broadcast();
						if (this.#active === key) this.#activate(key);
					} else if (msg?.kind === "draft-accepted" && child.job) child.opening = undefined;
					else if (msg?.kind === "draft-declined" && child.job && child.opening?.draft) {
						this.#retainedScreen = msg.screen;
						const { from, draft } = child.opening;
						child.opening = undefined;
						this.#returnToChat(from, {
							kind: "focus",
							restore: draft,
							error: "The new chat could not accept this request. Your draft is back on Home.",
						});
					} else if (msg?.kind === "woods" && key === this.#active) this.host.woodsFolded.set(msg.folded);
					else if (msg?.kind === "parked" && child.job && !child.opening && key === this.#active) {
						this.#retainedScreen = msg.screen;
						this.#route(key, msg.to);
					} else if (msg?.kind === "closing") {
						const next =
							!this.#relayDone || Array.from(this.#children).some(([other, c]) => other !== key && !c.behind);
						// The last chat keeps the terminal, so its goodbye stays readable. Always answer: it waits to quit.
						if (next && child.job && !child.opening && key === this.#active) {
							this.#retainedScreen = msg.screen;
							this.#children.delete(key);
							this.#slots.delete(key);
							this.#broadcast();
							this.#returnToChat();
						}
						child.send({ kind: "slot-released" });
					} else if (
						msg?.kind === "launch-error" &&
						(child.opening || child.behind) &&
						Object.hasOwn(LAUNCH_ERRORS, msg.reason)
					)
						child.error = LAUNCH_ERRORS[msg.reason];
				},
			});
			const child: Child = {
				cwd: open.cwd,
				terminal,
				opening: behind ? undefined : { from, draft: open.draft, jump },
				send: msg => {
					if (proc.exitCode === null) {
						try {
							proc.send(msg);
						} catch {
							/* Exited between the check and the send; the exit handler returns the terminal. */
						}
					}
				},
				stop: () => proc.kill("SIGHUP"),
			};
			this.#slots.add(key);
			this.#children.set(key, child);
			if (behind) {
				child.behind = setTimeout(() => {
					child.error = "The new chat did not start in the background. Press Shift+F5 to open one and see why.";
					child.stop();
				}, BEHIND_START_MS);
				this.#broadcast();
			} else this.#active = key;
			void proc.exited.then(code => {
				terminal.close();
				clearTimeout(child.behind);
				if (this.#children.get(key) !== child) return;
				this.#children.delete(key);
				if (!slot || !child.opening) this.#slots.delete(key);
				if (this.#disposed) return;
				if (child.restart && code === 0) return this.#relayDone?.(child.restart);
				this.#broadcast();
				if (child.behind && this.#active !== key)
					return this.#errorInFront(child.error ?? `The new chat closed before it was ready (exit ${code}).`);
				if (this.#active !== key || this.#recovery) return;
				if (slot && child.opening) return this.#offerRetry(key, open.cwd, journalFailed);
				const back = child.opening?.from;
				this.#returnToChat(back, {
					kind: "focus",
					restore: child.opening?.draft,
					...(child.opening || child.behind || code !== 0
						? {
								error:
									child.error ??
									`Chat closed${child.opening || child.behind ? " before it was ready" : ""} (exit ${code}).`,
							}
						: {}),
				});
			});
		} catch (error) {
			terminal.close();
			throw error;
		}
	}

	get otherCount(): number {
		return this.member ? 0 : this.#children.size;
	}
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stopRelay();
		process.off("message", this.#fromHost);
		process.off("disconnect", this.#disconnect);
		for (const child of this.#children.values()) child.stop();
	}
}
