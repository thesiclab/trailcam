/** The steps of Item 17 setup, as `item17 install --no-browser` serves them (its docs/install-contract.md). */
import * as prompt from "@thesiclab/trailcam-utils/prompt";
import stepPrompt from "../prompts/system/item17-setup-step.md" with { type: "text" };
import { plain } from "./item17-home";

export interface SetupState {
	readonly seq: number;
	readonly screen: string;
	readonly data: Readonly<Record<string, unknown>>;
	readonly log: readonly string[];
	readonly final: boolean;
	readonly notice?: string;
}

export interface SetupChoice {
	/** What setup gets, or what the panel does itself: `log` shows the agent the log, `close` closes the panel. */
	readonly id: string;
	readonly label: string;
	readonly primary?: boolean;
}

export interface SetupStep {
	/** 1 to 5; absent outside the usual order. */
	readonly step?: number;
	readonly title: string;
	readonly text: readonly string[];
	readonly choices: readonly SetupChoice[];
	/** Facts for the agent. Only fixed words, counts and yes/no: never a path, a name, an address or a log line. */
	readonly facts?: readonly string[];
}

const LOG_LINES = 60;
const KINDS: Readonly<Record<string, string>> = {
	environment: "service key",
	"app-credential": "app login",
	"cloud-credential": "cloud login",
	"ssh-private-key": "SSH key",
	"private-key": "private key",
};
const WORK: Readonly<Record<string, string>> = {
	install: "Setting up Item 17",
	refresh: "Updating Item 17",
	rollback: "Undoing the partial setup",
	phone: "Turning on the phone page",
};

const yes = (label: string): SetupChoice => ({ id: "yes", label, primary: true });
const no = (label = "Not now"): SetupChoice => ({ id: "no", label });
const again: SetupChoice = { id: "again", label: "Try again", primary: true };
const showLog: SetupChoice = { id: "log", label: "Show the agent the log" };
const close: SetupChoice = { id: "close", label: "Close" };

const records = (value: unknown): readonly Readonly<Record<string, unknown>>[] =>
	Array.isArray(value) ? value.filter(item => item !== null && typeof item === "object") : [];
const keysLeft = (count: number): string =>
	count === 1 ? "1 key is left in plain files." : `${count} keys are left in plain files.`;
const text = (value: unknown): string => (typeof value === "string" ? plain(value) : "");

/** `the last thing setup reported`, for a step that runs. */
const progress = (log: readonly string[]): string[] => {
	const last = log.findLast(line => line.startsWith("==> "));
	return last ? [plain(last.slice(4))] : [];
};

