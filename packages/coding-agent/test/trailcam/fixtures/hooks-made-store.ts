import * as fs from "node:fs";
import * as path from "node:path";

const sections = [
	"IDENTITY",
	"COMMUNICATION",
	"TRUST & AUTONOMY",
	"ACTIVE CONTEXT",
	"LESSONS",
	"EDGES",
	"EPISODES",
	"VOICE",
	"DECISIONS",
	"CONTEXT HISTORY",
	"LANDSCAPES",
];
const counts = { landscapes: 24, strokes: 22, brushes: 43 };
/** The action-rules landscape: about 14 KB, so a reread shows its first part and asks for the rest. */
export const actionRules = "landscapes/working-with-you.md";

function landscape(title: string, lines: number) {
	return [
		`# ${title}`,
		"",
		"> **Motto: keep it simple.** One short line at the top, before the header lines.",
		"",
		"",
		"Last updated: 2026-12-13",
		"Triggers: merge, push, release, review",
		"A landscape is the living picture of one area of work.",
		"",
		"## Now",
		"",
		...Array.from(
			{ length: lines },
			(_, i) =>
				`- 2026-12-${String((i % 28) + 1).padStart(2, "0")}: rule ${i + 1}: check the \`gh pr checks <PR#>\` output before a merge, and say each merge with its link. (record)`,
		),
		"",
	].join("\n");
}

/**
 * Writes a store laid out like one the Essence hooks grew over months, with generic text: an 11-section portrait of
 * about 140 KB, 24 landscapes, 22 strokes, 43 brushes, two sketchbook months, a `current.md` link to the newest
 * month, and the hooks' own files beside them. Directories 0755 and files 0644, as the hooks left them.
 */
export function hooksMadeStore(store: string) {
	const write = (name: string, text: string) => {
		const file = path.join(store, name);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
		fs.writeFileSync(file, text, { mode: 0o644 });
	};
	fs.mkdirSync(store, { recursive: true, mode: 0o755 });
	const body = (n: number) =>
		Array.from(
			{ length: 115 },
			(_, i) =>
				`- 2026-11-${String((i % 28) + 1).padStart(2, "0")}: section ${n}, note ${i + 1}. The agent writes plain prose, keeps \`<placeholders>\` in code spans, and dates every line it adds.`,
		).join("\n");
	write(
		"portrait.md",
		[
			"## Session Essence Portrait",
			"",
			"> **Motto: keep it simple.**",
			"",
			...sections.flatMap((title, i) => [
				`### ${i + 1}. ${title}`,
				"",
				i === 0
					? "I'm the agent, named by you on 2026-03-13. I recommend, then I wait."
					: i === 10
						? `- Working with you: \`${actionRules}\`\n${Array.from({ length: counts.landscapes - 1 }, (_, n) => `- Area ${n + 1}: \`landscapes/area-${n + 1}.md\``).join("\n")}`
						: body(i + 1),
				"",
			]),
		].join("\n"),
	);
	write(actionRules, landscape("Working with you: the action rules", 90));
	for (let n = 1; n < counts.landscapes; n++) write(`landscapes/area-${n}.md`, landscape(`Area ${n}`, 12));
	for (let n = 1; n <= counts.strokes; n++)
		write(`strokes/stroke-${n}.md`, `# Stroke ${n}\n\n1. Do the first step.\n2. Check it.\n`);
	for (let n = 1; n <= counts.brushes; n++)
		write(`brushes/brush-${n}.md`, `# Brush ${n}\n\nWhat it reaches and where its key lives.\n`);
	write("sketchbook/2026-11.md", "# 2026-11\n\n- 2026-11-30 21:00: closed the month.\n");
	write("sketchbook/2026-12.md", "# 2026-12\n\n- 2026-12-13 16:00: started the switch.\n");
	write("sketchbook/landscape-history-2026-11-27.md", "# Landscape history\n");
	fs.symlinkSync("2026-12.md", path.join(store, "sketchbook/current.md"));
	write("checks.json", `${JSON.stringify({ rules: [] })}\n`);
	write("brush-rules.json", "{}\n");
	write("cabinets.md", "# Cabinets\n");
	write("synthesis-inbox.md", "# Synthesis inbox\n");
	write("archive/2026-11-15-section-5.md", "Removed lines.\n");
	write(".git/HEAD", "ref: refs/heads/main\n");
	return { counts, portrait: path.join(store, "portrait.md"), actionRules: path.join(store, actionRules) };
}
