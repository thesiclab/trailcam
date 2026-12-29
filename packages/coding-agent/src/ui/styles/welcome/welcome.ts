/**
 * Terminal look of the welcome card (`omp.welcome`, `src/ui/welcome/welcome.tsx`): one
 * trail-camera photograph (geometry and pixels in `src/ui/welcome/evidence.ts`).
 *
 * The card keeps a column clear on each side and runs the terminal's full width:
 * - ten rows of photo. The top edge is the camera's HUD: corner, `● REC`, the session's caption
 *   when it clears her, the `IR`/`DAY` badge (the theme is the camera mode) and corner. Inside:
 *   the woods (wide frames only), Sassy on the right-third line and the clearing on the left,
 *   headed by the `TRAILCAM` wordmark one blank row under the HUD when the frame has room for it;
 * - the stamp as the photo's bottom edge, a solid bar in both themes between the viewfinder's
 *   bottom corners: `TRAILCAM`, the version and the widest self-update form that fits on the
 *   left, `THE SIC LAB` centred when there is room, the moon and the launch time on the right;
 * - from 50 columns the tip: in the clearing when it fits there, else under the stamp after a
 *   blank row; `Tip:` in the label colour, the body muted and italic, wrapped lines hanging
 *   under the body;
 * - under 42 columns the stamp alone; nothing below four.
 *
 * Trailcam's one-line header (`omp.welcome.stamp`) is the stamp row alone, led by the
 * theme's own mark (`icon.omp`) when it sets one.
 *
 * While the intro runs the camera trips on the terminal clock: the REC light blinks, the eyes
 * show first in the dark, then the flash fires. Only colours change; no cell moves.
 */
import type { UiNode } from "@thesiclab/trailcam-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@thesiclab/trailcam-tui/term/paint";
import { replaceTabs, spaces, visibleWidth, wrap } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import type { TspText } from "@thesiclab/trailcam-wire";
import {
	CLEAR_X,
	captionLimit,
	daySeed,
	EVIDENCE_INTRO_MS,
	type Exposure,
	LETTERING,
	SCENE_ROWS,
	type Scene,
	sceneFor,
	scenePixels,
	sceneRoles,
	TIP_MEASURE,
	TIP_MIN_MEASURE,
} from "../../welcome/evidence";
import { flashScale, type Ink, rainbowTag, welcomeInk } from "../../welcome/palette";
import { SASSY_ASCII } from "../../welcome/sassy";
import { fitStamp, type Sighting, STAMP_BRAND, STAMP_LAB, stampRightForms } from "../../welcome/stamp";
import { updatePercent, type VersionUpdate, type WelcomeLook } from "../../welcome/welcome";

/** REC light blink period while the intro runs. */
const REC_BLINK_MS = 140;
/** Columns between stamp slots: wide enough that the centre and the moon never read as one phrase. */
const STAMP_GAP = 3;
/** Cells of the download bar. */
const UPDATE_BAR = 10;
/** Narrowest terminal that shows the tip. */
const TIP_MIN_COLUMNS = 50;
const TIP_LABEL = "Tip: ";
/** Text of the `[NEW]` tag and one hue turn of its rainbow. */
const NEW_TAG = "NEW!";
const NEW_GLOW_MS = 1500;
const REVERSE = "\x1b[7m";
const REVERSE_OFF = "\x1b[27m";
const BG_OFF = "\x1b[49m";

/** The stamp's look facts: the card's, or the one-line header's (no tip, no intro, the theme's own mark). */
type StampLook = Pick<WelcomeLook, "version" | "update" | "sighting"> & { readonly mark?: string };

