import { decodeKey } from "@thesiclab/trailcam-tui/driver/input/keys";
import type { ExtensionUIContext } from "../../extensibility/extensions/types";
import { type Content, display, kindOf, kinds, type ListedKind, type Match, searchText } from "./content";
import type { PageEditor } from "./pages";

const back = "Back";
const next = "Next page";
const prev = "Previous page";
export async function pickDocument(ui: ExtensionUIContext, content: Content, kind: ListedKind) {
	const cursors = [0];
	for (;;) {
		const page = await content.list(kind, cursors.at(-1)!);
		const names = page.items.map(item => `${display(item.title).replace(/\s+/gu, " ")} · ${item.id}`);
		const selected = await ui.select(`Essence • ${kinds[kind]}${names.length ? "" : " (empty)"}`, [
			...names,
			...(page.next !== null ? [next] : []),
			...(cursors.length > 1 ? [prev] : []),
			back,
		]);
		if (!selected || selected === back) return;
		if (selected === next && page.next !== null) cursors.push(page.next);
		else if (selected === prev) cursors.pop();
		else return page.items[names.indexOf(selected)]?.id;
	}
}

/** A local fullscreen pager: scrolls `body`, returns an accepted key or `back`. */
function pager(
	ui: ExtensionUIContext,
	title: string,
	summary: string,
	actions: string,
	body: string,
	accept: (key: string) => boolean,
	signal?: AbortSignal,
) {
	return ui.custom<string>(
		(host, theme, _bindings, done) => {
			let top = 0,
				cols = 0,
				rows: string[] = [],
				height = 1;
			return {
				render(width) {
					if (cols !== width) {
						cols = width;
						rows = Bun.wrapAnsi(body, Math.max(1, width), {
							hard: true,
							trim: false,
						}).split("\n");
					}
					const header = [theme.bold(`Essence • ${title}`), ...(summary ? [summary] : []), actions, ""];
					height = Math.max(1, host.size().rows - header.length - 2);
					top = Math.max(0, Math.min(top, rows.length - height));
					return [...header, ...rows.slice(top, top + height)];
				},
				handleInput(raw) {
					const key = decodeKey(raw, {
						kitty: true,
						backspaceIsCtrl: false,
					})?.id;
					if (!key) return;
					if (key === "escape" || key === "q") return done(back);
					if (accept(key)) return done(key);
					if (["j", "down", "k", "up", "space", "pageDown", "pageUp"].includes(key)) {
						top +=
							key === "j" || key === "down"
								? 1
								: key === "k" || key === "up"
									? -1
									: key === "pageUp"
										? -height
										: height;
						host.requestRender();
					}
				},
			};
		},
		{ overlay: true, fullscreen: true, signal },
	);
}

/** One match's section (or the whole file when it has no heading), then on `f` the whole file from there. */
async function openMatch(ui: ExtensionUIContext, content: Content, writable: boolean, m: Match) {
	if (m.section === null) return openDocument(ui, content, m.id, writable);
	const found = await content.section(m.id, m.section);
	const where = `${m.id} § ${display(m.section).replace(/\s/gu, " ")}`;
	if (!found.length) {
		ui.notify(`No section ${where} any more. Opening the whole file.`, "info");
		return openDocument(ui, content, m.id, writable);
	}
	let s = found[0];
	if (found.length > 1) {
		const labels = found.map(f => `line ${f.line}`);
		const picked = await ui.select(`Essence • ${found.length} sections are headed ${where}`, [...labels, back]);
		s = found[labels.indexOf(picked ?? "")];
	}
	if (!s) return;
	const key = await pager(
		ui,
		`${where} · line ${s.line}`,
		s.truncated ? "Only the first page of this section is shown." : "",
		"↑↓ scroll · f whole file · Esc back",
		s.text,
		key => key === "f",
	);
	if (key === "f") await openDocument(ui, content, m.id, writable, s.cursor);
}

/** Search all memory and page through exact quotes. Matches stay local: nothing is sent to a model. */
export async function searchMemory(ui: ExtensionUIContext, content: Content, openable = false, writable = false) {
	let query = (await ui.input("Search memory • a word or phrase"))?.trim();
	while (query) {
		const cursors = [0];
		for (;;) {
			const page = await content.search(query, cursors.at(-1)!);
			const open = openable && page.items.length > 0;
			const key = await pager(
				ui,
				`Search memory · page ${cursors.length}`,
				`Search: ${display(query).replace(/\s/gu, " ")}`,
				[
					"↑↓ scroll",
					...(open ? ["o open a section"] : []),
					...(page.next !== null ? ["n next"] : []),
					...(cursors.length > 1 ? ["p previous"] : []),
					"/ new search",
					"Esc back",
				].join(" · "),
				searchText(query, page),
				key =>
					(key === "o" && open) ||
					(key === "n" && page.next !== null) ||
					(key === "p" && cursors.length > 1) ||
					key === "/",
			);
			if (key === "o") {
				const places = new Map<string, Match>();
				for (const m of page.items) {
					const label = m.section === null ? m.file : `${m.file} § ${m.section}`;
					if (!places.has(label)) places.set(label, m);
				}
				const labels = [...places.keys()].map(l => display(l).replace(/\s/gu, " "));
				const picked = await ui.select("Essence • Open a section", [...labels, back]);
				const m = [...places.values()][labels.indexOf(picked ?? "")];
				if (m) await openMatch(ui, content, writable, m);
			} else if (key === "n") cursors.push(page.next!);
			else if (key === "p") cursors.pop();
			else if (key === "/") break;
			else return;
		}
		query = (await ui.input("Search memory • a word or phrase"))?.trim();
	}
}

