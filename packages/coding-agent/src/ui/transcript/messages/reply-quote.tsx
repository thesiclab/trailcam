/** @jsxImportSource @thesiclab/trailcam-tui */
import type { MessageReplyTarget } from "@thesiclab/trailcam-ai";
import type { JSXNode, UiProps } from "@thesiclab/trailcam-tui";
import { defineRolePainter, EMPTY_BLOCK } from "@thesiclab/trailcam-tui/term/paint";
import { shortenHomeIn, singleLine, stripControl } from "@thesiclab/trailcam-tui/text/sanitize";
import { truncate, visibleWidth } from "@thesiclab/trailcam-tui/text/width";

const ROLE = "omp.reply-quote";
const JUMP = "jump-to-quote";

/** A reply's snapshot, displayed as one plain-text row. */
export function ReplyQuote(props: {
	readonly target: Pick<MessageReplyTarget, "id" | "excerpt">;
	readonly label: string;
	readonly onClear?: () => void;
	readonly onJump?: (id: string) => void;
}): JSXNode {
	const excerpt = shortenHomeIn(singleLine(stripControl(props.target.excerpt)));
	const label = `${props.label}: ${excerpt || "[no text]"}`;
	const onJump = props.onJump;
	return (
		<text
			key="reply-quote"
			role={ROLE}
			spans={[{ t: label, s: "muted" }]}
			wrap="none"
			truncate="end"
			lines={1}
			{...(props.onClear && {
				title: "Remove quote (Escape)",
				actions: { click: "clear-reply" },
				onAction: (act: string) => {
					if (act === "clear-reply") props.onClear?.();
				},
			})}
			{...(onJump && {
				max: { w: `${visibleWidth(label)}ch` },
				title: "Jump to the quoted message",
				actions: { click: JUMP },
				onAction: (act: string) => {
					if (act === JUMP) onJump(props.target.id);
				},
			})}
		/>
	);
}

defineRolePainter("text", ROLE, (node, cx) => {
	const { spans, actions } = node.props() as UiProps<"text">;
	const text = spans?.[0]?.t;
	if (!text) return EMPTY_BLOCK;
	const row = truncate(cx.theme.style("muted", text), cx.width, cx.theme.symbols.ellipsis);
	const width = visibleWidth(row);
	return {
		rows: [row],
		...(actions?.click &&
			width > 0 && {
				hits: [{ node, row: 0, col: 0, width, height: 1, act: actions.click }],
			}),
	};
});
