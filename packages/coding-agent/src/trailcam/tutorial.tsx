/** @jsxImportSource @thesiclab/trailcam-tui */
import { type JSXNode, type KeyEvent, signal } from "@thesiclab/trailcam-tui";
import type { FullscreenSidePane } from "@thesiclab/trailcam-tui/term/backend";
import { getKeybindings } from "../config/keybindings/keybindings";
import { actionKbd } from "../ui/keys/hints";
import { findNode } from "../ui/node-tree";
import { ActionButton, applyEdit, type LineValue } from "../ui/overlays/panels/common";
import { mountNode, type OverlayHandle, type OverlayOptions, type Shell, type ViewEntry, within } from "../ui/shell";
import { ToolDetails } from "../ui/transcript/tool-details";
import { isProtectedFile } from "./guards";

const EXAMPLE = "moss possum";
const PRACTICE_CONFIG = "tsconfig.json";
const TRACKS = ["moss possum", "twig fox", "moss possum", "twig fox", "moss possum", "puddle owl"];
const MAX_LABEL = 48;
// Native Tern has no terminal side pane; use the wide toggle for its inline tool view.
const NATIVE_DETAIL_COLUMNS = 96;

type Stage = "label" | "details" | "guard" | "practice" | "decision" | "memory" | "finish";

export interface TrailcamTutorial {
	pane(columns: number): FullscreenSidePane | undefined;
	close(): void;
}

