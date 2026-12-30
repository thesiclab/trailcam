import { computed, signal, type Accessor, type UiNode } from "@thesiclab/trailcam-tui";
import { truncate, wrap } from "@thesiclab/trailcam-tui/text/width";
import { cleanLabel, type KioskChat, type Question, type WorkFact } from "../../trailcam/work-kiosk";
import { type BoardConfig, workLinks } from "../../trailcam/work-kiosk-board";
import type { PageBody, ScenePage, Stand, StandView } from "./page";

interface Source {
	live: Accessor<readonly KioskChat[]>;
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
const sections = ["Waiting on you", "In flight", "Finished"] as const;
const empty = ["No unanswered questions.", "No work in flight.", "No outcomes yet."];

export class KioskPage implements ScenePage {
	readonly #saved = signal<readonly KioskChat[]>([]);
	readonly #board = signal<{ config: BoardConfig; facts: WorkFact[]; warning?: string }>({ config: {}, facts: [] });
	readonly #error = signal("");
	readonly #loading = signal(false);
	readonly #pick = signal("");
	readonly #action = signal(0);
	readonly #diff = signal(false);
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
		const facts = [
			...chats.flatMap(chat => (chat.work ?? []).map(f => ({ f, id: `${chat.id}:${f.id}`, chat }))),
			...board.facts.map(f => ({ f, id: f.id, chat: undefined })),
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
				section: indexes.every(i => facts[i]!.f.finished) ? "Finished" : "In flight",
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
	key: ScenePage["key"] = key => {
		if (this.#diff()) return (key.id === "escape" || key.id === "backspace") && this.back();
		const at = this.#at(),
			row = this.#rows()[at];
		if (!row) return false;
		if (key.id === "up" || key.id === "down") {
			this.#select(Math.max(0, Math.min(this.#rows().length - 1, at + (key.id === "up" ? -1 : 1))));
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
		let reveal: PageBody["reveal"];
		const list = this.#rows();
		const at = this.#at();
		let index = 0;
		sections.forEach((section, si) => {
			if (rows.length) rows.push("");
			const items = list.filter(r => r.section === section);
			rows.push(
				`${theme.style("strong", theme.fg(si === 0 && items.length ? "warning" : "accent", section))}  ${quiet(String(items.length))}`,
			);
			if (!items.length) rows.push(quiet(`  ${empty[si]}`));
			for (const row of items) {
				const i = index++,
					sel = i === at,
					start = rows.length;
				const title = cleanLabel(row.title);
				const mark = sel ? theme.fg("accent", "› ") : "  ";
				rows.push(mark + (sel ? theme.style("strong", truncate(title, width - 2)) : truncate(title, width - 2)));
				const run = () => {
					this.#select(i);
					row.actions[0]?.run();
				};
				let actionStart: number | undefined;
				if (sel) {
					if (row.section === "Waiting on you" && truncate(title, width - 2) !== title) {
						rows.splice(start, 1, ...wrap(title, width - 2).map((s, k) => (k === 0 ? mark : "  ") + s));
					}
					for (const s of wrap(cleanLabel(row.detail), Math.max(1, width - 4))) rows.push("    " + quiet(s));
					actionStart = rows.length;
					row.actions.forEach((a, j) => {
						actions.push({
							row: rows.length,
							col: 0,
							width,
							run: () => {
								this.#select(i);
								this.#action.set(j);
								a.run();
							},
						});
						rows.push(
							`    ${j === this.#action() ? theme.fg("accent", "→") : "·"} ${truncate(cleanLabel(a.name), Math.max(1, width - 6))}`,
						);
					});
					const chosen = actionStart + Math.min(row.actions.length - 1, this.#action());
					reveal =
						chosen - start >= view.height - 1
							? [chosen, chosen + 2]
							: [i === 0 ? 0 : start, Math.min(rows.length + 1, chosen + 2)];
				} else rows.push(`    ${quiet(truncate(cleanLabel(row.detail), Math.max(1, width - 4)))}`);
				for (let y = start; y < (actionStart ?? rows.length); y++) actions.push({ row: y, col: 0, width, run });
			}
		});
		if (this.#loading()) rows.push("", quiet("Reading work sources…"));
		for (const note of [this.#error(), this.#board().warning]) if (note) rows.push(theme.fg("warning", note));
		return {
			rows,
			actions,
			reveal: this.#loading() && this.#pick() && list[at]?.id !== this.#pick() ? undefined : reveal,
		};
	};
}
