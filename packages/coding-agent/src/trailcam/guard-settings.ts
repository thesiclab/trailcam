import { register } from "../config/registry";

export const cfgConfigProtection = register({
	id: "guards.configProtection",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		label: "Config Protection",
		description: "Block tool calls that change lint, formatter, type-checker, or commit-hook files",
	},
});

export const cfgSubagentsModel = register({
	id: "subagents.model",
	type: "string",
	default: "",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Spawned Agent Model",
		description:
			"Use one provider/model-id[:level] for every spawned agent. Leave blank to use normal model selection.",
	},
});
