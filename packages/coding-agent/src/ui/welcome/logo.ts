/**
 * The Trailcam brand mark for terminals (the setup screens): the TRAILCAM
 * half-block lettering of the start screen, and the wordmark.
 */
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { APP_NAME } from "@thesiclab/trailcam-utils/dirs";
import { LETTERING, LETTERING_WIDTH } from "./evidence";
import { brandTheme } from "./palette";

/** The block-grid logo: the start screen's TRAILCAM lettering. */
export const LOGO: readonly string[] = LETTERING;

/** Columns of {@link LOGO}. */
export const LOGO_WIDTH = LETTERING_WIDTH;

/** The wordmark: the CLI name, as the native lockups label the logo. */
export const WORDMARK: readonly string[] = [APP_NAME];

/** `art` painted strong in the start screen's green ({@link brandTheme}). */
export function paintArt(art: readonly string[], theme: Theme): string[] {
	const brand = brandTheme(theme);
	return art.map(row => brand.style("strong", brand.fg("accent", row)));
}