/** Update forms on the stamp bar, widest first; the bar's own pair of colours, the symbols carry the tone. */
function updateForms(theme: Theme, ink: Ink, update: VersionUpdate): string[] {
	const head = ink.paint("stampText", `→ v${update.version}`);
	const text = (body: string) => `${head} ${ink.paint("stampText", body)}`;
	if (update.phase === "ready") return [text(`${theme.symbols.symbol("status.success")} next launch`), head];
	if (update.phase === "failed") return [text(`${theme.symbols.symbol("status.warning")} update failed`), head];
	if (update.fraction === undefined) return [text("updating…"), head];
	const fraction = Math.min(1, Math.max(0, update.fraction));
	const filled = Math.round(fraction * UPDATE_BAR);
	const bar =
		theme.symbols.symbol("progress.filled").repeat(filled) +
		theme.symbols.symbol("progress.empty").repeat(UPDATE_BAR - filled);
	return [text(`${bar} ${updatePercent(fraction)}`), text(updatePercent(fraction)), head];
}

/** The stamp bar, exactly `width` columns: the photo's burned-in bottom edge. */
function stampRow(look: StampLook, width: number, theme: Theme, ink: Ink, framed: boolean): string {
	const ascii = theme.symbols.preset === "ascii";
	const hud = ascii ? ASCII_HUD : UNICODE_HUD;
	// The photo's bar sits between the viewfinder's bottom corners; the one-line header runs it edge to edge.
	const corners = framed ? visibleWidth(hud.bottomLeft) + visibleWidth(hud.bottomRight) : 0;
	const barWidth = Math.max(0, width - corners);
	const brand = ink.paint("stampName", look.mark ? `${look.mark}  ${STAMP_BRAND}` : STAMP_BRAND);
	const version = `${brand} ${ink.paint("stampText", `v${look.version}`)}`;
	const left = look.update
		? [...updateForms(theme, ink, look.update).map(form => `${version} ${form}`), version]
		: [version];
	// The bar is dark in both themes; under NO_COLOR it is reverse video, so it takes the terminal's foreground.
	const dark = ink.depth === "none" ? !ink.night : true;
	const right = stampRightForms(look.sighting, { dark, ascii }).map(form =>
		ink.paint("stampText", look.sighting.trigger ? `${look.sighting.trigger}  ${form}` : form),
	);
	const body = fitStamp(
		{ left: [...left, brand], center: [ink.paint("stampText", STAMP_LAB)], right },
		Math.max(0, barWidth - 2),
		STAMP_GAP,
	);
	const bar = ink.depth === "none" ? `${REVERSE} ${body} ${REVERSE_OFF}` : `${ink.bg("stampBar")} ${body} ${BG_OFF}`;
	return framed ? `${ink.paint("hud", hud.bottomLeft)}${bar}${ink.paint("hud", hud.bottomRight)}` : bar;
}

/** The tip body as terminal text: links underlined and linked, or `label (url)` where the terminal cannot link. */
function tipBody(tip: TspText, cx: PaintContext): string {
	if (typeof tip === "string") return tip;
	let out = "";
	for (const span of tip) {
		if (!span.href) out += span.t;
		else if (cx.hyperlinks) out += `\x1b]8;;${span.href}\x07${cx.theme.style("underline", span.t)}\x1b]8;;\x07`;
		else out += `${span.t} (${span.href})`;
	}
	return out;
}

/** The tip as rows `measure` columns wide at most: `Tip:` hanging, wrapped lines under the body, the `NEW!` tag last. */
function tipRows(look: WelcomeLook, measure: number, cx: PaintContext, ink: Ink, phase: number): string[] {
	if (look.tip === undefined || measure - TIP_LABEL.length < 8) return [];
	const { theme } = cx;
	const hang = spaces(TIP_LABEL.length);
	const lines = wrap(replaceTabs(tipBody(look.tip, cx)), measure - TIP_LABEL.length).map(line => line.trimEnd());
	const rows = lines.map(
		(line, index) =>
			(index === 0 ? theme.style("em", theme.style("customMessageLabel", TIP_LABEL)) : hang) +
			theme.style("em", theme.style("muted", line)),
	);
	if (look.isNew && rows.length > 0) {
		const tag = rainbowTag(NEW_TAG, phase, ink);
		const last = rows[rows.length - 1]!;
		if (visibleWidth(last) + 1 + NEW_TAG.length <= measure) rows[rows.length - 1] = `${last} ${tag}`;
		else rows.push(hang + tag);
	}
	return rows;
}

