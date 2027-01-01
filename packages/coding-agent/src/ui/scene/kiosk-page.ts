import { computed, signal, type Accessor, type UiNode } from "@thesiclab/trailcam-tui";
import { padTo, truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { cleanLabel, type KioskChat, type Question, type WorkFact } from "../../trailcam/work-kiosk";
import { type BoardConfig, workLinks } from "../../trailcam/work-kiosk-board";
import { chatShape } from "./horizon";
import type { OpenJob } from "./home-page";
import type { PageBody, ScenePage, Stand, StandView } from "./page";
import { ProjectBoard } from "./project-board";
import type { ProjectQueueView } from "../../trailcam/project-manager";

type Chat = KioskChat & Partial<Pick<OpenJob, "state">>;
interface Source {
	live: Accessor<readonly Chat[]>;
	current: Accessor<string>;
	historyScope?: Accessor<string>;
	changesOwner: Accessor<string>;
	request?: Accessor<UiNode | undefined>;
	/** The Project Manager's queue; undefined while it is off. */
	projects?: Accessor<ProjectQueueView | undefined>;
	saved(signal: AbortSignal, publish: (chats: readonly KioskChat[]) => void): Promise<readonly KioskChat[]>;
	board(signal: AbortSignal): Promise<{ config: BoardConfig; facts: WorkFact[]; warning?: string }>;
	chat(chat: KioskChat, question?: Question, helper?: string): void;
	link(url: string): void;
}
interface Action {
	key: string;
	name: string;
	run(): void;
}
interface Row {
	id: string;
	title: string;
	detail: string;
	section: (typeof sections)[number];
	actions: Action[];
}
const sections = ["In flight", "Waiting on you", "What’s running", "Finished"] as const;
const empty = ["No work in flight.", "No unanswered questions.", "No jobs or helpers running.", "No outcomes yet."];

export class KioskPage implements ScenePage {
	readonly #saved = signal<readonly KioskChat[]>([]);
	#historyScope?: string;
	readonly #board = signal<{ config: BoardConfig; facts: WorkFact[]; warning?: string }>({ config: {}, facts: [] });
	readonly #error = signal("");
	readonly #loading = signal(false);
	readonly #selection = signal<{ id: string; saved: boolean } | undefined>(undefined);
	readonly #closed = computed(() => {
		const live = new Set(this.source.live().map(c => c.id));
		return this.#saved().filter(c => !live.has(c.id));
	});
	readonly #archive = computed(() => {
		const pick = this.#selection();
		return !!pick?.saved && this.#closed().some(c => c.id === pick.id);
	});
	readonly #chats = computed((): readonly Chat[] => (this.#archive() ? this.#closed() : this.source.live()));
	readonly #chat = computed(() => {
		const chats = this.#chats();
		return (
			chats.find(c => c.id === this.#selection()?.id) ?? chats.find(c => c.id === this.source.current()) ?? chats[0]
		);
	});
	readonly #pick = signal("");
	readonly #action = signal(0);
	readonly #diff = signal(false);
	readonly #projects = new ProjectBoard(
		() => this.source.projects?.(),
		() => {
			const here = this.source.live().find(c => c.id === this.source.current());
			return !!here?.questions?.some(q => q.dialog);
		},
	);
	readonly #projectsOpen = signal(false);
	readonly #onProjects = () => this.#projectsOpen() && this.#projects.available();
	readonly #titleTop = signal(0);
	#titleWindow = { id: "", top: 0, lines: 0, max: 0 };
	#overflows = false;
	#last = 0;
	constructor(
		private readonly source: Source,
		readonly changes: ScenePage,
	) {}
	readonly holds = () => this.source.request?.();
	showDiff = () => this.#diff.set(true);
	back = () => {
		// The diffs cover the board.
		const open = this.#diff.peek() ? this.#diff : this.#onProjects() ? this.#projectsOpen : undefined;
		open?.set(false);
		return !!open;
	};
	readonly #rows = computed((): Row[] => {
		const chat = this.#chat();
		if (!chat) return [];
		const rows: Row[] = [];
		const action = (chat: KioskChat, q?: Question, helper?: string): Action => ({
			key: `chat:${chat.id}:${helper ?? ""}`,
			name: q ? `Reply in ${chat.name}` : helper ? `Helper ${helper}` : chat.name,
			run: () => this.source.chat(chat, q, helper),
		});
		if (chat.state === "running")
			rows.push({
				id: `run:${chat.id}`,
				title: chat.name,
				detail: "Running chat",
				section: "What’s running",
				actions: [action(chat)],
			});
		for (const q of chat.questions ?? []) {
			rows.push({
				id: `q:${chat.id}:${q.id}`,
				title: q.text,
				detail: chat.name,
				section: "Waiting on you",
				actions: [action(chat, q)],
			});
		}
		const board = this.#board();
		const work = chat.work ?? [];
		const published = new Set(work.map(f => f.feedId));
		const publishers = new Set(chat.publishers);
		const facts = [
			...work.map(f => ({ f, id: `${chat.id}:${f.id}`, chat, owned: true })),
			...board.facts
				.filter(
					f =>
						!f.publisher ||
						(!published.has(f.id) &&
							(f.finished ? publishers.has(f.publisher) : f.publisher === chat.publishers?.[0])),
				)
				.map(f => ({ f, id: f.id, chat: undefined, owned: !!f.publisher })),
		];
		const links = facts.map(({ f }) => workLinks(f, board.config));
		// Connected components of explicit references: a task can name an issue AND a PR.
		const roots = facts.map((_, i) => i),
			byRef = new Map<string, number>();
		const root = (i: number): number => {
			while (roots[i] !== i) {
				roots[i] = roots[roots[i]!]!;
				i = roots[i]!;
			}
			return i;
		};
		links.forEach((list, i) => {
			// A shared ticket links work, but does not make two executing jobs one job.
			if (facts[i]!.f.executing) return;
			for (const l of list) {
				const prior = byRef.get(l.key);
				if (prior !== undefined) roots[root(i)] = root(prior);
				else byRef.set(l.key, i);
			}
		});
		const groups = new Map<number, number[]>();
		facts.forEach((_, i) => {
			const k = root(i);
			const g = groups.get(k);
			if (g) g.push(i);
			else groups.set(k, [i]);
		});
		for (const indexes of groups.values()) {
			// Board-only records may enrich an explicitly linked task, but never establish chat ownership.
			if (!indexes.some(i => facts[i]!.owned)) continue;
			const first = facts[indexes[0]!]!;
			const actions = new Map<string, Action>();
			const details = new Set<string>();
			const refs = new Set<string>();
			for (const i of indexes) {
				const { f, chat } = facts[i]!;
				details.add(`${chat ? `${chat.name} · ` : ""}${f.state}${f.title !== first.f.title ? `: ${f.title}` : ""}`);
				if (chat) {
					const a = action(chat, undefined, f.id.startsWith("helper:") ? f.id.slice(7) : undefined);
					actions.set(a.key, a);
				}
				for (const l of links[i]!) {
					refs.add(l.label);
					const url = l.url;
					if (url && (!actions.has(l.key) || url.includes("/pull/")))
						actions.set(l.key, { key: l.key, name: l.label, run: () => this.source.link(url) });
				}
			}
			rows.push({
				id: `work:${first.id}`,
				title: first.f.title,
				section: first.f.executing
					? "What’s running"
					: indexes.every(i => facts[i]!.f.finished)
						? "Finished"
						: "In flight",
				detail: [...refs, ...details].join(" · "),
				actions: [...actions.values()],
			});
		}
		const files = this.changes.stand.count();
		if (files && chat.id === this.source.changesOwner())
			rows.push({
				id: "diffs",
				title: "Changed files",
				detail: `This chat · ${files} ${files === 1 ? "file" : "files"}`,
				section: "Finished",
				actions: [{ key: "diffs", name: "Open diffs", run: this.showDiff }],
			});
		return sections.flatMap(s => rows.filter(r => r.section === s));
	});
	readonly #groups = computed(() => sections.map(section => this.#rows().filter(r => r.section === section)));
	readonly #at = () => {
		const rows = this.#rows();
		const i = rows.findIndex(r => r.id === this.#pick());
		return i >= 0 ? i : Math.min(this.#last, rows.length - 1);
	};
	#select(i: number) {
		const row = this.#rows()[i];
		if (row) {
			this.#last = i;
			this.#titleTop.set(0);
			this.#pick.set(row.id);
			this.#action.set(0);
		}
	}
	#toggleArchive() {
		const saved = !this.#archive();
		const chat = saved
			? this.#closed()[0]
			: (this.source.live().find(c => c.id === this.source.current()) ?? this.source.live()[0]);
		if (chat) this.#chooseChat(chat.id, saved);
	}
	#chooseChat(id: string, saved: boolean) {
		this.#selection.set({ id, saved });
		this.#last = 0;
		this.#pick.set("");
		this.#titleTop.set(0);
		this.#action.set(0);
	}
	readonly stand: Stand = {
		count: () => (this.#diff() ? this.changes.stand.count() : this.#chats().length),
		picked: () =>
			this.#diff() ? this.changes.stand.picked() : this.#chats().findIndex(c => c.id === this.#chat()?.id),
		view: (i): StandView => {
			if (this.#diff()) return this.changes.stand.view(i);
			const c = this.#chats()[i]!;
			const waiting = !!c.questions?.length || c.state === "waiting";
			const shape = chatShape(c.id);
			return {
				name: cleanLabel(c.name),
				shape: shape === "pines" ? "pine" : shape,
				size: 1,
				grown: 1,
				lit: waiting,
				fact: waiting ? "needs you" : c.state === "running" ? "running" : this.#archive() ? "saved" : "idle",
				status: waiting ? "waiting" : c.state === "running" ? "running" : "done",
			};
		},
		pick: i => {
			if (this.#diff()) return this.changes.stand.pick(i);
			this.#projectsOpen.set(false);
			const chat = this.#chats()[i];
			if (!chat || chat.id === this.#chat()?.id) return;
			this.#chooseChat(chat.id, this.#archive());
		},
	};
	stamp = () => {
		if (this.#diff()) return { left: ["Changed files"], right: ["F7/F8 files · Esc back", "Esc back"] };
		if (this.#onProjects()) return this.#projects.stamp();
		const [flight, waiting, running] = this.#groups().map(group => group.length);
		const blocked = this.#chat()?.state === "waiting";
		const label = waiting
			? `! NEEDS YOU  ${waiting} question${waiting === 1 ? "" : "s"} waiting below`
			: blocked
				? "! NEEDS YOU  This chat is waiting"
				: running
					? `● RUNNING  ${running} job${running === 1 ? "" : "s"}`
					: flight
						? `● IN FLIGHT  ${flight} work item${flight === 1 ? "" : "s"}`
						: "○ ALL QUIET";
		return {
			left: [label, label.split("  ")[0]!],
			right: ["F7/F8 chats · ↑↓ rows · ←→ actions · Enter open", "F7/F8 chats · ↑↓ rows", "F7/F8 chats"],
			attention: !!waiting || blocked,
		};
	};
	open() {
		const ctl = new AbortController();
		const scope = this.source.historyScope?.() ?? this.source.current();
		if (scope !== this.#historyScope) this.#saved.set([]);
		this.#historyScope = scope;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			await Promise.all([
				this.source
					.saved(ctl.signal, chats => {
						if (ctl.signal.aborted) return;
						// The scan publishes prefixes. Absence from one isn't evidence that the selected journal is gone.
						const pick = this.#selection.peek();
						const held = pick?.saved && this.#saved.peek().find(c => c.id === pick.id);
						this.#saved.set(held && !chats.some(c => c.id === held.id) ? [...chats, held] : chats);
					})
					.then(
						saved => {
							if (!ctl.signal.aborted) {
								const pick = this.#selection.peek();
								if (
									pick?.saved &&
									!saved.some(c => c.id === pick.id) &&
									!this.source.live().some(c => c.id === pick.id)
								)
									this.#chooseChat(this.source.current(), false);
								this.#saved.set(saved);
								this.#error.set("");
							}
						},
						() => {
							if (!ctl.signal.aborted) this.#error.set("Could not read saved chats.");
						},
					),
				this.source.board(ctl.signal).then(
					board => {
						if (!ctl.signal.aborted) this.#board.set(board);
					},
					() => {
						if (!ctl.signal.aborted)
							this.#board.set({ config: {}, facts: [], warning: "Could not read work board configuration." });
					},
				),
			]);
			if (!ctl.signal.aborted) {
				this.#loading.set(false);
				timer = setTimeout(read, 15000);
			}
		};
		this.#loading.set(true);
		this.#board.set({ config: {}, facts: [] });
		void read();
		const closeProjects = this.#projects.open();
		return () => {
			closeProjects();
			ctl.abort();
			clearTimeout(timer);
		};
	}
	scroll = (by: number) => {
		if (this.#diff() || this.#onProjects() || this.#overflows || !by) return false;
		const rows = this.#rows();
		const at = this.#at();
		const current = this.#titleWindow;
		if (current.id === rows[at]?.id) {
			// Read a clipped title a screenful at a time; never skip text on a fast wheel.
			const next = Math.max(
				0,
				Math.min(current.max, current.top + Math.sign(by) * Math.min(Math.abs(by), current.lines)),
			);
			if (next !== current.top) {
				this.#titleTop.set(next);
				return true;
			}
		}
		const next = Math.max(0, Math.min(rows.length - 1, at + by));
		if (next !== at) this.#select(next);
		return true;
	};
	key: ScenePage["key"] = key => {
		if (this.#diff() || this.#onProjects()) {
			if (key.id === "escape" || key.id === "backspace") return this.back();
			return !this.#diff() && !!this.#projects.key(key);
		}
		if (key.id === "p" && this.#projects.available()) {
			this.#projectsOpen.set(true);
			return true;
		}
		if (key.id === "s" && this.#closed().length) {
			this.#toggleArchive();
			return true;
		}
		const at = this.#at(),
			row = this.#rows()[at];
		if (!row) return false;
		if (key.id === "pageUp" || key.id === "pageDown") return this.scroll(key.id === "pageUp" ? -8 : 8);
		if (key.id === "up" || key.id === "down") {
			const step = key.id === "up" ? -1 : 1;
			this.#select(Math.max(0, Math.min(this.#rows().length - 1, at + step)));
			return true;
		}
		if (key.id === "left" || key.id === "right") {
			this.#action.update(i => Math.max(0, Math.min(row.actions.length - 1, i + (key.id === "left" ? -1 : 1))));
			return true;
		}
		if (key.id !== "enter") return false;
		this.#pick.set(row.id);
		this.#last = at;
		row.actions[Math.min(this.#action(), row.actions.length - 1)]?.run();
		return true;
	};
	body: ScenePage["body"] = view => {
		const { width, theme } = view;
		const quiet = (s: string) => theme.fg("muted", s);
		if (this.#diff()) {
			const { rows } = this.changes.body(view);
			return {
				rows: [quiet("‹ Kiosk   ·   Changed files   ·   Esc back"), "", ...rows],
				actions: [{ row: 0, col: 0, width, run: () => this.back() }],
			};
		}
		if (this.#onProjects()) {
			const { rows, actions = [], reveal } = this.#projects.body(view);
			return {
				rows: [quiet(truncate("‹ Kiosk   ·   Project Manager   ·   Esc back", width)), "", ...rows],
				actions: [
					{ row: 0, col: 0, width, run: () => this.back() },
					...actions.map(action => ({ ...action, row: action.row + 2 })),
				],
				reveal: reveal && [reveal[0] + 2, reveal[1] + 2],
			};
		}
		const rows: string[] = [],
			actions: NonNullable<PageBody["actions"]>[number][] = [];
		const list = this.#rows();
		const at = this.#at();
		const picked = list[at];
		this.#titleWindow = { id: "", top: 0, lines: 0, max: 0 };
		const notes = [
			this.#error(),
			this.#projects.problem(),
			this.#board().warning,
			this.#loading() && "Reading work sources…",
		].filter((s): s is string => !!s);
		const groups = this.#groups();
		const grid = width >= 56;
		const gap = 3;
		const cellWidth = grid ? Math.floor((width - gap) / 2) : width;
		const selected = picked ? sections.indexOf(picked.section) : -1;
		const detail = picked ? wrap(cleanLabel(picked.detail), Math.max(1, cellWidth - 4)) : [];
		const title = picked ? wrap(cleanLabel(picked.title), Math.max(1, cellWidth - 2)) : [];
		const links: { text: string; run(): void }[] = [];
		if (this.#projects.available())
			links.push({
				text: `P · Project Manager (${this.#projects.summary()})`,
				run: () => this.#projectsOpen.set(true),
			});
		if (this.#closed().length)
			links.push({
				text: this.#archive() ? "S · Back to live chats" : `S · Saved chats (${this.#closed().length})`,
				run: () => this.#toggleArchive(),
			});
		const bands = grid ? 2 : 4;
		// Optional status never displaces a heading or the selected title.
		const spare = Math.max(0, view.height - bands - 1);
		const foot = Math.min(spare, notes.length + links.length);
		const separator = grid && view.height - foot >= 8 ? 1 : 0;
		const height = Math.max(bands + 1, view.height - foot - separator);
		const slots = [0, 0, 0, 0];
		if (grid) {
			const top = Math.floor(height / 2) + Number(height % 2 === 1 && selected < 2);
			for (let i = 0; i < 4; i++) slots[i] = Math.max(0, (i < 2 ? top : height - top) - 1);
		} else {
			const limits = groups.map((items, i) =>
				Math.max(
					1,
					items.length + (i === selected ? title.length - 1 + detail.length + picked!.actions.length : 0),
				),
			);
			let available = Math.max(0, height - bands);
			if (selected >= 0) {
				slots[selected] = Math.min(available, 2, limits[selected]!);
				available -= slots[selected]!;
			}
			const order = [selected, 0, 1, 2, 3].filter((i, n, order) => i >= 0 && order.indexOf(i) === n);
			while (available && order.some(i => slots[i]! < limits[i]!)) {
				for (const i of order)
					if (available && slots[i]! < limits[i]!) {
						slots[i]!++;
						available--;
					}
			}
		}
		const draw = (si: number, y: number, x: number) => {
			const items = groups[si]!;
			const section = sections[si]!;
			const heading = theme.style("strong", theme.fg(si === 1 && items.length ? "warning" : "accent", section));
			const budget = slots[si]!;
			const cursor = picked ? items.indexOf(picked) : -1;
			const active = cursor >= 0 && picked;
			const count = active && items.length > budget ? `${cursor + 1}/${items.length}` : String(items.length);
			const chosen = active ? Math.min(this.#action(), active.actions.length - 1) : 0;
			const chosenAction = active && active.actions[chosen];
			const actionLines = active ? Math.min(active.actions.length, Math.max(0, budget - 1)) : 0;
			const titleLines = active ? Math.min(title.length, budget - actionLines) : 0;
			const max = titleLines ? title.length - titleLines : 0;
			const top = active ? Math.min(this.#titleTop(), max) : 0;
			if (active) this.#titleWindow = { id: active.id, top, max, lines: titleLines };
			const hint = active && max > 0 ? (top < max ? " · PgDn ↓" : " · PgUp ↑") : "";
			const compactAction = !actionLines && chosenAction ? `  → ${cleanLabel(chosenAction.name)}` : "";
			const cell = [truncate(`${heading}  ${quiet(count + hint)}${compactAction}`, cellWidth)];
			if (!items.length && budget) cell.push(quiet(truncate(`  ${empty[si]}`, cellWidth)));
			const detailLines = active ? Math.min(detail.length, budget - actionLines - titleLines) : 0;
			const visible = Math.min(items.length, budget - actionLines - detailLines - Math.max(0, titleLines - 1));
			const first = active ? Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible)) : 0;
			for (let k = first; k < first + visible; k++) {
				const row = items[k]!;
				const line = (text: string, j = 0) => {
					actions.push({
						row: y + cell.length,
						col: x,
						width: cellWidth,
						run: () => {
							const index = this.#rows().findIndex(item => item.id === row.id);
							if (index < 0) return;
							this.#select(index);
							this.#action.set(j);
							row.actions[j]?.run();
						},
					});
					cell.push(truncate(text, cellWidth));
				};
				if (k !== cursor) {
					line("  " + cleanLabel(row.title));
					continue;
				}
				for (const [n, text] of title.slice(top, top + titleLines).entries())
					line((n ? "  " : theme.fg("accent", "› ")) + theme.style("strong", text));
				for (const text of detail.slice(0, detailLines)) line("    " + quiet(text));
				const start = Math.max(0, Math.min(chosen - actionLines + 1, row.actions.length - actionLines));
				for (let j = start; j < start + actionLines; j++)
					line(`    ${j === chosen ? theme.fg("accent", "→") : "·"} ${cleanLabel(row.actions[j]!.name)}`, j);
			}
			return cell;
		};
		for (let i = 0; i < sections.length; i += grid ? 2 : 1) {
			const left = draw(i, rows.length, 0);
			if (!grid) {
				rows.push(...left);
				continue;
			}
			const right = draw(i + 1, rows.length, cellWidth + gap);
			for (let j = 0; j <= slots[i]!; j++)
				rows.push(padTo(left[j] ?? "", cellWidth) + quiet(" │ ") + (right[j] ?? ""));
			if (i === 0 && separator)
				rows.push(quiet("─".repeat(cellWidth + 1) + "┼" + "─".repeat(width - cellWidth - 2)));
		}
		for (const { text, run } of links.slice(0, Math.max(0, view.height - rows.length))) {
			actions.push({ row: rows.length, col: 0, width: Math.min(text.length, width), run });
			rows.push(quiet(truncate(text, width)));
		}
		rows.push(...notes.slice(0, Math.max(0, view.height - rows.length)).map(s => quiet(truncate(s, width))));
		// Below the minimum board height, the pane's own pager and wheel reveal the overflow.
		this.#overflows = rows.length > view.height;
		return { rows, actions };
	};
}
