/** @jsxImportSource @thesiclab/trailcam-tui */
/** Item 17 setup above the input. The chat keeps working: the panel has the keys only after Shift+F6. */
import { type JSXNode, type KeyEvent, signal, type UiNode, untrack } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { withPrivateDialog } from "../modes/controllers/private-dialog";
import { isWorkspaceMember } from "../modes/interactive/workspace-screen";
import type { InteractiveModeContext } from "../modes/types";
import { runItem17Steps } from "./item17-install";
import { type SetupChoice, type SetupState, setupLogNotice, setupNotice, setupStep } from "./item17-setup-steps";

const KEY = "item17";
const POLL_MS = 1000;
/**
 * How long a held or doubled Enter or click does not count for what came on screen meanwhile. Longer than a keyboard
 * waits before it repeats a held key.
 */
const QUIET_MS = 800;
const MAX_WIDTH = 90;
const ADDRESS = /^Item 17 setup steps: (http:\/\/127\.0\.0\.1:\d+)(\/s\/[\w-]+\/)$/;

type SetupContext = Pick<
	InteractiveModeContext,
	| "addGlobalKeyHandler"
	| "getToolUIContext"
	| "hud"
	| "interceptInput"
	| "session"
	| "shell"
	| "showWarning"
	| "suspend"
>;

/** Setup's endings. Setup marks them final just after it shows them. */
const ENDINGS = new Set(["done", "stopped", "unsupported", "error"]);

/**
 * After a button press, swallow an Enter that is still held or doubled: it would press the next button or, once the
 * keys are back in the chat, send the draft. Anything else typed in the chat ends this.
 */
function quiet(ctx: SetupContext, onButtons: () => boolean): void {
	let until = Date.now() + QUIET_MS;
	const off = ctx.interceptInput(event => {
		if (event.type !== "paste" && (event.type !== "key" || event.key.kind === "release")) return false;
		const id = event.type === "key" ? event.key.id : undefined;
		const again = id === "enter" || (id === "space" && onButtons());
		if (again && Date.now() < until) {
			until = Date.now() + QUIET_MS;
			return true;
		}
		if (again || !onButtons()) off();
		return false;
	});
}

/** Ctrl+C in the handed-over terminal is for the password prompt there. Here it would end the whole chat. */
async function withoutInterrupt<T>(run: () => Promise<T>): Promise<T> {
	const ignore = () => {};
	const handlers = process.listeners("SIGINT") as NodeJS.SignalsListener[];
	process.on("SIGINT", ignore);
	for (const handler of handlers) process.off("SIGINT", handler);
	try {
		return await run();
	} finally {
		for (const handler of handlers) process.on("SIGINT", handler);
		process.off("SIGINT", ignore);
	}
}

const at = (screen: string, data: SetupState["data"] = {}): SetupState => ({
	seq: -1,
	screen,
	data,
	log: [],
	final: screen !== "loading",
});

class Item17Setup {
	readonly state = signal<SetupState>(at("loading"));
	readonly #ctx: SetupContext;
	readonly #stop = new AbortController();
	readonly #offKeys: () => void;
	/** Where the steps are served. Whoever has it can answer them, so it is never shown, logged or sent. */
	#page: { origin: string; path: string } | undefined;
	#buttons: UiNode | undefined;
	#pressed: string | undefined;
	/** When the buttons on screen came there. */
	#shownAt = 0;
	/** The step whose log the agent already got. */
	#logged: number | undefined;
	#busy = false;
	/** The step that was answered: its buttons stay, but press nothing. */
	readonly #answered = signal<number | undefined>(undefined);
	/** Setup's last step. It shows once the installer has ended: until then it still saves the item17 command. */
	#last: SetupState | undefined;
	#exited = false;

	constructor(ctx: SetupContext) {
		this.#ctx = ctx;
		this.#offKeys = ctx.addGlobalKeyHandler(key => this.#key(key));
		ctx.session.addDisposer(() => this.end());
		void this.#run();
	}

	get over(): boolean {
		return this.state.peek().final;
	}

	end(): void {
		this.#stop.abort();
		this.#offKeys();
	}

