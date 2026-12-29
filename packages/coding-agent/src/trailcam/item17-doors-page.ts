/** The Doors page of `/item17`. It only lists: `/doors` and `/approvals tiers` make the changes. */
import { padTo, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { type Item17Door, type Item17Home, item17Sheet } from "./item17-home";

const NAME_MAX = 16;
const GAP = 2;
/** With less room than this, what a door reaches goes on a row of its own. */
const SERVICE_MIN = 18;

/** Door files are text from outside: one row, no control characters. */
const plain = (text: string | undefined): string => sanitizeText(text ?? "unknown").replace(/\s+/g, " ");

function day(ms: number): string {
	const at = new Date(ms);
	return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

function cells({ name, service, tiers, test, testedAt }: Item17Door) {
	const tested = test === "ok" || test === "failed";
	return {
		name: plain(name),
		service: plain(service),
		tier: tiers?.join(" ") ?? "unknown",
		test: tested && testedAt !== undefined ? `${test} ${day(testedAt)}` : (test ?? "unknown"),
		color: test === "ok" ? "success" : test === "failed" ? "error" : "muted",
	};
}

/** The page at `width`, in at most `height` rows while that leaves room for one door. */
export function item17DoorsRows(
	home: Item17Home,
	width: number,
	height: number,
	theme: Theme,
	/** How to leave the page, at the end of its first row. */
	leave = "/item17 home · /item17 closes",
): string[] {
	const sheet = item17Sheet(home, "Item 17 · Doors", leave, width, theme);
	const { rows, inner, muted, add, line } = sheet;
	if (!home.state) return rows;
	const { doors } = home.state;
	rows.push("");
	if (!doors) add(`${muted("Doors")}  unknown: site.json names no doors folder, or it cannot be read.`);
	else if (!doors.length) add("No doors yet.");
	else {
		const all = doors.map(cells);
		const size = (title: string, values: readonly string[]): number =>
			Math.max(visibleWidth(title), ...values.map(visibleWidth));
		const name = Math.min(
			NAME_MAX,
			size(
				"Door",
				all.map(door => door.name),
			),
		);
		const tier = size(
			"Tier",
			all.map(door => door.tier),
		);
		const test = size(
			"Install test",
			all.map(door => door.test),
		);
		const service = inner - name - tier - test - 3 * GAP;
		const stacked = service < SERVICE_MIN;
		const cell = (text: string, room: number): string => padTo(truncate(text, room), room + GAP);
		const reaches = (text: string): string => (stacked ? "" : muted(cell(text, service)));
		add(muted(cell("Door", name)) + reaches("Reaches") + muted(cell("Tier", tier) + "Install test"));
		// The two commands under the list stay in view.
		const room = Math.max(1, height - rows.length - 2);
		const each = stacked ? 2 : 1;
		const shown = all.length * each > room ? Math.max(1, Math.floor((room - 1) / each)) : all.length;
		for (const door of all.slice(0, shown)) {
			add(cell(door.name, name) + reaches(door.service) + cell(door.tier, tier) + theme.fg(door.color, door.test));
			if (stacked) add(muted(`  ${door.service}`));
		}
		if (shown < all.length) line(muted(`and ${all.length - shown} more`), "/doors lists all");
	}
	line("Add or remove a door", "/doors");
	line("Change a tier", "/approvals tiers");
	return rows;
}
