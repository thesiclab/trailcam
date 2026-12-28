/** @jsxImportSource @oh-my-pi/pi-tui */
/** Singletrack as a pi-tui surface: one fullscreen node, the box you write in, and the keys. */
import { createSurface, type KeyEvent, type Surface, type UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { paintScreen, type Screen } from "./screen";

const ROLE = "mockup.singletrack";
/** Rows one turn of the wheel moves. */
const WHEEL = 3;

defineRolePainter("overlay", ROLE, (node, cx) => {
	const { term } = node.props() as { term?: { screen: Screen } };
	const editor = node.children()[0];
	return term && editor ? paintScreen(term.screen, editor, node, cx) : EMPTY_BLOCK;
});

/** Keys that move or answer; everything else goes to the box. */
export function screenKey(screen: Screen, key: KeyEvent): boolean {
	if (key.kind === "release") return false;
	const page = Math.max(1, screen.view.room - 2);
	switch (key.id) {
		case "tab":
			screen.turn(1);
			return true;
		case "shift+tab":
			screen.turn(-1);
			return true;
		case "escape":
			if (screen.page) screen.show(undefined);
			else {
				screen.picked = undefined;
				screen.changed();
			}
			return true;
		case "enter":
			screen.send();
			return true;
		case "pageUp":
			screen.scroll(-page);
			return true;
		case "pageDown":
			screen.scroll(page);
			return true;
		case "ctrl+r":
			screen.restart();
			return true;
	}
	if (screen.draft.text) return false;
	switch (key.id) {
		case "up":
		case "down":
			screen.pick(key.id === "up" ? -1 : 1);
			return true;
		case "left":
		case "right":
			if (screen.page) screen.turn(key.id === "left" ? -1 : 1);
			return true;
		case "home":
			screen.scroll(-Infinity);
			return true;
		case "end":
			screen.scroll(Infinity);
			return true;
		case "1":
		case "2":
		case "3":
			if (!screen.story.ask) return false;
			screen.answer(Number(key.id) - 1);
			return true;
	}
	return false;
}

/** The wheel scrolls whatever is on top. */
export function screenWheel(screen: Screen, event: InputEvent): boolean {
	if (event.type !== "mouse" || !event.mouse.button.startsWith("wheel")) return false;
	if (event.mouse.button === "wheel-up") screen.scroll(-WHEEL);
	else if (event.mouse.button === "wheel-down") screen.scroll(WHEEL);
	return true;
}

export function mockupSurface(screen: Screen): Surface {
	let editor: UiNode | undefined;
	const surface = createSurface(() => ({
		layer: (
			<overlay
				size="full"
				role={ROLE}
				term={{ screen }}
				onSelect={item => screen.run(item)}
				onKey={key => screenKey(screen, key)}
			>
				<editor
					ref={node => (editor = node)}
					maxLines={6}
					text={() => (screen.version(), screen.draft.text)}
					cursor={() => (screen.version(), screen.draft.cursor)}
					onEdit={edit => {
						const { text } = screen.draft;
						if (edit.len !== text.length) return;
						screen.draft = {
							text: text.slice(0, edit.from) + edit.text + text.slice(edit.to),
							cursor: edit.cursor,
						};
						screen.changed();
					}}
				/>
			</overlay>
		),
	}));
	surface.focus(editor ?? null);
	return surface;
}