	async #run(): Promise<void> {
		let polling: Promise<void> | undefined;
		try {
			const code = await runItem17Steps(line => {
				const found = ADDRESS.exec(line);
				if (!found || polling) return;
				this.#page = { origin: found[1]!, path: found[2]! };
				polling = this.#poll();
			}, this.#stop.signal);
			this.#exited = true;
			await polling;
			if (this.#stop.signal.aborted) return;
			const last = this.#last;
			if (last && (last.screen !== "done" || code === 0)) return this.#show(last);
			this.#show(
				at("error", {
					unfinished: polling !== undefined && !last,
					text: last
						? "Item 17 is installed, but its item17 command could not be saved."
						: polling
							? "Setup ended before it was finished."
							: code === 2
								? "This Item 17 release can't show its setup here. Run in a terminal: trailcam item17 install"
								: "Item 17 setup could not start.",
				}),
			);
		} catch (error) {
			if (!this.#stop.signal.aborted)
				this.#show(
					at("error", { text: error instanceof Error ? error.message : "Item 17 setup could not start." }),
				);
		}
	}

	async #request(name: string, body?: object): Promise<Response> {
		const { origin, path } = this.#page!;
		return fetch(`${origin}${path}${name}`, {
			...(body && {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify(body),
			}),
			// A configured proxy would otherwise get the address, and with it the right to answer.
			proxy: false,
			redirect: "error",
			signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(5000)]),
		});
	}

	async #refresh(): Promise<void> {
		try {
			const response = await this.#request("state");
			if (!response.ok) return;
			const next = (await response.json()) as SetupState;
			if (next.final) this.#last = next;
			else if (!ENDINGS.has(next.screen)) this.#show(next);
		} catch {
			// The end of the installer itself says that setup is over.
		}
	}

	async #poll(): Promise<void> {
		while (!this.#stop.signal.aborted && !this.#exited && !this.#last) {
			await this.#refresh();
			await Bun.sleep(POLL_MS);
		}
	}

	#show(next: SetupState): void {
		// sudo asks on the terminal of the first chat, which also reads the keys for this one.
		if (next.screen === "password" && isWorkspaceMember()) next = { ...next, screen: "password-elsewhere" };
		const { seq, screen } = this.state.peek();
		// Setup counts up once more when it closes; that is not a new step.
		const opened = next.screen !== screen || (next.seq !== seq && !next.final);
		if (!opened && next.seq === seq && next.log.length === this.state.peek().log.length) return;
		if (next.seq !== seq) this.#shownAt = Date.now();
		this.state.set(next);
		if (!opened) return;
		this.#tell(setupNotice(next, this.#pressed));
		this.#pressed = undefined;
	}

	readonly #onButtons = (): boolean =>
		this.#buttons !== undefined && untrack(this.#ctx.shell.focused) === this.#buttons;

	#tell(content: string): void {
		void this.#ctx.session
			.sendCustomMessage(
				{ customType: "item17-setup", content, display: false, attribution: "agent" },
				{ deliverAs: "aside" },
			)
			.catch(() => this.#ctx.showWarning("The agent did not get this setup step. Setup itself goes on."));
	}

	async press({ id, label }: SetupChoice): Promise<void> {
		const state = this.state.peek();
		if (this.#busy || this.#answered.peek() === state.seq) return;
		// Also after a press that does not count: the same key may still be held.
		if (this.#onButtons()) quiet(this.#ctx, this.#onButtons);
		if (Date.now() - this.#shownAt < QUIET_MS) return;
		if (id === "close") return closeItem17Setup(this.#ctx);
		if (id === "log") {
			if (this.#logged !== state.seq) this.#tell(setupLogNotice(state));
			this.#logged = state.seq;
			return;
		}
		this.#busy = true;
		try {
			const fields = state.screen === "phone" && id === "yes" ? await this.#phoneFields(state) : {};
			if (!fields) return;
			const send = async () => {
				const response = await this.#request("answer", { seq: state.seq, choice: id, fields });
				if (!response.ok) return;
				this.#pressed = label;
				this.#answered.set(state.seq);
			};
			if (state.screen === "password" && id === "yes") {
				// What is typed after the prompt is meant for the chat, not for a button.
				this.#ctx.shell.focus(null);
				// sudo asks on the terminal, so Trailcam stops drawing before it answers.
				await withoutInterrupt(() =>
					this.#ctx.suspend(async () => {
						process.stdout.write("\nItem 17 setup asks for your password. Nothing shows while you type.\n\n");
						await send();
						await this.#passwordTyped(state.seq);
					}),
				);
			} else await send();
			await this.#refresh();
		} catch {
			this.#ctx.showWarning("Item 17 setup did not get that answer. Press the button again.");
		} finally {
			this.#busy = false;
		}
	}

	/** Root has started, or setup went on without it. */
	async #passwordTyped(asked: number): Promise<void> {
		while (!this.#stop.signal.aborted && !this.#last && !this.over) {
			const { seq, screen, log } = this.state.peek();
			if (seq !== asked && (screen !== "working" || log.some(line => line.startsWith("==> ")))) return;
			await Bun.sleep(200);
		}
	}

	async #phoneFields({ data }: SetupState): Promise<Record<string, string> | undefined> {
		const input = (name: string, label: string) =>
			`<label>${label}<input name="${name}" value="${Bun.escapeHTML(String(data[name] ?? ""))}"></label>`;
		const answer = await withPrivateDialog(async () =>
			this.#ctx
				.getToolUIContext()
				?.formDialog?.(
					`<form><fieldset><legend>Phone page</legend>${input("hostname", "Secure web name")}${input("listen", "Private address")}</fieldset></form>`,
				),
		);
		if (!answer) return undefined;
		const { hostname, listen } = answer.data;
		return { hostname: String(hostname ?? "").trim(), listen: String(listen ?? "").trim() };
	}

	/** Shift+F6 goes to the buttons and back to the chat. */
	#key(key: KeyEvent): boolean {
		if (key.kind === "release" || key.id !== "shift+f6" || !this.#buttons || this.#buttons.disposed) return false;
		const { shell } = this.#ctx;
		shell.focus(this.#onButtons() ? null : this.#buttons);
		return true;
	}

	view(): JSXNode {
		const { shell } = this.#ctx;
		const buttons = (): JSXNode => {
			// A new step gets new buttons, so a second Enter never presses one the user has not seen.
			const state = this.state();
			const { choices } = setupStep(state);
			const answered = this.#answered() === state.seq;
			const held = this.#onButtons();
			this.#buttons = undefined;
			if (!choices.length) {
				if (held) queueMicrotask(() => shell.focus(null));
				return undefined;
			}
			return (
				<buttons
					ref={node => {
						this.#buttons = node;
						if (held) queueMicrotask(() => !node.disposed && shell.focus(node));
					}}
					onKey={key => {
						if (key.kind === "release" || key.id !== "escape") return false;
						shell.focus(null);
						return true;
					}}
					onAction={act => {
						const choice = choices.find(({ id }) => id === act);
						if (choice) void this.press(choice);
					}}
				>
					{choices.map(({ id, label, primary }) => (
						<button
							key={id}
							text={label}
							variant={primary ? "primary" : undefined}
							disabled={answered || undefined}
							actions={{ click: id }}
						/>
					))}
				</buttons>
			);
		};
		return (
			<col>
				<canvas paint={width => this.#rows(width)} />
				{buttons}
			</col>
		);
	}

	#rows(width: number): string[] {
		const theme = currentTheme();
		const inner = Math.max(1, Math.min(width - 2, MAX_WIDTH));
		const { step, title, text, choices } = setupStep(this.state());
		const muted = (row: string) => theme.fg("muted", row);
		const rows = text.flatMap(line => wrap(line, inner));
		// Half the screen at most; the title, the hint and the buttons always stay.
		const room = Math.max(3, Math.floor(this.#ctx.shell.size().rows / 2) - 5);
		const shown =
			rows.length > room ? [...rows.slice(0, room - 1), muted(`and ${rows.length - room + 1} more rows`)] : rows;
		return [
			theme.fg("borderMuted", "─".repeat(width)),
			` ${truncate(`${theme.style("strong", `Item 17 setup · ${title}`)}${step ? muted(`  step ${step} of 5`) : ""}`, inner)}`,
			...shown.map(row => ` ${truncate(row, inner)}`),
			...(choices.length
				? [
						` ${truncate(muted("Shift+F6 goes to the buttons, Enter presses one, Esc goes back to the chat"), inner)}`,
					]
				: []),
		];
	}
}

let running: Item17Setup | undefined;

/** Open the setup panel, or show the one that runs. */
export function showItem17Setup(ctx: SetupContext): void {
	if (!running || running.over) {
		running?.end();
		running = new Item17Setup(ctx);
	}
	const setup = running;
	ctx.hud.widgets.set(KEY, () => setup.view());
}

function closeItem17Setup(ctx: SetupContext): void {
	running?.end();
	running = undefined;
	ctx.hud.widgets.set(KEY, undefined);
	ctx.shell.focus(null);
}
