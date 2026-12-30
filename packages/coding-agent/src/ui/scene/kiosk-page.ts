import { computed, signal, type Accessor, type UiNode } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { cleanLabel, type KioskChat, type Question, type WorkFact } from "../../trailcam/work-kiosk";
import { type BoardConfig, workLinks } from "../../trailcam/work-kiosk-board";
import type { OpenJob } from "./home-page";
import type { PageBody, ScenePage, Stand, StandView } from "./page";

interface Source {
	live: Accessor<readonly (KioskChat & Partial<Pick<OpenJob, "state">>)[]>;
	request?: Accessor<UiNode | undefined>;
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
	readonly #board = signal<{ config: BoardConfig; facts: WorkFact[]; warning?: string }>({ config: {}, facts: [] });
	readonly #error = signal("");
	readonly #loading = signal(false);
	readonly #pick = signal("");
	readonly #action = signal(0);
	readonly #diff = signal(false);
	readonly #titleTop = signal(0);
	#titleWindow = { id: "", top: 0, lines: 0, max: 0 };
	#last = 0;
	constructor(
		private readonly source: Source,
		readonly changes: ScenePage,
	) {}
	readonly holds = () => this.source.request?.();
	showDiff = () => this.#diff.set(true);
	back = () => {
		if (!this.#diff.peek()) return false;
		this.#diff.set(false);
		return true;
	};
	readonly #rows = computed((): Row[] => {
		const live = this.source.live(),
			ids = new Set(live.map(c => c.id));
		const rows: Row[] = [];
		const action = (chat: KioskChat, q?: Question, helper?: string): Action => ({
			key: `chat:${chat.id}:${helper ?? ""}`,
			name: q ? `Reply in ${chat.name}` : helper ? `Helper ${helper}` : chat.name,
			run: () => this.source.chat(chat, q, helper),
		});
		for (const chat of live) {
			if (chat.state === "running")
				rows.push({
					id: `run:${chat.id}`,
					title: chat.name,
					detail: "Running chat",
					section: "What’s running",
					actions: [action(chat)],
				});
		}
		const chats = [...live, ...this.#saved().filter(c => !ids.has(c.id))];
		for (const chat of chats)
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
		const published = new Set(live.flatMap(c => (c.work ?? []).flatMap(f => (f.feedId ? [f.feedId] : []))));
		const facts = [
			...chats.flatMap(chat => (chat.work ?? []).map(f => ({ f, id: `${chat.id}:${f.id}`, chat }))),
			...board.facts.filter(f => !published.has(f.id)).map(f => ({ f, id: f.id, chat: undefined })),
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
		if (files)
			rows.push({
				id: "diffs",
				title: "Changed files",
				detail: `This chat · ${files} ${files === 1 ? "file" : "files"}`,
				section: "Finished",
				actions: [{ key: "diffs", name: "Open diffs", run: this.showDiff }],
			});
		return sections.flatMap(s => rows.filter(r => r.section === s));
	});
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
	readonly stand: Stand = {
		count: () => (this.#diff() ? this.changes.stand.count() : this.#rows().length),
		picked: () => (this.#diff() ? this.changes.stand.picked() : this.#at()),
		view: (i): StandView => {
			if (this.#diff()) return this.changes.stand.view(i);
			const r = this.#rows()[i]!;
			return {
				name: r.title,
				fact: r.section,
				tracked: r.section === "In flight",
				shape: r.section === "Waiting on you" ? "sign" : "pine",
				status: r.section === "Waiting on you" ? "waiting" : r.section === "Finished" ? "done" : "running",
				lit: r.section === "Waiting on you",
				size: 0.8,
				grown: 1,
			};
		},
		pick: i => (this.#diff() ? this.changes.stand.pick(i) : this.#select(i)),
	};
	open() {
		const ctl = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			await Promise.all([
				this.source
					.saved(ctl.signal, chats => {
						if (!ctl.signal.aborted) this.#saved.set(chats);
					})
					.then(
						saved => {
							if (!ctl.signal.aborted) {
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
		this.#saved.set([]);
		void read();
		return () => {
			ctl.abort();
			clearTimeout(timer);
		};
	}
	scroll = (by: number) => {
		if (this.#diff() || !by) return false;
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
		if (this.#diff()) return (key.id === "escape" || key.id === "backspace") && this.back();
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
		row.actions[this.#action()]?.run();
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
		const rows: string[] = [],
			actions: NonNullable<PageBody["actions"]>[number][] = [];
		const list = this.#rows();
		const at = this.#at();
		const picked = list[at];
		this.#titleWindow = { id: "", top: 0, lines: 0, max: 0 };
		const notes = [this.#error(), this.#board().warning, this.#loading() && "Reading work sources…"].filter(
			(s): s is string => !!s,
		);
		const groups = sections
			.slice(0, Math.max(3, view.height))
			.map(section => list.filter(r => r.section === section));
		const detail = picked ? wrap(cleanLabel(picked.detail), Math.max(1, width - 4)) : [];
		const title = picked ? wrap(cleanLabel(picked.title), Math.max(1, width - 2)) : [];
		const selected = groups.findIndex(items => picked && items.includes(picked));
		// Reserve the headings first. Share the rest among sections that have more to show.
		const limits = groups.map((items, i) =>
			Math.max(1, items.length + (i === selected ? title.length - 1 + detail.length + picked!.actions.length : 0)),
		);
		const slots = groups.map(() => 0);
		let spare = Math.max(0, view.height - groups.length - notes.length);
		if (selected >= 0 && spare > 0) {
			// Keep the selection and its action together before lending space to previews.
			slots[selected] = Math.min(spare, picked?.actions.length ? 2 : 1, limits[selected]!);
			spare -= slots[selected]!;
		}
		const order = [selected, ...groups.map((_, i) => i).filter(i => i !== selected)].filter(i => i >= 0);
		while (spare > 0 && order.some(i => slots[i]! < limits[i]!)) {
			for (const i of order) {
				if (!spare || slots[i]! >= limits[i]!) continue;
				slots[i]!++;
				spare--;
			}
		}
		let offset = 0;
		groups.forEach((items, si) => {
			const section = sections[si]!;
			const heading = theme.style(
				"strong",
				theme.fg(section === "Waiting on you" && items.length ? "warning" : "accent", section),
			);
			const budget = slots[si]!;
			const cursor = at - offset;
			const active = si === selected && picked;
			const count = active && items.length > budget ? `${cursor + 1}/${items.length}` : String(items.length);

			const chosen = this.#action();
			const chosenAction = active && active.actions[chosen];
			const actionLines = active ? Math.min(active.actions.length, Math.max(0, budget - 1)) : 0;
			const titleLines = active ? Math.min(title.length, budget - actionLines) : 0;
			const top = active ? Math.min(this.#titleTop(), Math.max(0, title.length - titleLines)) : 0;
			const max = titleLines ? title.length - titleLines : 0;
			if (active) this.#titleWindow = { id: active.id, top, max, lines: titleLines };
			const hint = active && max > 0 ? (top < max ? " · PgDn ↓" : " · PgUp ↑") : "";
			const compactAction = !actionLines && chosenAction ? `  → ${cleanLabel(chosenAction.name)}` : "";
			rows.push(truncate(`${heading}  ${quiet(count + hint)}${compactAction}`, width));
			if (!items.length && budget) rows.push(quiet(`  ${empty[si]}`));
			const detailLines = active ? Math.min(detail.length, budget - actionLines - titleLines) : 0;
			const visible = Math.min(items.length, budget - actionLines - detailLines - Math.max(0, titleLines - 1));
			const first = active ? Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible)) : 0;
			for (let k = first; k < first + visible; k++) {
				const row = items[k]!;
				const i = offset + k;
				const line = (text: string, j = 0) => {
					actions.push({
						row: rows.length,
						col: 0,
						width,
						run: () => {
							this.#select(i);
							this.#action.set(j);
							row.actions[j]?.run();
						},
					});
					rows.push(text);
				};
				if (i !== at) {
					line("  " + truncate(cleanLabel(row.title), Math.max(1, width - 2)));
					continue;
				}
				for (const [n, s] of title.slice(top, top + titleLines).entries())
					line((n ? "  " : theme.fg("accent", "› ")) + theme.style("strong", s));
				for (const s of detail.slice(0, detailLines)) line("    " + quiet(s));
				const start = Math.max(0, Math.min(chosen - actionLines + 1, row.actions.length - actionLines));
				for (let j = start; j < start + actionLines; j++) {
					line(
						`    ${j === chosen ? theme.fg("accent", "→") : "·"} ${truncate(cleanLabel(row.actions[j]!.name), Math.max(1, width - 6))}`,
						j,
					);
				}
			}
			offset += items.length;
		});
		rows.push(...notes.slice(0, Math.max(0, view.height - rows.length)).map(s => theme.fg("muted", s)));
		return { rows, actions };
	};
}
