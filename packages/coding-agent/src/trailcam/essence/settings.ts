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

/**
 * The model that chooses the landscape for a message: `provider/model-id`, or `off` for the word ranking alone.
 * `true` is the old switch: Claude Haiku 5.5, only while the chat goes to Anthropic too, as nobody picked it for
 * other chats. An old `false` is `off`.
 */
export const cfgEssencePageModel = register({
	id: "essence.pageModel",
	type: "string",
	default: "off",
	normalize: value => (value === true ? "true" : value === false || value === "false" ? "off" : value),
	validate(value) {
		if (value === undefined || value === null || value === "off" || value === "true") return;
		if (typeof value !== "string" || !/^[^/\s]+\/\S+$/.test(value))
			throw new Error("essence.pageModel must be provider/model-id or off.");
	},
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

const kilobytes = (id: string) => (value: unknown) => {
	if (value === undefined || value === null) return;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
		throw new Error(`${id} must be a number of kilobytes, 0 or more.`);
};

/**
 * Long-session nudge (config file only): once a writable session has grown this many kilobytes since the last
 * compaction or its start, the agent is asked to update its landscapes and sketchbook. 0 turns it off.
 */
export const cfgEssenceNudgeFirstKb = register({
	id: "essence.nudge.firstKb",
	type: "number",
	default: 6000,
	validate: kilobytes("essence.nudge.firstKb"),
});

/** After the first nudge, another one every this many kilobytes until the next compaction; 0 nudges only once. */
export const cfgEssenceNudgeAgainKb = register({
	id: "essence.nudge.againKb",
	type: "number",
	default: 3000,
	validate: kilobytes("essence.nudge.againKb"),
});
