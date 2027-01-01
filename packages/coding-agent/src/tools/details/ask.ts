import { type FormAnswer, type OptionNote } from "../html-form/data";

/** Starts the error of a form that a message from the user closed. `ask-result.md` starts with it too. */
export const ASK_INTERRUPTED = "Ask interrupted by message";

/** Answers and their option notes displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to options (chosen or not); separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
}
