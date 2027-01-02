import { runImprove } from "../../improve";
import { MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { InteractiveModeContext } from "../types";

const USAGE = "Usage: /improve <goal>, such as /improve make the parser tests faster. /improve stop ends a run.";

/** Runs `/improve` as one background job and writes its tries and report into the chat. */
export class ImproveCommandController {
	#jobId: string | undefined;

	constructor(private readonly ctx: InteractiveModeContext) {}

	async start(args: string): Promise<void> {
		const goal = args.replace(/\s+/g, " ").trim();
		const { session } = this.ctx;
		const manager = session.asyncJobManager;
		if (!goal) return this.ctx.showStatus(USAGE);
		if (goal === "stop") {
			const stopped = this.#jobId !== undefined && manager?.cancel(this.#jobId);
			return this.ctx.showStatus(
				stopped ? "Stopping /improve. Kept wins stay on its branch." : "No /improve is running.",
			);
		}
		if (this.#jobId) return this.ctx.showStatus("An /improve run is already going. /improve stop ends it.");
		if (this.ctx.planModeEnabled) return this.ctx.showWarning("/improve changes code. Leave plan mode first.");
		const tools = session.toolSession;
		if (!manager || !tools) return this.ctx.showError("/improve needs background jobs, and they are off.");

		const show = (text: string) =>
			session.sendCustomMessage({
				customType: "improve",
				content: text,
				display: true,
				excludeFromContext: true,
				attribution: "agent",
			});
		try {
			this.#jobId = manager.register(
				"task",
				`/improve ${goal}`,
				async ({ signal, reportProgress }) => {
					try {
						const report = await runImprove(
							tools,
							goal,
							{
								approve: plan => this.ctx.showHookConfirm("Start this /improve run?", plan, { signal }),
								onTry: line => {
									void reportProgress(line);
									this.ctx.showStatus(line, { collapse: false });
								},
							},
							signal,
						);
						if (!report) return "Not started.";
						await show(report);
						// The agent gets the report too, without a turn of its own.
						await session.sendCustomMessage(
							{ customType: "improve-report", content: report, display: false, attribution: "agent" },
							{ deliverAs: "nextTurn" },
						);
						return report;
					} catch (error) {
						if (!signal.aborted) {
							this.ctx.showError(`/improve ended: ${error instanceof Error ? error.message : String(error)}`);
						}
						throw error;
					} finally {
						this.#jobId = undefined;
					}
				},
				{ ownerId: session.getAgentId() ?? MAIN_AGENT_ID, holdsRun: false },
			);
			// The rows above are its result; the agent is not woken for it.
			manager.acknowledgeDeliveries([this.#jobId]);
			this.ctx.showStatus("Working out how to measure this. You get a plan to approve first.");
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}
}
