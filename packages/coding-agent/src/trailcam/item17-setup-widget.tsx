/** @jsxImportSource @thesiclab/trailcam-tui */
/** Item 17 setup above the input. The chat keeps working: the panel has the keys only after Shift+F6. */
import { type JSXNode, type KeyEvent, signal, type UiNode, untrack } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { withPrivateDialog } from "../modes/controllers/private-dialog";
import type { InteractiveModeContext } from "../modes/types";
import { runItem17Steps } from "./item17-install";
import { type SetupChoice, type SetupState, setupLogNotice, setupNotice, setupStep } from "./item17-setup-steps";

const KEY = "item17";
const POLL_MS = 1000;
const MAX_WIDTH = 90;
const ADDRESS = /^Item 17 setup steps: (http:\/\/127\.0\.0\.1:\d+)(\/s\/[\w-]+\/)$/;

type SetupContext = Pick<
	InteractiveModeContext,
	"addGlobalKeyHandler" | "getToolUIContext" | "hud" | "session" | "shell" | "showWarning" | "suspend"
>;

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
	#busy = false;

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
			if (this.#stop.signal.aborted || this.over) return;
			this.#show(
				at("error", {
					text: polling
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
			if (response.ok) this.#show((await response.json()) as SetupState);
		} catch {
			// The end of the installer itself says that setup is over.
		}
	}

	async #poll(): Promise<void> {
		while (!this.#stop.signal.aborted && !this.over) {
			await this.#refresh();
			await Bun.sleep(POLL_MS);
		}
	}

	#show(next: SetupState): void {
		const { seq, screen } = this.state.peek();
		// Setup counts up once more when it closes; that is not a new step.
		const opened = next.screen !== screen || (next.seq !== seq && !next.final);
		if (!opened && next.seq === seq && next.log.length === this.state.peek().log.length) return;
		this.state.set(next);
		if (!opened) return;
		this.#tell(setupNotice(next, this.#pressed));
		this.#pressed = undefined;
	}

	#tell(content: string): void {
		void this.#ctx.session
			.sendCustomMessage(
				{ customType: "item17-setup", content, display: false, attribution: "agent" },
				{ deliverAs: "aside" },
			)
			.catch(() => this.#ctx.showWarning("The agent did not get this setup step. Setup itself goes on."));
	}

	async press({ id, label }: SetupChoice): Promise<void> {
		if (this.#busy) return;
		const state = this.state.peek();
		if (id === "close") return closeItem17Setup(this.#ctx);
		if (id === "log") return this.#tell(setupLogNotice(state));
		this.#busy = true;
		try {
			const fields = state.screen === "phone" && id === "yes" ? await this.#phoneFields(state) : {};
			if (!fields) return;
			const send = async () => {
				const response = await this.#request("answer", { seq: state.seq, choice: id, fields });
				if (response.ok) this.#pressed = label;
			};
			if (state.screen === "password" && id === "yes") {
				// sudo asks on the terminal, so Trailcam stops drawing before it answers.
				await this.#ctx.suspend(async () => {
					process.stdout.write("\nItem 17 setup asks for your password. Nothing shows while you type.\n\n");
					await send();
					await this.#passwordTyped(state.seq);
				});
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
		while (!this.#stop.signal.aborted && !this.over) {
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
		shell.focus(untrack(shell.focused) === this.#buttons ? null : this.#buttons);
		return true;
	}

	view(): JSXNode {
		const { shell } = this.#ctx;
		const buttons = (): JSXNode => {
			// A new step gets new buttons, so a second Enter never presses one the user has not seen.
			const state = this.state();
			const { choices } = setupStep(state);
			const held = untrack(shell.focused) === this.#buttons && this.#buttons !== undefined;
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
						<button key={id} text={label} variant={primary ? "primary" : undefined} actions={{ click: id }} />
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
