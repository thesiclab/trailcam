/** @jsxImportSource @thesiclab/trailcam-tui */
import type { Accessor, JSXNode, UiNode } from "@thesiclab/trailcam-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@thesiclab/trailcam-tui/term/paint";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { ActionButton } from "../../overlays/panels/common";
import { transcriptJumpMark } from "../../shell/transcript";

const LABEL = "↩ reply";
const COPY = "⧉ copy";
const COPY_HINT = "/copy";
const GAP = 2;
const ROLE = "trailcam.message.reply";
const WIDTH = visibleWidth(LABEL);
const COPY_WIDTH = visibleWidth(COPY);
/** The thumb buttons before Reply, in order: action and label. */
const THUMBS = [
	["thumbs-up", "👍"],
	["thumbs-down", "👎"],
] as const;
const THUMB_WIDTH = visibleWidth("👍");
const THUMBS_WIDTH = THUMBS.length * (THUMB_WIDTH + GAP);

export type Thumb = (typeof THUMBS)[number][1];

interface ReplyActions {
	readonly entryId?: Accessor<string | undefined>;
	readonly onReply?: (id: string) => void;
	/** Reply to the message with a bare 👍 or 👎; the thumbs show only with Reply. */
	readonly onReact?: (id: string, thumb: Thumb) => void;
	readonly copyable?: Accessor<boolean>;
	readonly onCopy?: () => void;
}

export function ReplyActionRow(props: ReplyActions): JSXNode {
	return () => {
		const reply = props.entryId?.() !== undefined;
		const react = reply && props.onReact !== undefined;
		const copy = props.copyable?.();
		return (
			(reply || copy) && (
				<row
					key="reply-link"
					justify="end"
					gap="sm"
					onAction={(act, event) => {
						if (act === "copy-answer" && !event.mods.length) props.onCopy?.();
						const id = props.entryId?.();
						if (id === undefined) return;
						if (act === "reply") props.onReply?.(id);
						const thumb = THUMBS.find(([thumbAct]) => thumbAct === act)?.[1];
						if (thumb) props.onReact?.(id, thumb);
					}}
				>
					{copy && <ActionButton id="copy-answer" label={COPY} title="Copy answer" tone="muted" />}
					{react && (
						<ActionButton id="thumbs-up" label="👍" title="Agree with everything in this message" tone="muted" />
					)}
					{react && (
						<ActionButton
							id="thumbs-down"
							label="👎"
							title="Disagree with something in this message"
							tone="muted"
						/>
					)}
					{reply && <ActionButton id="reply" label={LABEL} title="Reply to this message" tone="muted" />}
				</row>
			)
		);
	};
}

/** A message and its actions, with the footer outside the message frame. */
export function ReplyLink(props: ReplyActions & { readonly children: JSXNode }): JSXNode {
	const mark = transcriptJumpMark();
	return (
		<col role={ROLE} gap="none" mark={mark}>
			{props.children}
			<ReplyActionRow {...props} />
		</col>
	);
}

defineRolePainter("col", ROLE, (node, cx) => {
	const [child, link] = node.children();
	if (!child) return EMPTY_BLOCK;
	const block = cx.paint(child, cx.width, cx.height);
	return link ? paintReplyActionRow(block, link, cx) : block;
});

export function paintReplyActionRow(block: Block, link: UiNode, cx: PaintContext): Block {
	if (!block.rows.length) return block;
	const buttons = link.children();
	const reply = buttons.some(button => button.key() === "reply");
	const replyWidth = reply ? WIDTH : 0;
	const thumbs = reply && buttons.some(button => button.key() === "thumbs-up") && cx.width >= WIDTH + THUMBS_WIDTH;
	const endWidth = replyWidth + (thumbs ? THUMBS_WIDTH : 0);
	const clickable = cx.mouseReporting !== false;
	const copy = buttons.find(button => button.key() === "copy-answer");
	const copyLabel = clickable ? COPY : COPY_HINT;
	const copyWidth = clickable ? COPY_WIDTH : COPY_HINT.length;
	const gap = reply ? GAP : 0;
	const showCopy = copy !== undefined && cx.width >= copyWidth + gap + endWidth;
	const width = endWidth + (showCopy ? copyWidth + gap : 0);
	if (!width || cx.width < width) return block;
	const row = block.rows.length;
	const col = cx.width - width;
	const hits = [...(block.hits ?? [])];
	let text = " ".repeat(col);
	if (showCopy) {
		const act = "copy-answer";
		text += cx.theme.fg(clickable && cx.hovered(copy)?.act === act ? "accent" : "dim", copyLabel);
		text += " ".repeat(gap);
		if (clickable) hits.push({ node: copy, row, col, width: copyWidth, height: 1, act, onRelease: true });
	}
	if (thumbs) {
		let at = cx.width - endWidth;
		for (const [act, label] of THUMBS) {
			text += cx.theme.fg("dim", label) + " ".repeat(GAP);
			hits.push({ node: link, row, col: at, width: THUMB_WIDTH, height: 1, act });
			at += THUMB_WIDTH + GAP;
		}
	}
	if (reply) {
		text += cx.theme.fg("dim", LABEL);
		hits.push({ node: link, row, col: cx.width - WIDTH, width: WIDTH, height: 1, act: "reply" });
	}
	const copyRows = block.copyRows?.slice() ?? [];
	copyRows[row] = { col, text: "", join: "" };
	return { ...block, rows: [...block.rows, text], copyRows, hits };
}
