/** @jsxImportSource @thesiclab/trailcam-tui */
import { type Accessor, computed, type JSXNode, type KeyEvent, signal, type UiNode } from "@thesiclab/trailcam-tui";
import { dropCutImages } from "@thesiclab/trailcam-tui/driver/images/anchor";
import type { FullscreenSidePane, SidePaneAction } from "@thesiclab/trailcam-tui/term/backend";
import { defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { padTo, truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { termOf } from "../styles/messages/fill";
import { isLabTheme, labTheme } from "../scene/lab";
import { SPLIT_MIN, textColumns } from "../scene/page";
import type { Trail } from "../scene/scene";
import { type Step, stepTitle } from "../scene/steps";
import { chatGutter } from "./messages/speaker-frame";
import { conciseLine, type ToolCall } from "./tool-block";

const REFERENCE = "[Reference]";
const PANE_REFERENCE = "[Reference · F10]";
/** The line between the chat and the pane, and the blanks after it. */
const DIVIDER = 3;

interface ReferenceAction {
	readonly available: Accessor<boolean>;
	run(): void;
}

interface Activity {
	readonly id: Accessor<string>;
	readonly detail: UiNode;
	readonly name: string;
	/** Undefined for a practice result, which is not a call. */
	readonly call?: ToolCall;
	/** False for a card that no reply called for: a caught answer. */
	readonly step: boolean;
	readonly visible: Accessor<boolean>;
	readonly reference?: ReferenceAction;
}

interface PaneStep extends Step {
	readonly entries: readonly Activity[];
}

interface PinnedStep {
	readonly at: number;
}

interface ReadingRow {
	entry: Activity;
	row: number;
}

// The summary pins the call; its Reference affordance attaches it without stealing the draft.
defineRolePainter("col", "trailcam.activity", (node, cx) => {
	const child = node.children()[0];
	if (!child) return EMPTY_BLOCK;
	const { pinned, reference } = termOf<{ pinned: boolean; reference?: boolean }>(node);
	const showReference = reference && cx.width >= REFERENCE.length + 12;
	const summaryWidth = showReference ? cx.width - REFERENCE.length - 1 : cx.width;
	// On the lab's page the call stands under the messages' text, its mark in the cell before it.
	const lab = isLabTheme(cx.theme);
	const lead = `${" ".repeat(lab ? chatGutter(cx.width) : 0)}${pinned ? "▸" : " "}${lab ? "" : " "}`;
	const room = Math.max(1, summaryWidth - lead.length);
	const row = cx.paint(child, room).rows.find(line => Bun.stripANSI(line).trim());
	if (row === undefined) return EMPTY_BLOCK;
	const summary = truncate(`${lead}${row}`, summaryWidth);
	const hits = [{ node, act: "pin", row: 0, col: 0, width: showReference ? summaryWidth + 1 : cx.width, height: 1 }];
	if (showReference) {
		hits.push({ node, act: "reference", row: 0, col: summaryWidth + 1, width: REFERENCE.length, height: 1 });
	}
	return {
		rows: [showReference ? `${padTo(summary, summaryWidth + 1)}${cx.theme.fg("dim", REFERENCE)}` : summary],
		hits,
	};
});

/** One view of the mounted calls, not a second event log. Rebuilds, removals and session switches
 * automatically replace its source; detail renderers share the chat row's call and lifetime. */
export class ToolDetails {
	readonly #activity = new WeakMap<UiNode, Activity>();
	readonly #entries: Accessor<Activity[]>;
	readonly #stream: Accessor<readonly Activity[]>;
	/** The calls grouped by the reply that made them. */
	readonly #steps: Accessor<readonly PaneStep[]>;
	readonly #stepOf: Accessor<ReadonlyMap<Activity, number>>;
	/** The pinned call's id, or the pinned step. */
	readonly #pin = signal<Accessor<string> | PinnedStep | undefined>(undefined);
	readonly latest = signal<Accessor<string> | undefined>(undefined);
	readonly #openNarrow = signal(false);
	readonly #hideWide = signal(false);
	readonly #offset = signal(0);
	#maxOffset = 0;
	#top?: ReadingRow;
	#reading = false;
	readonly #practice = signal<Activity | undefined>(undefined);

	readonly trail: Trail;

	/** `summary`: the saved summary of the step made at a time, where there is one. */
	constructor(main?: Accessor<readonly UiNode[]>, summary: (at: number) => string | undefined = () => undefined) {
		this.#entries = computed(() => {
			const practice = this.#practice();
			if (practice) return [practice];
			const out: Activity[] = [];
			for (const block of main?.() ?? [])
				for (const row of block.children()) {
					const entry = this.#activity.get(row);
					if (entry?.visible()) out.push(entry);
				}
			return out;
		});
		this.#steps = computed(() => {
			const steps: { at: number; calls: ToolCall[]; entries: Activity[] }[] = [];
			const byTime = new Map<number, (typeof steps)[number]>();
			const byCall = new Map<string, (typeof steps)[number]>();
			for (const entry of this.#entries()) {
				const { call } = entry;
				if (!call || !entry.step) continue;
				const id = entry.id();
				// A file a call changed has a card of its own, dated by the result: it is part of the call's step.
				let step = byCall.get(id.split(":change", 1)[0]!) ?? byTime.get(call.calledAt);
				if (!step) {
					step = { at: call.calledAt, calls: [], entries: [] };
					byTime.set(step.at, step);
					steps.push(step);
				}
				byCall.set(id, step);
				step.calls.push(call);
				step.entries.push(entry);
			}
			return steps;
		});
		this.#stepOf = computed(() => {
			const stepOf = new Map<Activity, number>();
			this.#steps().forEach((step, index) => {
				for (const entry of step.entries) stepOf.set(entry, index);
			});
			return stepOf;
		});
		this.trail = {
			steps: this.#steps,
			picked: computed(() => {
				const pin = this.#pin();
				if (!pin) return -1;
				if (typeof pin === "object") return this.#steps().findIndex(step => step.at === pin.at);
				return this.#steps().findIndex(step => step.entries.some(entry => entry.id === pin));
			}),
			current: computed(() => {
				const steps = this.#steps();
				const open = steps.findLastIndex(step =>
					step.calls.some(call => {
						const status = call.status();
						return status === "running" || status === "pending";
					}),
				);
				return open < 0 ? steps.length - 1 : open;
			}),
			pinned: computed(() => this.#pin() !== undefined),
			reference: computed(() => {
				const pin = this.#pin();
				return (
					typeof pin === "function" &&
					this.#entries()
						.find(entry => entry.id === pin)
						?.reference?.available() === true
				);
			}),
			summary,
			pick: step => this.#select({ at: step.at }),
		};
		this.#stream = computed(() => {
			const entries = this.#entries();
			// A parallel call can stream again after a newer call finished. Put it at the live tail.
			const latest = this.latest();
			const at = latest ? entries.findIndex(entry => entry.id === latest) : -1;
			if (at < 0 || at === entries.length - 1) return entries;
			const ordered = entries.slice();
			ordered.copyWithin(at, at + 1);
			ordered[ordered.length - 1] = entries[at]!;
			return ordered;
		});
	}

	/** A local result in a separate view, without mounting a chat tool call. */
	showPracticeResult(name: string, detail: UiNode): void {
		this.#practice.set({ id: () => name, detail, name, step: false, visible: () => true });
	}

	row(
		call: ToolCall,
		id: Accessor<string>,
		detail: UiNode,
		full: Accessor<boolean>,
		reference?: ReferenceAction,
		step = true,
	): JSXNode {
		const facts = call.facts;
		const visible = computed(() => !detail.props().hidden);
		const entry: Activity = { id, detail, name: call.name, call, step, visible, reference };
		// Extension-shaped compact output supplies its own summary. Do not recover an intent or
		// arguments that the presenter chose not to display.
		const concise = (
			<tool
				name={call.name}
				title={call.label}
				role={`omp.tool.${call.name}`}
				status={call.status}
				took={() => call.state().elapsedMs}
				term={() => ({
					compact: "concise",
					alwaysDuration: true,
					activityLine: conciseLine(call),
					startedAt: facts.startedAt(),
					running: facts.running(),
				})}
			/>
		);
		const row = (
			<col
				role="trailcam.activity"
				term={() => ({ pinned: this.#pin() === id, reference: reference?.available() })}
				hidden={() => !visible()}
				onAction={act => {
					if (act === "pin") this.#select(id);
					else if (act === "reference" && reference?.available()) reference.run();
				}}
			>
				{() => (full() ? concise : detail)}
			</col>
		) as UiNode;
		this.#activity.set(row, entry);
		return row;
	}

	#select(pin: Accessor<string> | PinnedStep): void {
		this.#reading = false;
		this.#top = undefined;
		this.#pin.set(pin);
		this.#offset.set(0);
		this.#openNarrow.set(true);
		this.#hideWide.set(false);
	}

	key(key: KeyEvent, columns: number): boolean {
		if (key.kind === "release" || (!this.#entries().length && key.id !== "f6")) return false;
		switch (key.id) {
			case "f6": {
				const state = columns < SPLIT_MIN ? this.#openNarrow : this.#hideWide;
				state.set(!state.peek());
				return true;
			}
			case "f7":
			case "f8": {
				const entries = this.#entries();
				const pin = this.#pin.peek();
				// From a pinned step the next call is the one after it, the previous the one before.
				const picked = typeof pin === "object" && this.#steps().find(step => step.at === pin.at)?.entries;
				const from = picked ? (key.id === "f7" ? picked[0] : picked.at(-1))?.id : pin;
				const index = from ? entries.findIndex(entry => entry.id === from) : -1;
				const at =
					index < 0
						? key.id === "f7"
							? entries.length - 1
							: 0
						: Math.min(entries.length - 1, Math.max(0, index + (key.id === "f7" ? -1 : 1)));
				if (entries[at]) this.#select(entries[at].id);
				return true;
			}
			case "shift+f7":
			case "shift+f8": {
				const steps = this.#steps();
				const index = this.trail.picked();
				const next =
					index < 0
						? steps.length - 1
						: Math.min(steps.length - 1, Math.max(0, index + (key.id === "shift+f7" ? -1 : 1)));
				if (steps[next]) this.trail.pick(steps[next]);
				return true;
			}
			case "f9":
				this.followLive();
				this.#openNarrow.set(true);
				this.#hideWide.set(false);
				return true;
			case "f10": {
				if (columns < SPLIT_MIN ? !this.#openNarrow.peek() : this.#hideWide.peek()) return false;
				const pin = this.#pin.peek();
				const reference = pin && this.#entries().find(entry => entry.id === pin)?.reference;
				if (!reference?.available()) return false;
				reference.run();
				return true;
			}
			case "shift+pageUp":
			case "shift+pageDown":
				if (!this.#pin.peek() || (columns < SPLIT_MIN ? !this.#openNarrow.peek() : this.#hideWide.peek()))
					return false;
				this.#scroll(key.id === "shift+pageUp" ? -8 : 8);
				return true;
			default:
				return false;
		}
	}

	/** Uncover the chat when a narrow screen was showing a tool in its place. */
	showTranscript(): void {
		this.#openNarrow.set(false);
	}

	readonly followLive = (): void => {
		this.#reading = false;
		this.#pin.set(undefined);
	};

	readonly #scroll = (by: number): void => {
		if (this.#top) {
			if (this.#reading || by < 0) {
				this.#reading = true;
				this.#top.row += by;
			}
		} else if (this.#pin.peek()) {
			this.#offset.update(row => Math.min(this.#maxOffset, Math.max(0, Math.min(row, this.#maxOffset) + by)));
		}
	};

	/** The pane, from launch: before the first visible call it holds its header and an empty-state line. */
	pane(columns: number): FullscreenSidePane | undefined {
		if (!this.#entries().length) {
			this.#top = undefined;
			this.#reading = false;
		}
		const narrow = columns < SPLIT_MIN;
		if (narrow ? !this.#openNarrow() : this.#hideWide()) return undefined;
		const text = textColumns(columns, !narrow);
		// The chat, one column for its scrollbar and one blank; then the line.
		const start = narrow ? 0 : text.left + text.chat + 2;
		const inset = narrow ? text.left : DIVIDER;
		const width = narrow ? text.width : Math.max(1, text.left + text.width - start - DIVIDER);
		return {
			width: columns - start,
			scroll: this.#scroll,
			rows: (_, height, paint, theme) => this.#rows(narrow, inset, width, height, paint, theme),
		};
	}

	#rows(
		narrow: boolean,
		inset: number,
		width: number,
		screenRows: number,
		paint: Parameters<FullscreenSidePane["rows"]>[2],
		theme: Theme = labTheme(currentTheme()),
	): ReturnType<FullscreenSidePane["rows"]> {
		if (!screenRows) return { rows: [] };
		// A blank row under the bar and one under the title, where there is room for them.
		const lead = screenRows > 6 ? 1 : 0;
		const height = screenRows - lead;
		const quiet = (text: string): string => theme.fg("muted", text);
		const strong = (text: string): string => theme.style("strong", text);
		const entries = this.#entries();
		const selected = this.#pin();
		const step = typeof selected === "object" ? this.#steps().find(step => step.at === selected.at) : undefined;
		const pin = typeof selected === "function" ? entries.find(entry => entry.id === selected) : undefined;
		const pinned = step?.entries ?? (pin && [pin]);
		const rows = lead ? ["", ""] : [""];
		const top = rows.length;
		const room = Math.max(0, height - top);
		const actions: SidePaneAction[] = [];
		let scrolledUp = false;
		if (pinned) {
			this.#top = undefined;
			const bodies = pinned.map(entry => paint(entry.detail, width).rows);
			if (step) bodies.unshift([strong(truncate(stepTitle(step, this.trail.summary(step.at)), width)), ""]);
			const total = bodies.reduce((sum, body) => sum + body.length, 0);
			this.#maxOffset = Math.max(0, total - room);
			const from = Math.min(this.#maxOffset, this.#offset());
			let skip = from;
			for (const body of bodies) {
				for (let row = skip; row < body.length && rows.length < height; row++) rows.push(body[row]!);
				skip = Math.max(0, skip - body.length);
			}
			// The first or last row says when there is more past it.
			const under = total - from - room;
			if (room > 2 && from > 0) rows[top] = quiet(`↑ ${from + 1} earlier lines`);
			if (room > 2 && under > 0) rows[rows.length - 1] = quiet(`↓ ${under + 1} more lines`);
		} else if (!entries.length) {
			if (room) rows.push(quiet("Every tool call shows here as it happens."));
		} else if (room) {
			const stream = this.#stream();
			const steps = this.#steps();
			const stepOf = this.#stepOf();
			/** A call's rows, under its step's title where another step's calls came before it. */
			const body = (i: number): readonly string[] => {
				const { rows } = paint(stream[i]!.detail, width);
				const index = stepOf.get(stream[i]!);
				if (index === undefined || (i > 0 && stepOf.get(stream[i - 1]!) === index)) return rows;
				const step = steps[index]!;
				const title = strong(truncate(stepTitle(step, this.trail.summary(step.at)), width));
				return i > 0 ? ["", title, ...rows] : [title, ...rows];
			};
			const last = stream.length - 1;
			// Resolve the requested bottom edge, then walk back one window. This clamps either end
			// without laying out the entire history, and keeps an entry/row anchor as output arrives.
			const anchor = this.#reading ? this.#top : undefined;
			let i = anchor ? stream.indexOf(anchor.entry) : -1;
			let end: number;
			if (!anchor || i < 0) {
				i = last;
				end = body(i).length;
			} else {
				end = anchor.row + room;
				while (i < last) {
					const length = body(i).length;
					if (end < length) break;
					end -= length;
					i++;
				}
				end = Math.min(end, body(i).length);
			}
			let row = end - room;
			while (i > 0 && row < 0) row += body(--i).length;
			row = Math.max(0, row);
			this.#top = { entry: stream[i]!, row };
			const earlier = i > 0 || row > 0;
			for (; i <= last && rows.length < height; i++) {
				const lines = body(i);
				const stop = Math.min(lines.length, row + height - rows.length);
				for (; row < stop; row++) rows.push(lines[row]!);
				if (i === last && row === lines.length) this.#reading = false;
				row = 0;
			}
			scrolledUp = this.#reading;
			// How many is not known: only what is on screen is laid out.
			if (room > 2 && earlier) rows[top] = quiet("↑ earlier lines");
		}
		const title = step
			? `Step ${this.trail.picked() + 1} of ${this.#steps().length}`
			: pin
				? `Pinned: ${pin.name}`
				: `Tool calls, ${this.#reading ? "scrolled up" : "live"}`;
		const reference = pin?.reference?.available() === true ? pin.reference : undefined;
		const attach = reference && width >= PANE_REFERENCE.length + 10 ? `${PANE_REFERENCE}   ` : "";
		const live = pinned || scrolledUp ? `${strong("F9")} ${quiet("live")}` : "";
		const right = attach.length + visibleWidth(live);
		rows[0] = quiet(truncate(title, Math.max(1, width - right - 1)));
		if (right) rows[0] = padTo(rows[0], width - right) + quiet(attach) + live;
		if (live) actions.push({ row: lead, col: inset + width - visibleWidth(live), width: 7, run: this.followLive });
		if (reference && attach)
			actions.push({ row: lead, col: inset + width - right, width: PANE_REFERENCE.length, run: reference.run });
		dropCutImages(rows, top);
		while (rows.length < height) rows.push("");
		const margin = narrow ? " ".repeat(inset) : `${theme.fg("border", "│")}  `;
		return {
			rows: [...(lead ? [""] : []), ...rows].map(row => `${margin}${truncate(row, width, "")}`),
			actions,
		};
	}
}
