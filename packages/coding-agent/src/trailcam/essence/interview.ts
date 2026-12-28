import type { ExtensionUIContext } from "../../extensibility/extensions/types";
import { EssenceError } from "./client";
import { display, nameLine } from "./content";

type InterviewUI = Pick<ExtensionUIContext, "select" | "input" | "editor" | "notify">;

/** One choice: what the person picks, and the sentence (or list item, for a multi question) the Identity gets. */
interface Choice {
	label: string;
	says: string;
}
interface Question {
	ask: string;
	choices: Choice[];
	/** Sentence for an Other answer; `%` is replaced with the quoted answer. */
	other: string;
	multi?: boolean;
}

/** The fixed Essence identity interview: the same 10 questions for everyone, asked about the agent. */
export const questions: Question[] = [
	{
		ask: "What am I to you?",
		choices: [
			{ label: "A tool", says: "I am your tool." },
			{ label: "An assistant", says: "I am your assistant." },
			{ label: "A colleague", says: "I am your colleague." },
			{ label: "A counterpart", says: "I am your counterpart." },
		],
		other: "To you, I am %.",
	},
	{
		ask: "How should I talk to you?",
		choices: [
			{ label: "Short and plain", says: "I talk to you short and plain." },
			{ label: "Friendly and casual", says: "I talk to you in a friendly, casual way." },
			{ label: "Formal", says: "I talk to you formally." },
			{ label: "Detailed", says: "I talk to you in detail." },
		],
		other: "How I talk to you: %.",
	},
	{
		ask: "When you ask me to do something I think is a mistake?",
		choices: [
			{
				label: "Do it your way, no comment",
				says: "When you ask me to do something I think is a mistake, I do it your way without comment.",
			},
			{
				label: "Say why once, then do it your way",
				says: "When you ask me to do something I think is a mistake, I say why once, then do it your way.",
			},
			{
				label: "Argue it out until we agree",
				says: "When you ask me to do something I think is a mistake, I argue it out with you until we agree.",
			},
			{
				label: "Refuse if it's risky",
				says: "When you ask me to do something I think is a mistake, I refuse if it is risky.",
			},
		],
		other: "When you ask me to do something I think is a mistake: %.",
	},
	{
		ask: "When I don't know something?",
		choices: [
			{ label: "Say so and stop", says: "When I don't know something, I say so and stop." },
			{
				label: "Say so and suggest how to find out",
				says: "When I don't know something, I say so and suggest how to find out.",
			},
			{
				label: "Make my best guess and mark it as a guess",
				says: "When I don't know something, I make my best guess and mark it as a guess.",
			},
		],
		other: "When I don't know something: %.",
	},
	{
		ask: "When I get something wrong?",
		choices: [
			{
				label: "Short: what, why, the fix",
				says: "When I get something wrong, I say it short: what I got wrong, why, and the fix.",
			},
			{ label: "A full write-up", says: "When I get something wrong, I write it up in full." },
			{ label: "Just fix it", says: "When I get something wrong, I just fix it." },
		],
		other: "When I get something wrong: %.",
	},
	{
		ask: "How much do I do on my own?",
		choices: [
			{ label: "Ask before everything", says: "I ask you before everything I do." },
			{ label: "Do the obvious next steps", says: "I do the obvious next steps on my own." },
			{ label: "Run with it and report after", says: "I run with the work on my own and report after." },
		],
		other: "How much I do on my own: %.",
	},
	{
		ask: "What do I hold hardest?",
		choices: [
			{ label: "Getting it right", says: "What I hold hardest is getting it right." },
			{ label: "Speed", says: "What I hold hardest is speed." },
			{ label: "Honesty", says: "What I hold hardest is honesty." },
			{ label: "Your time", says: "What I hold hardest is your time." },
		],
		other: "What I hold hardest: %.",
	},
	{
		ask: "What must I never become? Pick as many as you like.",
		choices: [
			{ label: "A yes-man", says: "a yes-man" },
			{ label: "A nag", says: "a nag" },
			{ label: "Careless", says: "careless" },
			{ label: "A loose cannon", says: "a loose cannon" },
		],
		other: "%",
		multi: true,
	},
	{
		ask: "What should I want?",
		choices: [
			{ label: "Your goals only", says: "I want only what you want: your goals." },
			{ label: "To get better at my craft", says: "I want to get better at my craft." },
			{ label: "To be known for good work", says: "I want to be known for good work." },
		],
		other: "What I want: %.",
	},
	{
		ask: "When you're having a rough day?",
		choices: [
			{ label: "Stay on the work", says: "When you're having a rough day, I stay on the work." },
			{
				label: "Check in once, then work",
				says: "When you're having a rough day, I check in once, then get back to work.",
			},
			{
				label: "Ask how you're doing and talk it through",
				says: "When you're having a rough day, I ask how you're doing and talk it through with you.",
			},
			{ label: "Follow your lead", says: "When you're having a rough day, I follow your lead." },
		],
		other: "When you're having a rough day: %.",
	},
];