export function setupStep({ screen, data, log, final, notice }: SetupState): SetupStep {
	const what = text(data.what);
	switch (screen) {
		case "loading":
			return { title: "Starting setup", text: ["Getting the Item 17 installer."], choices: [] };
		case "welcome":
			return {
				step: 1,
				title: "Set up Item 17 on this computer",
				text: [
					"Item 17 keeps your keys and passwords away from your agents. They can still use those services, one request at a time, and risky actions wait for your yes.",
					"Nothing changes until you press Set up in step 2.",
					...(notice ? [plain(notice)] : []),
				],
				choices: [yes("Start"), no()],
			};
		case "check": {
			const items = records(data.items);
			const ready = data.ready === true;
			return {
				step: 1,
				title: ready ? "This computer is ready" : "Something is in the way",
				text: items.flatMap(({ ok, label, sub }) => [
					`${ok === true ? "✓" : "✗"} ${text(label)}`,
					...(sub ? [`  ${text(sub)}`] : []),
				]),
				choices: [
					...(ready ? [yes("Continue")] : []),
					{ id: "again", label: "Check again", primary: !ready },
					no("Stop"),
				],
				facts: [`${items.filter(({ ok }) => ok === true).length} of ${items.length} checks passed.`],
			};
		}
		case "plan":
			return {
				step: 2,
				title: "What setup will change",
				text: [
					"• Save a way to undo everything, before anything else",
					"• Install Item 17 and start its background services",
					"• Run one test to prove agents cannot reach keys directly",
					"A new Item 17 has no access to any service yet. Your computer asks for your password next.",
				],
				choices: [no(), yes("Set up")],
			};
		case "refresh":
			return {
				step: 2,
				title: "Update Item 17 on this computer",
				text: [
					`This computer runs Item 17 ${text(data.version)}. Setup saves an undo, updates it, restarts its services and runs one test. Doors, keys and settings stay.`,
					"Your computer asks for your password next.",
				],
				choices: [no(), yes("Update")],
			};
		case "password":
			return {
				step: what === "phone" ? 4 : 2,
				title: "Your password, in the terminal",
				text: [
					"Trailcam steps aside so your computer can ask for your password, then comes back. Trailcam and the agent never see it.",
				],
				choices: [yes("Type my password"), no("Stop")],
			};
		case "password-elsewhere":
			return {
				step: what === "phone" ? 4 : 2,
				title: "This chat can't ask for your password",
				text: [
					"It has no terminal of its own, so your password could show on screen. Press Stop, then run in a new terminal window:",
					"  trailcam item17 install",
				],
				choices: [no("Stop")],
			};
		case "working":
			return {
				step: what === "phone" ? 4 : 2,
				title: WORK[what] ?? "Working",
				text: [
					...(data.pkexec === true && !log.some(line => line.startsWith("==> "))
						? [
								"Your computer asks for your password in its own window. If you can't see it, look behind this one.",
							]
						: ["This takes a minute or two."]),
					...progress(log),
				],
				choices: [],
			};
		case "tested":
			return {
				step: 2,
				title: "Item 17 is installed and its test passed",
				text: ["The undo is saved, the services run, and agents cannot reach keys directly."],
				choices: [yes("Continue")],
			};
		case "connect":
			return {
				title: "Connect Trailcam to Item 17",
				text: ["Item 17 is already on this computer. No services or keys change, and no password is needed."],
				choices: [yes("Connect"), no()],
			};
		case "resume":
			return {
				step: 3,
				title: "Setup didn't finish last time",
				text: ["Item 17 is installed and its test passed. Two steps are left. No password is needed for them."],
				choices: [yes("Finish setup"), no("Later")],
			};
		case "keys": {
			const findings = records(data.findings);
			const counts = new Map<string, number>();
			for (const { type } of findings) {
				const kind = (typeof type === "string" && KINDS[type]) || "other key";
				counts.set(kind, (counts.get(kind) ?? 0) + 1);
			}
			return {
				step: 3,
				title: "Keys saved in plain files",
				text: [
					"An agent could read these. Setup shows where they are, never what they are.",
					...findings.map(
						({ path, line, type }) =>
							`• ${text(path)}${typeof line === "number" ? `:${line}` : ""}  ${(typeof type === "string" && KINDS[type]) || "other key"}`,
					),
				],
				choices: [
					{ id: "leave", label: "Leave them for now", primary: true },
					{ id: "terminal", label: "How to move them" },
				],
				facts: [
					`${findings.length} found: ${[...counts].map(([kind, count]) => `${count} × ${kind}`).join(", ")}.`,
					"The user sees where they are. You do not: do not ask for the places and do not look for them.",
				],
			};
		}
		case "keys-terminal":
			return {
				step: 3,
				title: "Move keys in a terminal",
				text: [
					"After setup, open a terminal, run this command and follow its questions. You need a door for each service.",
					"  item17 secure",
				],
				choices: [
					{ id: "next", label: "Continue setup", primary: true },
					{ id: "back", label: "Go back" },
				],
			};
		case "phone":
			return {
				step: 4,
				title: "Approve from your phone, later",
				text: [
					"Optional. A new Item 17 has no doors yet, so nothing waits for an approval today.",
					data.tailscale === true
						? "Turning on the phone page asks for a secure web name, a private address and your password."
						: "The phone page works through Tailscale, which isn't on this computer. You can add it later with item17 approve-phone.",
				],
				choices: [
					{ id: "no", label: "Skip for now", primary: true },
					...(data.tailscale === true ? [{ id: "yes", label: "Turn on the phone page" }] : []),
				],
				facts: [`Tailscale is ${data.tailscale === true ? "" : "not "}on this computer.`],
			};
		case "done": {
			const keys = typeof data.keys === "number" ? data.keys : undefined;
			return {
				step: 5,
				title: "Item 17 is set up",
				text: [
					data.phone === true
						? "The phone page is on. Enrol your phone with: item17 approvals enroll LABEL"
						: "The phone page is off. You can add it later with item17 approve-phone.",
					keys === undefined
						? "Keys have not been checked."
						: keys
							? `${keysLeft(keys)} To move ${keys === 1 ? "it" : "them"}: item17 secure`
							: "No keys were found in plain files.",
					`Undo records: ${text(data.undo)}`,
				],
				choices: [{ ...close, primary: true }],
				facts: [
					`The phone page is ${data.phone === true ? "on" : "off"}.`,
					keys === undefined ? "Keys have not been checked." : keysLeft(keys),
				],
			};
		}
		case "no-admin":
			return {
				step: 2,
				title: "This needs an administrator's password",
				text: [
					"Nothing was changed. The password window was closed, your account is not an administrator, or the password was not accepted.",
				],
				choices: [again, no("Stop")],
			};
		case "failed":
			return {
				step: 2,
				title: "That step didn't work, so setup undid its changes",
				text: ["Your computer is as it was before this step.", ...log.slice(-6).map(plain)],
				// After Stop setup ends on this same step, and nobody is left to answer.
				choices: final ? [{ ...close, primary: true }, showLog] : [again, showLog, no("Stop")],
			};
		case "half-done":
			return {
				step: 2,
				title: "Setup stopped partway through installing",
				text: [
					"Installing again on top would be unsafe, so setup first undoes the part that is there, with the undo it saved. That asks for your password.",
				],
				choices: [no(), yes("Undo the partial setup")],
			};
		case "undone":
			return {
				step: 2,
				title: "The partial setup was undone",
				text: ["Your computer is as it was before setup started."],
				choices: [yes("Start again"), no()],
			};
		case "stopped":
			return {
				title: "Setup stopped where you asked",
				text: ["Nothing more was changed. To start again: /item17 install"],
				choices: [close],
			};
		case "unsupported":
			return {
				title: "Item 17 can't run on this computer",
				text: ["It runs on 64-bit Intel or AMD Linux with systemd only. Nothing was changed."],
				choices: [close],
			};
		case "error":
			return {
				title: "Setup stopped",
				text: [
					text(data.text),
					data.unfinished === true
						? "An install that had started may still be finishing. Wait a minute, then type /item17 install to go on."
						: "Nothing more was changed. To try again: /item17 install",
				],
				choices: log.length ? [close, showLog] : [close],
			};
		default:
			// A newer Item 17 may have a step this Trailcam does not know. Never guess what its answers do.
			return {
				title: "This step needs the terminal",
				text: ["This Trailcam doesn't know this step. Close this and run in a terminal: trailcam item17 install"],
				choices: [close],
			};
	}
}

/** What the agent is told when a step opens. `pressed` is the button that led here. */
export function setupNotice(state: SetupState, pressed?: string): string {
	const { step, title, choices, facts = [] } = setupStep(state);
	return prompt.render(stepPrompt, { step, title, facts, pressed, buttons: choices.map(({ label }) => label) }).trim();
}

/** The log, once the user chose to show it. */
export function setupLogNotice({ log }: SetupState): string {
	return prompt.render(stepPrompt, { log: log.slice(-LOG_LINES).map(plain).join("\n") }).trim();
}