/** One editor-area view and its own ToolDetails state. Neither is attached to the transcript. */
export function startTrailcamTutorial(
	shell: Shell,
	show: (view: () => JSXNode, options: OverlayOptions) => OverlayHandle,
	onClose: () => void,
): TrailcamTutorial {
	const details = new ToolDetails();
	const stage = signal<Stage>("label");
	const line = signal({ text: "", cursor: 0 });
	const notice = signal("");
	const answer = signal(false);
	let result: ViewEntry | undefined;
	let resultText = "";

	function moveTo(next: Stage): void {
		shell.focus(dialog.node);
		stage.set(next);
	}

	function setLabel(next: LineValue | undefined): void {
		if (!next || next.text.length > MAX_LABEL || !/^[\p{L}\p{M}\p{N} _-]*$/u.test(next.text)) return;
		line.set(next);
	}

	function countTracks(label: string): void {
		const query = label.toLowerCase();
		let matches = 0;
		for (const track of TRACKS) if (track === query) matches++;
		resultText = `${label}: ${matches} of ${TRACKS.length} tracks match`;
		result = mountNode(() => <text text={resultText} />, "Tutorial track count");
		details.showPracticeResult("Track count", result.node);
		moveTo("details");
	}

	function leaveTools(): void {
		moveTo("guard");
		result?.dispose();
		result = undefined;
	}

	function skipChapter(): void {
		switch (stage.peek()) {
			case "label":
			case "details":
				leaveTools();
				return;
			case "guard":
			case "practice":
			case "decision":
				moveTo("memory");
				return;
			case "memory":
				moveTo("finish");
		}
	}

	function next(): void {
		switch (stage.peek()) {
			case "label":
				countTracks(line.peek().text.trim() || EXAMPLE);
				return;
			case "details":
				leaveTools();
				return;
			case "guard":
				notice.set(
					isProtectedFile(PRACTICE_CONFIG)
						? "Blocked in practice (config protection on)."
						: "Not protected by this rule.",
				);
				moveTo("practice");
				return;
			case "decision":
			case "memory":
				skipChapter();
				return;
			case "finish":
				dialog.close();
		}
	}

	function decide(allow: boolean): void {
		answer.set(allow);
		moveTo("decision");
	}

	function onAction(action: string): void {
		if (action === "skip-tour") dialog.close();
		else if (action === "skip-chapter") skipChapter();
		else if (action === "next") next();
		else if (action === "example" && stage.peek() === "label") countTracks(EXAMPLE);
		else if (stage.peek() === "practice" && (action === "allow" || action === "cancel")) decide(action === "allow");
	}

	function onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return true;
		if (stage.peek() === "practice") {
			if (key.text === "a") decide(true);
			else if (key.text === "c") decide(false);
		} else if (getKeybindings().matches(key, "tui.input.submit")) {
			next();
		} else if (stage.peek() === "label" && key.id === "f4") {
			countTracks(EXAMPLE);
		} else {
			return stage.peek() !== "label";
		}
		return true;
	}

	const nextButton = (label: string) => (
		<ActionButton id="next" label={label} keys={actionKbd("tui.input.submit", "enter")} />
	);
	const dialog = show(
		() => (
			<col onAction={onAction} onKey={onKey}>
				{() => {
					switch (stage()) {
						case "label":
							return (
								<col>
									<text text="Mabus here. This is a built-in tour, not a model reply." />
									<text text="1 · Track count. Make up a critter label. We'll count it in a tiny local field log." />
									<input
										text={() => line().text}
										cursor={() => line().cursor}
										prompt="Label: "
										sendable={false}
										onEdit={edit => setLabel(applyEdit(line.peek(), edit))}
									/>
									{nextButton("Count tracks")}
									<ActionButton id="example" label={`Use ${EXAMPLE}`} keys={["f4"]} />
								</col>
							);
						case "details":
							return (
								<col>
									<text text="Track count ran locally. F6 shows or hides Tool details." />
									{() =>
										shell.native() ? (
											details.pane(NATIVE_DETAIL_COLUMNS) && (
												<col>
													<text text="Tool details · Track count" />
													<text text={resultText} />
												</col>
											)
										) : (
											<text text="Wide: beside chat. Narrow: F6 flips between chat and details." />
										)
									}
									{nextButton("Next chapter")}
								</col>
							);
						case "guard":
							return (
								<col>
									<text text={`2 · Guard check. What if a tool tried to write ${PRACTICE_CONFIG}?`} />
									<text text="Try the built-in path rule. Nothing opens or writes the file." />
									{nextButton("Check hypothetical write")}
								</col>
							);
						case "practice":
							return (
								<col>
									<text text={notice} />
									<text text="Practice approval: add a temporary checkmark?" />
									<text text="This doesn't override the guard or grant site access." />
									<ActionButton id="allow" label="Allow practice" keys={["a"]} />
									<ActionButton id="cancel" label="Cancel practice" keys={["c"]} />
								</col>
							);
						case "decision":
							return (
								<col>
									<text
										text={
											answer()
												? "✓ Practice checkmark added. Nothing saved."
												: "Practice cancelled. Nothing saved."
										}
									/>
									{nextButton("Next chapter")}
								</col>
							);
						case "memory":
							return (
								<col>
									<text text="3 · Memory is optional. The tour and chat work without Essence." />
									<text text="In chat, /essence has memory controls. Browse an already connected store with /essence browse." />
									{nextButton("Finish tour")}
								</col>
							);
						case "finish":
							return (
								<col>
									<text text="Back to the trail. Pick /tutorial from the slash menu any time." />
									{nextButton("Return to chat")}
								</col>
							);
					}
				}}
				{() => stage() !== "finish" && <ActionButton id="skip-chapter" label="Skip Chapter" keys={["f2"]} />}
				<ActionButton id="skip-tour" label="Skip Tour" keys={["escape"]} />
			</col>
		),
		{
			focus: root => findNode(root, node => node.kind === "input") ?? root,
			onClose: () => {
				stopInput();
				result?.dispose();
				onClose();
			},
		},
	);
	const stopInput = shell.interceptInput(event => {
		if (event.type !== "key") return false;
		const key = event.key;
		if (key.kind === "release") return true;
		if (key.id === "escape") {
			dialog.close();
			return true;
		}
		const focused = shell.focused();
		if (!focused || (focused !== dialog.node && !within(focused, dialog.node))) return false;
		const current = stage.peek();
		if (key.id === "f2" && current !== "finish") {
			skipChapter();
			return true;
		}
		if (current === "details" && details.key(key, shell.native() ? NATIVE_DETAIL_COLUMNS : shell.size().columns))
			return true;
		if (onKey(key)) return true;
		// Only pass local label edits to the focused widget.
		// Other chords can change real chat state via older interceptors/global bindings.
		if (current === "label") {
			if (/^(shift\+)?(left|right|home|end|backspace|delete)$/.test(key.id)) return false;
			return !key.text || /(?:ctrl|alt|super|meta)\+/i.test(key.id);
		}
		return true;
	});
	return {
		pane: columns => (stage() === "details" ? details.pane(columns) : undefined),
		close: () => dialog.close(),
	};
}