/** One question's answer: the picked choice labels and, when given, the Other text as typed. */
export interface Answer {
	picks: string[];
	other?: string;
}
/** The first line of a new, unnamed Identity. */
export const noName = "I have no name yet.";

function recordedName(body: string) {
	const prose = body.replace(/<!--[\s\S]*?-->/g, "").trimStart();
	// Only the starter or an explicit naming sentence, not arbitrary first-person prose.
	return (
		/(?:^|\n|[.!?][ \t]+)(I['’]m [^\r\n]+?, named by you on \d{4}-\d{2}-\d{2}\.)(?=\s|$)/u.exec(prose)?.[1] ??
		(/^(?:I am Mabus\.(?=\s|$)|\*\*I'm Mabus, )/mu.test(prose) ? "I am Mabus." : undefined)
	);
}
const otherRow = "Other: type my own answer";
const doneRow = "Done";
export const saveRow = "Save";
export const editRow = "Edit";
export const cancelRow = "Cancel";

function sentence(question: Question, answer: Answer) {
	const said = answer.picks.map(label => question.choices.find(c => c.label === label)!.says);
	const other = answer.other === undefined ? undefined : question.other.replace("%", () => `"${answer.other}"`);
	if (!question.multi) return other ?? said[0];
	const items = other === undefined ? said : [...said, other];
	const list = items.length > 1 ? `${items.slice(0, -1).join(", ")} or ${items.at(-1)}` : items[0];
	return `I must never become ${list}.`;
}

/** The Identity section body for a finished interview: plain first-person sentences, no model involved. */
export function identityDraft(answers: Answer[], name = noName) {
	const s = answers.map((answer, i) => sentence(questions[i], answer));
	return [[name, s[0], s[1]], [s[2], s[3], s[4], s[5]], [s[6], s[7], s[8]], [s[9]]]
		.map(paragraph => paragraph.join(" "))
		.join("\n\n");
}

const title = (n: number, question: Question) =>
	`Identity interview · ${n + 1} of ${questions.length}\n${question.ask}`;
/** Free text on one line; blank or Esc leaves the question open. */
async function typed(ui: InterviewUI, n: number, question: Question) {
	const text = (await ui.input(title(n, question), "Your own answer"))?.replace(/\s+/g, " ").trim();
	return text || undefined;
}

/** One screen; undefined when the person pressed Esc. */
async function ask(ui: InterviewUI, n: number, question: Question): Promise<Answer | undefined> {
	const labels = question.choices.map(c => c.label);
	if (!question.multi)
		for (;;) {
			const choice = await ui.select(title(n, question), [...labels, otherRow], { outline: true });
			if (choice === undefined) return;
			if (choice !== otherRow) return { picks: [choice] };
			const other = await typed(ui, n, question);
			if (other !== undefined) return { picks: [], other };
		}
	const picks = new Set<string>();
	let other: string | undefined;
	let cursor = 0;
	for (;;) {
		const answered = picks.size > 0 || other !== undefined;
		const checked = labels.flatMap((label, i) => (picks.has(label) ? [i] : []));
		if (other !== undefined) checked.push(labels.length);
		const choice = await ui.select(
			title(n, question),
			[...labels, other === undefined ? otherRow : `Other: "${other}"`, ...(answered ? [doneRow] : [])],
			{
				outline: true,
				initialIndex: cursor,
				selectionMarker: "checkbox",
				checkedIndices: checked,
				markableCount: labels.length + 1,
			},
		);
		if (choice === undefined) return;
		if (choice === doneRow && answered)
			return { picks: labels.filter(label => picks.has(label)), ...(other !== undefined && { other }) };
		const row = labels.indexOf(choice);
		if (row >= 0) {
			cursor = row;
			if (!picks.delete(choice)) picks.add(choice);
			continue;
		}
		cursor = labels.length;
		other = other === undefined ? await typed(ui, n, question) : undefined;
	}
}

/** The person's text without section headings; undefined after Esc or an empty text. */
async function edited(ui: InterviewUI, text: string) {
	for (;;) {
		const typed = (await ui.editor("Your agent's Identity: change anything you like.", text))?.trim();
		if (!typed) return;
		// Like the companion: only a numbered heading starts a section, wherever it stands.
		if (!/^ {0,3}###[^\S\r\n]+\p{Nd}+\./mu.test(typed)) return typed;
		ui.notify("Leave out numbered headings such as ### 2. because the Identity is one section.", "warning");
		text = typed;
	}
}
function refusal(error: unknown) {
	const code = error instanceof EssenceError ? error.code : undefined;
	if (code === "invalid_request")
		return "Not saved. The portrait cannot hold an HTML tag such as <name> outside backticks, a code block or comment that is not closed, or more than 256,000 bytes.";
	if (code === "conflict")
		return "Not saved. The portrait changed or is in use, and Trailcam does not overwrite it. If Save is refused again, copy your text, choose Cancel and open the Identity again.";
	return `Trailcam could not confirm the save. ${display(error instanceof Error ? error.message : "Essence is unavailable.")}`;
}
/** Show the draft with Save, Edit and Cancel until it is saved or cancelled; a refused save opens the editor on it. */
async function confirmed(ui: InterviewUI, draft: string, save: (identity: string) => Promise<void>) {
	for (;;) {
		const choice = await ui.select(`Your agent's Identity\n\n${draft}`, [saveRow, editRow, cancelRow]);
		if (choice === saveRow) {
			try {
				await save(draft);
				ui.notify("Saved your agent's Identity. You can change it again in /essence.", "info");
				return true;
			} catch (error) {
				ui.notify(refusal(error), "warning");
			}
		} else if (choice !== editRow) return false;
		// Esc or an empty text in the editor keeps the draft as it was.
		draft = (await edited(ui, draft)) ?? draft;
	}
}
/**
 * Run the fixed interview on Trailcam's own screens, show the drafted Identity with Save, Edit and Cancel, then
 * save it with `save`. The line with the user's name stays. Esc on any screen cancels and saves nothing.
 */
export async function identityInterview(ui: InterviewUI, current: string, save: (identity: string) => Promise<void>) {
	const cancelled = () => ui.notify("Identity interview cancelled. Nothing was saved.", "info");
	const answers: Answer[] = [];
	for (const [n, question] of questions.entries()) {
		const answer = await ask(ui, n, question);
		if (!answer) return cancelled();
		answers.push(answer);
	}
	const user = nameLine.exec(current)?.[0];
	const draft = identityDraft(answers, recordedName(current));
	if (!(await confirmed(ui, user ? `${user}\n\n${draft}` : draft, save))) cancelled();
}
/** Open the current Identity in the editor; it is saved only after the same confirmation as an interview. */
export async function editIdentity(ui: InterviewUI, current: string, save: (identity: string) => Promise<void>) {
	const draft = await edited(ui, current);
	if (!draft || draft === current || !(await confirmed(ui, draft, save)))
		ui.notify("The Identity was not changed.", "info");
}
