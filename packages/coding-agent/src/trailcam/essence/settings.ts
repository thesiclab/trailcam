import { register } from "../../config/registry";

export const cfgEssenceBuiltinOff = register({
	id: "essence.checks.builtinOff",
	type: "array",
	default: [] as string[],
});

export const cfgEssenceTimeZone = register({
	id: "essence.timeZone",
	type: "string",
	default: "",
	validate(value) {
		if (typeof value !== "string" || !value) return;
		try {
			if (/^[+-]/.test(value)) throw new RangeError();
			new Intl.DateTimeFormat("en", { timeZone: value });
		} catch {
			throw new Error("essence.timeZone must be an IANA time zone name or an empty string.");
		}
	},
});

export const cfgEssenceTimeStamp = register({
	id: "essence.timeStamp",
	type: "boolean",
	default: true,
});

export const cfgEssenceReread = register({
	id: "essence.reread",
	type: "array",
	default: [] as string[],
	validate(value) {
		if (value === undefined || value === null) return;
		if (!Array.isArray(value) || value.some(file => typeof file !== "string" || !file.trim())) {
			throw new Error("essence.reread must be an array of non-empty file paths.");
		}
	},
});

/** A shell command run once after two learning ranges in a row fail or are refused. Own settings only. */
export const cfgEssenceLearningNotify = register({
	id: "essence.learning.notifyCommand",
	type: "string",
	default: "",
});
