/** Changes: every file that the calls in the chat changed, a tree for each, with its diff as its page. */
import { type Accessor, computed, signal } from "@thesiclab/trailcam-tui";
import { renderDiff, wrapDiffRow } from "@thesiclab/trailcam-tui/text/diff";
import { wrap } from "@thesiclab/trailcam-tui/text/width";
import type { Theme } from "@thesiclab/trailcam-tui/theme/contract";
import { isRecord } from "@thesiclab/trailcam-utils";
import * as path from "node:path";
import { changedPaths, type FileChangeDispatch } from "../../session/transcript/file-change-calls";
import type { AstEditToolDetails } from "../../tools/details/ast-edit";
import { diffStats, type EditToolDetails, type EditToolPerFileResult } from "../../tools/details/edit";
import type { WriteToolDetails } from "../../tools/details/write";
import { stampTime } from "../welcome/stamp";
import { displayPath } from "../tools/file-common";
import type { ToolCall } from "../transcript/tool-block";
import type { ScenePage } from "./page";

/** One thing done to a file. */
interface Change {
	readonly file: string;
	readonly at: number;
	/** In words, where there is no diff. */
	readonly note?: string;
	readonly diff?: string;
	/** The text of a written file: what it replaced is not known. */
	readonly written?: string;
}

function editChanges(file: string, details: EditToolDetails | EditToolPerFileResult, at: number): Change {
	const { diff, op, move } = details;
	const target = move ?? file;
	const note =
		op === "delete"
			? "Deleted"
			: move
				? `Moved from ${displayPath(file)}`
				: !diff && "diffOmitted" in details && details.diffOmitted
					? "Changed; the diff is too long to keep"
					: undefined;
	return { file: target, at, ...(diff ? { diff } : {}), ...(note ? { note } : {}) };
}

const lines = (text: string): string[] => (text ? text.replace(/\n$/, "").split("\n") : []);

function dispatchChanges({ tool, args, inner }: FileChangeDispatch, at: number): Change[] {
	const file = changedPaths({ tool, args })[0];
	if (!file) return [];
	if (tool === "write") return [{ file, at, written: typeof args.content === "string" ? args.content : "" }];
	return isRecord(inner) ? [editChanges(file, inner as unknown as EditToolDetails, at)] : [];
}

/** What `call` changed. An edit that failed in part still lists what landed. */
function changesOf(call: ToolCall, cwd: string): Change[] {
	const result = call.facts.result();
	if (call.facts.partial()) return [];
	const args = call.facts.args();
	const at = call.facts.settledAt() ?? call.calledAt;
	const details: unknown = result?.details;
	const absolute = (file: string): string => path.resolve(cwd, file);
	if (call.name === "changes")
		return isRecord(args) && Array.isArray(args.changes)
			? (args.changes as FileChangeDispatch[]).flatMap(change => dispatchChanges(change, at))
			: [];
	if (!result) return [];
	if (call.name === "write") {
		if (result.isError || !isRecord(args) || typeof args.path !== "string") return [];
		const { touchesNoFiles, resolvedPath } = (details ?? {}) as WriteToolDetails;
		if (touchesNoFiles || (!resolvedPath && args.path.includes("://"))) return [];
		const written = typeof args.content === "string" ? args.content : "";
		return [{ file: absolute(resolvedPath ?? args.path), at, written }];
	}
	if (!isRecord(details)) return [];
	if (call.name === "edit") {
		const edit = details as unknown as EditToolDetails;
		const files = edit.perFileResults ?? [];
		if (files.length > 0)
			return files.flatMap(file =>
				file.isError && !file.diff ? [] : [editChanges(absolute(file.sourcePath ?? file.path), file, at)],
			);
		const file = edit.path ?? (isRecord(args) && typeof args.path === "string" ? args.path : undefined);
		return file && (edit.diff || (edit.op && !result.isError)) ? [editChanges(absolute(file), edit, at)] : [];
	}
	if (call.name === "ast_edit") {
		const { applied, fileReplacements, cwd: base } = details as unknown as AstEditToolDetails;
		if (!applied) return [];
		return (fileReplacements ?? []).map(({ path: file, count }) => ({
			file: path.resolve(base ?? cwd, file),
			at,
			note: `${count} replacement${count === 1 ? "" : "s"}`,
		}));
	}
	return [];
}

