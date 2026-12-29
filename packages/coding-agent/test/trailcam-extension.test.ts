import { afterEach, beforeEach, expect, test } from "bun:test";
import { lookup } from "@thesiclab/trailcam-coding-agent/config/registry";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import { importExtensionModule } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@thesiclab/trailcam-coding-agent/extensibility/extensions/noop-ui-context";
import { initializeExtensions } from "@thesiclab/trailcam-coding-agent/modes/runtime-init";
import { AgentStorage } from "@thesiclab/trailcam-coding-agent/session/agent-storage";
import { setAgentDir } from "@thesiclab/trailcam-utils/dirs";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { createExtensionSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";

const entry = new URL("../src/trailcam/extension.ts", import.meta.url);
let state: SettingsTestState;

beforeEach(() => {
	state = beginSettingsTest();
	setAgentDir(harnessDir().path());
});

afterEach(async () => {
	restoreSettingsTestState(state);
	AgentStorage.close();
	await disposeTestSessions();
});

test("the bundled extension installs both theme slots", async () => {
	const dir = harnessDir();
	const settings = await Settings.init({ cwd: dir.path(), agentDir: dir.path() });
	const loaded = await importExtensionModule(entry.href, dir.path());
	expect(loaded.error).toBeNull();
	if (!loaded.factory) throw new Error("Trailcam did not load as an extension factory");
	const { session } = await createExtensionSession(loaded.factory, { settings });

	const ui = createNoOpUIContext(() => false);
	const errors: string[] = [];
	await initializeExtensions(session, {
		mode: "tui",
		uiContext: ui,
		reportSendError: (_action, error) => errors.push(error.message),
		reportRuntimeError: error => errors.push(error.error),
	});

	expect(errors).toEqual([]);
	for (const slot of ["dark", "light"]) {
		const theme = lookup(`theme.${slot}`)?.get(settings);
		expect(theme).toBe(`trailcam-${slot}`);
		const file = Bun.file(dir.join("themes", `${theme}.json`));
		expect((await file.json()).name).toBe(theme);
	}
	expect(lookup("tui.colorfulMarkdown")?.get(settings)).toBe(false);
});

test("the extension leaves explicit config and pre-existing theme files in place", async () => {
	const dir = harnessDir();
	await Bun.write(dir.join("config.yml"), "theme:\n  dark: dark\ntui:\n  colorfulMarkdown: true\n");
	const customized = Bun.file(dir.join("themes", "trailcam-dark.json"));
	await Bun.write(customized, '{"name":"my customized file"}');
	const settings = await Settings.init({ cwd: dir.path(), agentDir: dir.path() });
	const loaded = await importExtensionModule(entry.href, dir.path());
	if (!loaded.factory) throw new Error(loaded.error ?? "Trailcam did not load as an extension factory");
	await createExtensionSession(loaded.factory, { settings });

	expect(lookup("theme.dark")?.get(settings)).toBe("dark");
	expect(lookup("theme.light")?.get(settings)).toBe("trailcam-light");
	expect(lookup("tui.colorfulMarkdown")?.get(settings)).toBe(true);
	expect((await customized.json()).name).toBe("my customized file");
});