/** Glyphs of the viewfinder, by symbol preset. */
interface Hud {
	readonly topLeft: string;
	readonly topRight: string;
	readonly bottomLeft: string;
	readonly bottomRight: string;
	readonly rec: string;
	badge(mode: string): string;
}

const UNICODE_HUD: Hud = {
	topLeft: "┌─",
	topRight: "─┐",
	bottomLeft: "└─",
	bottomRight: "─┘",
	rec: "●",
	badge: mode => `◢ ${mode} ◣`,
};

const ASCII_HUD: Hud = {
	topLeft: "+-",
	topRight: "-+",
	bottomLeft: "+-",
	bottomRight: "-+",
	rec: "*",
	badge: mode => `[${mode}]`,
};

/** Narrowest room the caption takes on the top edge; less drops it rather than cutting a word. */
const CAPTION_MIN = 12;

/** The top edge's two ends: corner, REC and the caption on the left; the camera-mode badge and corner on the right. */
function topEdge(
	scene: Scene,
	hud: Hud,
	ink: Ink,
	sighting: Sighting,
	recOn: boolean,
): { left: string; right: string } {
	const rec = `${recOn ? ink.paint("rec", hud.rec) : " "} ${ink.paint("hud", "REC")}`;
	let left = `${ink.paint("hud", hud.topLeft)} ${rec}`;
	const room = captionLimit(scene) - visibleWidth(left) - 2;
	if (room >= CAPTION_MIN && visibleWidth(sighting.caption) <= room) left += `  ${ink.paint("hud", sighting.caption)}`;
	const corner = ink.paint("hud", hud.topRight);
	const badged = `${ink.paint("badge", hud.badge(ink.night ? "IR" : "DAY"))} ${corner}`;
	// The badge sits clear of her head; on a frame too tight for that, the corner alone.
	const clear = scene.width - visibleWidth(badged) > scene.spriteX + scene.sprite.width + 1;
	return { left, right: clear ? badged : corner };
}

/** The photo rows, `scene.width` columns each: the HUD on the top edge, the clearing's lines laid in at `clearTop`. */
function photoRows(
	scene: Scene,
	look: WelcomeLook,
	cx: PaintContext,
	ink: Ink,
	clearing: readonly string[],
	clearTop: number,
	exposure: Exposure,
	recOn: boolean,
): string[] {
	const { sighting } = look;
	const { width } = scene;
	const ascii = cx.theme.symbols.preset === "ascii";
	const hud = ascii ? ASCII_HUD : UNICODE_HUD;
	const edge = topEdge(scene, hud, ink, sighting, recOn);
	const leftWidth = visibleWidth(edge.left);
	const rightAt = width - visibleWidth(edge.right);
	const clearRight = CLEAR_X + clearing.reduce((max, row) => Math.max(max, visibleWidth(row)), 0);

	const px = scenePixels(scene, daySeed(sighting.at), x =>
		clearing.length > 0 ? x >= CLEAR_X - 1 && x <= clearRight + 1 : false,
	);
	const roles = sceneRoles(scene, px, ink, exposure);
	const rows: string[] = [];
	for (let row = 0; row < SCENE_ROWS; row++) {
		let out = "";
		let x = 0;
		const index = row - clearTop;
		const text = index >= 0 && index < clearing.length ? clearing[index] : undefined;
		while (x < width) {
			if (row === 0 && x === 0) {
				out += edge.left;
				x = leftWidth;
				continue;
			}
			if (row === 0 && x === rightAt) {
				out += edge.right;
				x = width;
				continue;
			}
			if (text && x === CLEAR_X) {
				out += text;
				x += visibleWidth(text);
				continue;
			}
			if (ascii) {
				// No half-blocks under the ascii preset: the plain figure stands on the ground row.
				const line = SASSY_ASCII[row - (SCENE_ROWS - SASSY_ASCII.length)];
				if (line !== undefined && x === scene.spriteX) {
					out += ink.paint("core", line);
					x += line.length;
				} else {
					out += " ";
					x++;
				}
				continue;
			}
			out += ink.cell(roles[row * 2 * width + x]!, roles[(row * 2 + 1) * width + x]!);
			x++;
		}
		rows.push(out);
	}
	return rows;
}

