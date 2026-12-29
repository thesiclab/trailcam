/** @jsxImportSource @thesiclab/trailcam-tui */
/** Transcript blocks the event controller mounts for session events (recap, usage row). */
import { type JSXNode, read } from "@thesiclab/trailcam-tui";
import type { TranscriptBlock } from "../../ui/shell";
import type { ReplayTarget } from "../utils/ui-helpers";
import { UsageRow, type UsageRowProps } from "../../ui/overlays/panels/usage-row";
import { Recap } from "../../ui/transcript/messages/notices";

const usageInputs = Symbol("transcript.usageInputs");

interface UsageBlock extends TranscriptBlock {
	[usageInputs]?: UsageRowProps;
}

/** The caption of the step whose usage row `block` is. */
export function stepCaption(block: TranscriptBlock): { readonly at: number; readonly summary: string } | undefined {
	const props = (block as UsageBlock)[usageInputs];
	const summary = props && read(props.summary);
	return summary && props.timestamp !== undefined ? { at: props.timestamp, summary } : undefined;
}

/** Present a row fully described by a scalar key, keeping an identical parked row during repair. */
export function presentKeyedRow(host: Pick<ReplayTarget, "present" | "shell">, key: string, draw: () => JSXNode): void {
	const transcript = host.shell.transcript;
	if (transcript.reuse(key, () => true)) return;
	const block = host.present(draw);
	transcript.remember(block, () => key);
}

/** Mount or retain a usage row. A late step caption changes only the row recording that particular request. */
export function presentUsageRow(host: Pick<ReplayTarget, "present" | "shell">, props: UsageRowProps): TranscriptBlock {
	const key = `usage:${props.timestamp ?? ""}`;
	const transcript = host.shell.transcript;
	const same = (block: UsageBlock) => {
		const old = block[usageInputs];
		return (
			old !== undefined &&
			old.durationMs === props.durationMs &&
			old.ttftMs === props.ttftMs &&
			old.turnElapsedMs === props.turnElapsedMs &&
			read(old.summary) === read(props.summary) &&
			Bun.deepEquals(old.usage, props.usage)
		);
	};
	const kept = transcript.reuse(key, same);
	if (kept) return kept;
	const block: UsageBlock = host.present(() => (
		<col>
			<UsageRow {...props} />
		</col>
	));
	block[usageInputs] = props;
	transcript.remember(block, () => key);
	return block;
}

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}
