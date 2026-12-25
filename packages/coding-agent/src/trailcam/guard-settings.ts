import { register } from "../config/registry";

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