function paintWelcome(node: UiNode, cx: PaintContext): Block {
	const props = node.props() as { term?: WelcomeLook };
	const look = props.term;
	const { theme, width } = cx;
	const room = width - 2;
	if (!look || room < 4) return EMPTY_BLOCK;
	const ink = welcomeInk(theme);
	// Reading the clock only while the intro runs keeps the resting card still.
	const elapsed = look.introStart === null || cx.reduceMotion ? EVIDENCE_INTRO_MS : cx.now(true) - look.introStart;
	const progress = Math.min(1, Math.max(0, elapsed) / EVIDENCE_INTRO_MS);
	const exposure: Exposure = { flash: flashScale(progress) };
	const recOn = progress >= 1 || Math.floor(Math.max(0, elapsed) / REC_BLINK_MS) % 2 === 0;
	const phase = look.isNew && look.introStart !== null ? cx.now() / NEW_GLOW_MS : 0;
	const lead = " ";

	const scene = sceneFor(room, look.sighting.sharp);
	if (!scene) return { rows: [lead + stampRow(look, room, theme, ink, false)] };
	const showTip = width >= TIP_MIN_COLUMNS && look.tip !== undefined;
	// The wordmark heads the clearing a blank row under the HUD (muted on the night shot so nothing
	// out-shines her); the tip follows it, or sits mid-clearing without it, or moves under the stamp
	// when it would crowd the photo. Text never reaches the ground row, so the stamp keeps a row of air.
	const lettering = scene.lettering ? LETTERING.map(row => theme.style(ink.night ? "muted" : "text strong", row)) : [];
	const letteringTop = 2;
	const roomRows = lettering.length > 0 ? SCENE_ROWS - 1 - letteringTop - lettering.length - 1 : SCENE_ROWS - 2;
	let inside: string[] = [];
	let below: string[] = [];
	if (showTip) {
		const fits = scene.clearing >= TIP_MIN_MEASURE ? tipRows(look, scene.clearing, cx, ink, phase) : [];
		if (fits.length > 0 && fits.length <= roomRows) inside = fits;
		else below = tipRows(look, Math.min(TIP_MEASURE, room - CLEAR_X), cx, ink, phase);
	}
	const clearing = lettering.length > 0 ? [...lettering, ...(inside.length > 0 ? ["", ...inside] : [])] : inside;
	const clearTop = lettering.length > 0 ? letteringTop : 1 + Math.floor((SCENE_ROWS - 2 - inside.length) / 2);
	const rows = photoRows(scene, look, cx, ink, clearing, clearTop, exposure, recOn).map(row => lead + row);
	rows.push(lead + stampRow(look, room, theme, ink, true));
	if (below.length > 0) rows.push("", ...below.map(row => lead + spaces(CLEAR_X) + row));
	return { rows };
}

function paintStamp(node: UiNode, cx: PaintContext): Block {
	const props = node.props() as { term?: StampLook };
	const look = props.term;
	const room = cx.width - 2;
	if (!look || room < 4) return EMPTY_BLOCK;
	return {
		rows: [` ${stampRow(look, room, cx.theme, welcomeInk(cx.theme), false)}`],
	};
}

defineRolePainter("card", "omp.welcome", paintWelcome);
defineRolePainter("card", "omp.welcome.stamp", paintStamp);
