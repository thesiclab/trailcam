/** @jsxImportSource @oh-my-pi/pi-tui */
import type { MessageReplyTarget } from "@oh-my-pi/pi-ai";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { shortenHomeIn, singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";

/** A reply's snapshot, displayed as one plain-text row. */
export function ReplyQuote(props: {
	readonly target: MessageReplyTarget;
	readonly label: string;
	readonly onClear?: () => void;
}): JSXNode {
	const excerpt = shortenHomeIn(singleLine(stripControl(props.target.excerpt)));
	return (
		<text
			key="reply-quote"
			role="omp.reply-quote"
			spans={[{ t: `${props.label}: ${excerpt || "[no text]"}`, s: "muted" }]}
			wrap="none"
			truncate="end"
			lines={1}
			{...(props.onClear && {
				title: "Cancel reply (Escape)",
				actions: { click: "clear-reply" },
				onAction: (act: string) => {
					if (act === "clear-reply") props.onClear?.();
				},
			})}
		/>
	);
}
