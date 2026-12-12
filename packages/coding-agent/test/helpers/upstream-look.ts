import type { Settings } from "../../src/config/settings";
import {
	cfgDisplayMessageFrames,
	cfgDisplaySplitToolDetails,
	cfgDisplayToolActivity,
	cfgTuiScreen,
} from "../../src/modes/settings";
import { cfgHideThinkingBlock } from "../../src/session/settings";

/**
 * Saves upstream's inline display for tests written against it. Trailcam defaults every session to the
 * split-screen look (`trailcamValue`); a test's own later `set` still wins over these saved values.
 */
export function withUpstreamLook(settings: Settings): Settings {
	cfgTuiScreen.set(settings, "inline");
	cfgDisplaySplitToolDetails.set(settings, false);
	cfgDisplayMessageFrames.set(settings, false);
	cfgHideThinkingBlock.set(settings, false);
	cfgDisplayToolActivity.set(settings, "detailed");
	return settings;
}
