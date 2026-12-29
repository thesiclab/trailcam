import { expect, it } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@thesiclab/trailcam-coding-agent/config/keybindings/keybindings";
import { keyText } from "@thesiclab/trailcam-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { setKeyHintPlatform } from "@thesiclab/trailcam-tui/theme/keys";

it("formats the active binding for legacy extensions", () => {
	const previous = getKeybindings();
	setKeyHintPlatform("linux");
	try {
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "alt+e" }));
		expect(keyText("app.tools.expand")).toBe("Alt+E");
	} finally {
		setKeybindings(previous);
		setKeyHintPlatform(undefined);
	}
});