export class ChangesPage implements ScenePage {
	readonly #files: Accessor<readonly { readonly file: string; readonly changes: readonly Change[] }[]>;
	readonly #pick = signal<string | undefined>(undefined);

	constructor(calls: Accessor<readonly ToolCall[]>, cwd: Accessor<string>) {
		this.#files = computed(() => {
			const files = new Map<string, Change[]>();
			for (const call of calls())
				for (const change of changesOf(call, cwd())) {
					const of = files.get(change.file);
					if (of) of.push(change);
					else files.set(change.file, [change]);
				}
			return [...files].map(([file, changes]) => ({ file, changes }));
		});
	}

	readonly #at = (): number => {
		const files = this.#files();
		return Math.min(
			files.length - 1,
			Math.max(
				0,
				files.findIndex(({ file }) => file === this.#pick()),
			),
		);
	};

	#counts(index: number): { readonly added: number; readonly removed: number; readonly written: number } {
		let added = 0;
		let removed = 0;
		let written = 0;
		for (const { diff, written: whole } of this.#files()[index]!.changes) {
			const stats = diffStats(diff ?? "");
			added += stats.added;
			removed += stats.removed;
			// The last write says how long the file is now.
			if (whole !== undefined) written = lines(whole).length;
		}
		return { added, removed, written };
	}

	readonly stand = {
		count: () => this.#files().length,
		picked: this.#at,
		view: (index: number) => {
			const { added, removed, written } = this.#counts(index);
			const diffs = added + removed > 0 ? `+${added} -${removed}` : "";
			const fact = [written > 0 ? `${written} lines` : "", diffs].filter(Boolean).join(" ") || "changed";
			const name = path.basename(this.#files()[index]!.file);
			const size = Math.min(1, 0.35 + (added + removed + written) / 22);
			return { name, fact, size, grown: 1, lit: false, status: "done" as const, shape: "pine" as const };
		},
		pick: (index: number) => this.#pick.set(this.#files()[index]?.file),
	};

	flag = (): string => String(this.#files().length || "");

	/** The open page as it was drawn last: a long diff is not made again for each frame. */
	#drawn:
		| { readonly changes: readonly Change[]; readonly width: number; readonly theme: Theme; rows: string[] }
		| undefined;

	body: ScenePage["body"] = ({ width, theme }) => {
		const index = this.#at();
		const picked = this.#files()[index];
		if (!picked)
			return {
				rows: wrap(
					"No files changed yet. Each changed file will stand here as a tree: more lines, taller tree.",
					width,
				),
			};
		const { changes, file } = picked;
		const last = this.#drawn;
		if (last?.changes === changes && last.width === width && last.theme === theme) return { rows: last.rows };
		const quiet = (text: string): string => theme.fg("muted", text);
		const { added, removed, written } = this.#counts(index);
		const about = [
			written > 0 ? `Written whole, ${written} line${written === 1 ? "" : "s"}.` : "",
			added + removed > 0 ? `${added} added, ${removed} removed.` : "",
		];
		const rows = wrap(theme.style("strong", displayPath(file)), width);
		if (about.some(Boolean)) rows.push(quiet(about.filter(Boolean).join(" ")));
		for (const { at, note, diff, written: whole } of changes) {
			rows.push("");
			const what = note ?? (whole === undefined ? "Edited" : "Written whole");
			if (note || changes.length > 1)
				rows.push(...wrap(quiet(`${stampTime(new Date(at), "clock")}  ${what}`), width));
			// A written file is shown as it is now: no line of it is known to be new.
			const text =
				diff ??
				(whole === undefined
					? ""
					: lines(whole)
							.map((line, i) => ` ${i + 1}|${line}`)
							.join("\n"));
			// Leave unchanged lines muted instead of highlighting them as a code block.
			if (text) for (const row of renderDiff(text, { theme })) rows.push(...wrapDiffRow(row, width));
		}
		this.#drawn = { changes, width, theme, rows };
		return { rows };
	};
}