async function editDocument(ui: ExtensionUIContext, edits: PageEditor, id: string) {
	const snapshot = await edits.open(id);
	let title = `Edit ${id}`;
	let draft = snapshot.text;
	while (!edits.signal.aborted && edits.active()) {
		const next = await ui.editor(title, draft, { hostOnly: true, signal: edits.signal }, { document: true });
		if (next === undefined || next === snapshot.text) return "";
		if (edits.signal.aborted || !edits.active()) return "Not saved: editing requires the original, unshared session.";
		try {
			await snapshot.save(next);
			return "Saved.";
		} catch (error) {
			// Keep the draft for copying, but never rebase it onto another writer's revision.
			draft = next;
			title = `Save not confirmed: ${display(error instanceof Error ? error.message : "Unavailable.")} Copy your draft, cancel and reopen the page.`;
		}
	}
	return "";
}

/** `start`: a byte cursor to begin at, such as a section's heading; `p` still pages back to there. */
export async function openDocument(
	ui: ExtensionUIContext,
	content: Content,
	id: string,
	writable: boolean,
	start = 0,
	edits?: PageEditor,
) {
	const parent: string[] = [];
	let cursors = [start],
		status = "",
		query: string | undefined,
		base: string | undefined;
	for (;;) {
		const kind = kindOf(id);
		const page = await content.read(id, cursors.at(-1)!, query);
		if (base && base !== page.hash) throw new Error("This document changed while you were paging. Open it again.");
		base = page.hash;
		const links = page.links.filter(link => kindOf(link) === "stroke" || kindOf(link) === "brush");
		const triggers = writable && kind === "landscape" && !!page.triggers;
		const editable = await edits?.editable(id);
		const undo = editable && edits?.hasUndo(id);
		const title = `${id}${kind === "stroke" || kind === "brush" ? " · description only" : ""} · page ${cursors.length}`;
		const summary = query
			? `Search: ${display(query)}`
			: page.triggers
				? `Triggers: ${page.triggers.map(display).join(", ") || "none"}`
				: "";
		const actions = [
			"↑↓ scroll",
			...(page.next !== null ? ["n next"] : []),
			...(cursors.length > 1 ? ["p previous"] : []),
			...(kind === "month" ? ["/ search"] : []),
			...(links.length ? ["l links"] : []),
			...(triggers ? ["t edit triggers"] : []),
			...(editable ? ["e edit page"] : []),
			...(undo ? ["u undo edit"] : []),
			"Esc back",
		].join(" · ");
		const body = page.text || (query ? "No matching lines on this page." : "(empty)");
		const key = await pager(
			ui,
			title,
			[status, summary].filter(Boolean).join(" · "),
			actions,
			body,
			key =>
				(key === "n" && page.next !== null) ||
				(key === "p" && cursors.length > 1) ||
				(key === "/" && kind === "month") ||
				(key === "l" && links.length > 0) ||
				(key === "t" && triggers) ||
				(key === "e" && !!editable) ||
				(key === "u" && !!undo),
			edits?.signal,
		);
		status = "";
		if ((key === "e" || key === "u") && edits) {
			try {
				if (key === "e") status = await editDocument(ui, edits, id);
				else {
					await edits.undo(id);
					status = "Edit undone.";
				}
			} catch (error) {
				status = display(error instanceof Error ? error.message : "Edit unavailable.");
			}
			// Contents, length, triggers and even the active month can all change while editing.
			base = undefined;
			cursors = [0];
			continue;
		}
		if (key === "n") {
			cursors.push(page.next!);
			continue;
		}
		if (key === "p") {
			cursors.pop();
			continue;
		}
		if (key === "t") {
			const edit = await ui.editor("Landscape triggers • one per line", page.triggers!.map(display).join("\n"));
			if (edit !== undefined) {
				await content.triggers(
					id,
					page.hash,
					edit
						.split("\n")
						.map(t => t.trim())
						.filter(Boolean),
				);
				base = undefined;
			}
			continue;
		}
		if (key === "/") {
			const entered = await ui.input("Search this month • empty clears search");
			if (entered === undefined) continue;
			query = entered.trim() || undefined;
		} else if (key === "l") {
			const link = await ui.select("Open linked description (never executed)", [...links, back]);
			if (!link || !links.includes(link)) continue;
			parent.push(id);
			id = link;
			query = undefined;
		} else {
			const previous = parent.pop();
			if (!previous) return;
			id = previous;
			query = undefined;
		}
		cursors = [0];
		base = undefined;
	}
}

export async function browse(
	ui: ExtensionUIContext,
	content: Content,
	writable: boolean,
	sketches: boolean,
	append: boolean,
	stories: boolean,
	edits?: PageEditor,
) {
	const shown = (Object.keys(kinds) as ListedKind[]).filter(kind => kind !== "stories" || stories);
	for (;;) {
		const option = await ui.select(sketches ? "Essence • Sketchbook" : "Essence • Memory browser", [
			...(sketches ? [kinds.month] : shown.map(kind => kinds[kind])),
			...(sketches && append ? ["Append a sketch"] : []),
			back,
		]);
		if (!option || option === back) return;
		let id: string | undefined;
		if (option === "Append a sketch" && append) {
			const note = await ui.editor("Append a timestamped sketch to the current month");
			if (!note?.trim()) continue;
			id = await content.append(note);
			ui.notify(`Sketch appended to ${id}.`, "info");
		} else {
			const kind = shown.find(k => kinds[k] === option);
			if (kind) id = await pickDocument(ui, content, kind);
		}
		if (id) await openDocument(ui, content, id, writable, 0, edits);
	}
}
