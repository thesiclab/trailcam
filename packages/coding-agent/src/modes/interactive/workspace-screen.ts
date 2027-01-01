import type { RetainedScreen } from "@thesiclab/trailcam-tui/driver/contract";

export const isWorkspaceMember = (): boolean =>
	process.env.TRAILCAM_WORKSPACE_CHILD === "1" && typeof process.send === "function";

/** Normal CLI startup in a slot whose previous owner has already shut down. */
export const isFreshWorkspaceMember = (): boolean =>
	isWorkspaceMember() && process.env.TRAILCAM_WORKSPACE_FRESH === "1";

/** A chat the agent opened: it starts parked, and draws only once the user selects it. */
export const startsBehind = (): boolean => isWorkspaceMember() && process.env.TRAILCAM_WORKSPACE_BEHIND === "1";

/** Private launch data from the workspace owner; never adopt an inherited shell environment alone. */
export function initialWorkspaceScreen(): RetainedScreen | undefined {
	const screen = process.env.TRAILCAM_WORKSPACE_SCREEN;
	return isWorkspaceMember() && screen ? (JSON.parse(screen) as RetainedScreen) : undefined;
}

/** Observe DEC screen switches on the physical output stream. Never delay or change forwarded bytes.
 * Retain only parser state across reads, including inside large OSC/DCS/image payloads. */
export class RelayScreen {
	alternate = true;
	#state: "text" | "esc" | "csi" | "string" | "terminator" = "text";
	#bellEndsString = false;
	#private = false;
	#mode = 0;
	#switch = false;

	observe(bytes: Uint8Array): void {
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i]!;
			if (this.#state === "string" || this.#state === "terminator") {
				if (
					(byte === 7 && this.#bellEndsString) ||
					byte === 24 ||
					byte === 26 ||
					(this.#state === "terminator" && byte === 92)
				)
					this.#state = "text";
				else this.#state = byte === 27 && this.#state !== "terminator" ? "terminator" : "string";
			} else if (byte === 27) this.#state = "esc";
			else if (this.#state === "esc") {
				if (byte === 91) {
					this.#state = "csi";
					this.#private = false;
					this.#switch = false;
					this.#mode = 0;
				} else if (byte === 93 || byte === 80 || byte === 95 || byte === 94 || byte === 88) {
					this.#state = "string";
					this.#bellEndsString = byte === 93; // OSC also accepts BEL instead of ST.
				} else {
					if (byte === 99) this.alternate = false; // RIS
					this.#state = "text";
				}
			} else if (this.#state === "csi") {
				if (byte === 63) this.#private = true;
				else if (byte >= 48 && byte <= 57) this.#mode = this.#mode * 10 + byte - 48;
				else {
					this.#switch ||= this.#mode === 47 || this.#mode === 1047 || this.#mode === 1049;
					this.#mode = 0;
					if (byte !== 59) {
						if (this.#private && this.#switch && (byte === 104 || byte === 108)) this.alternate = byte === 104;
						this.#state = "text";
					}
				}
			}
		}
	}
}
