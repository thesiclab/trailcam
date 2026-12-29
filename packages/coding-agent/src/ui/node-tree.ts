import type { UiNode } from "@thesiclab/trailcam-tui";

/** The first node (depth-first, `node` included) passing `test`. */
export function findNode(node: UiNode, test: (node: UiNode) => boolean): UiNode | undefined {
	if (test(node)) return node;
	for (const child of node.children()) {
		const hit = findNode(child, test);
		if (hit) return hit;
	}
	return undefined;
}
