import type { Args } from "../cli/args";
import type { Settings } from "../config/settings";
import { cfgTaskDisabledAgents } from "../task/settings";

export function workshopTaskEnabled(args: Pick<Args, "tools" | "noTools">, settings: Settings): boolean {
	return (
		(args.tools ? args.tools.includes("task") : !args.noTools) &&
		!cfgTaskDisabledAgents.get(settings).includes("task")
	);
}
