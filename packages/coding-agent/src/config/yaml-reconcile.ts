import { isRecord, logger } from "@thesiclab/trailcam-utils";
import { stringifyYamlConfig } from "@thesiclab/trailcam-utils/yaml-config";
import { YAML } from "bun";
import { type Document, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

interface BlockStyle {
	/** Spaces per nesting level. */
	indent: number;
	/** Whether a block list is indented under its key (`key:\n  - a`) rather than level with it (`key:\n- a`). */
	indentSeq: boolean;
	/** Whether an inline list or mapping has spaces inside its brackets (`[ a ]`) or not (`[a]`). */
	flowCollectionPadding: boolean;
}

/**
 * The block style `source` uses, read from the first nested mapping and the first block list under
 * a key, so that re-emitting untouched blocks reproduces them. A file that mixes styles is
 * rewritten in the first one found.
 */
function detectBlockStyle(doc: Document.Parsed, source: string): BlockStyle {
	const column = (offset: number) => offset - (source.lastIndexOf("\n", offset - 1) + 1);
	let indent: number | undefined;
	let indentSeq: boolean | undefined;
	let flowCollectionPadding: boolean | undefined;
	visit(doc, {
		Pair(_, { key, value }) {
			const keyOffset = isScalar(key) ? key.range?.[0] : undefined;
			if (keyOffset !== undefined) {
				if (indent === undefined && isMap(value) && !value.flow) {
					const childKey = value.items[0]?.key;
					const childOffset = isScalar(childKey) ? childKey.range?.[0] : undefined;
					const step = childOffset === undefined ? 0 : column(childOffset) - column(keyOffset);
					if (step > 0) indent = step;
				}
				if (indentSeq === undefined && isSeq(value) && !value.flow && value.range) {
					indentSeq = column(value.range[0]) > column(keyOffset);
				}
			}
			return indent !== undefined && indentSeq !== undefined && flowCollectionPadding !== undefined
				? visit.BREAK
				: undefined;
		},
		Collection(_, { flow, items, range }) {
			if (flowCollectionPadding === undefined && flow && items.length && range)
				flowCollectionPadding = /\s/.test(source[range[0] + 1]);
		},
	});
	return {
		indent: indent ?? 2,
		indentSeq: indentSeq ?? true,
		flowCollectionPadding: flowCollectionPadding ?? true,
	};
}

/**
 * Edit the document so it holds `target`, replacing only the leaves whose value differs from `base`
 * (the same file as plain data). Untouched nodes are never rebuilt, so they keep their comments,
 * quoting and blank lines. A node that is an alias is replaced as a whole, and so is a list, unless
 * its items are mappings that `listKey` tells apart.
 *
 * Throws when a key to change is spelled in the file as something other than a string (`1:`,
 * `true:`): Bun reads it as the string `"1"`, the document keeps the number 1, and a string path
 * would add a second entry beside it instead of editing it.
 */
function reconcileMap(
	doc: Document,
	path: readonly (string | number)[],
	base: Record<string, unknown>,
	target: Record<string, unknown>,
	listKey?: string,
): void {
	for (const key of new Set([...Object.keys(base), ...Object.keys(target)])) {
		const before = base[key];
		const value = target[key];
		if (Bun.deepEquals(before, value)) continue;
		const childPath = [...path, key];
		if (Object.hasOwn(base, key) && !doc.hasIn(childPath)) {
			throw new Error(`key "${childPath.join(".")}" is not a string key in the document`);
		}
		if (value === undefined) {
			doc.deleteIn(childPath);
		} else if (isRecord(value) && isRecord(before) && isMap(doc.getIn(childPath, true))) {
			reconcileMap(doc, childPath, before, value, listKey);
		} else if (listKey === undefined || !reconcileList(doc, childPath, before, value, listKey)) {
			doc.setIn(childPath, value);
		}
	}
}

/** Edit the list at `path` item by item, matching items by `listKey`. False when they cannot be matched. */
function reconcileList(
	doc: Document,
	path: readonly (string | number)[],
	base: unknown,
	target: unknown,
	listKey: string,
): boolean {
	const list = doc.getIn(path, true);
	if (!isSeq(list) || !Array.isArray(base) || !Array.isArray(target) || !base.length) return false;
	const known = new Map<unknown, { value: Record<string, unknown>; node: unknown }>();
	for (const [index, value] of base.entries()) {
		const node = list.items[index];
		if (!isRecord(value) || !isMap(node) || known.has(value[listKey])) return false;
		known.set(value[listKey], { value, node });
	}
	if (!target.every(isRecord) || new Set(target.map(item => item[listKey])).size !== target.length) return false;
	list.items = target.map(item => known.get(item[listKey])?.node ?? doc.createNode(item));
	for (const [index, item] of target.entries()) {
		const before = known.get(item[listKey]);
		if (before) reconcileMap(doc, [...path, index], before.value, item, listKey);
	}
	return true;
}

function reconcile(source: string, target: Record<string, unknown>, listKey?: string): string {
	const parsed: unknown = YAML.parse(source);
	const base = isRecord(parsed) ? parsed : {};
	if (Bun.deepEquals(base, target)) return source;
	const doc = parseDocument(source);
	const style = detectBlockStyle(doc, source);
	reconcileMap(doc, [], base, target, listKey);
	// `lineWidth: 0` stops long scalars in untouched blocks from being folded.
	return doc.toString({ ...style, lineWidth: 0 });
}

/**
 * The text of the config file at `filePath` once its content `source` becomes `target`: only the
 * keys that changed are rewritten, and the rest of the file keeps its comments, quoting, blank
 * lines, key order, indentation and list style (an inline comment keeps one space before its `#`).
 * A list that changes is replaced whole, unless `listKey` names the key that tells its items apart. Returns `source` itself when `target` is what it already
 * holds, and a plain serialization of `target` when `source` is blank.
 *
 * The result is parsed back and compared with `target`. If the document cannot be edited or does
 * not round-trip (anchors, merge keys and other constructs the two YAML parsers read differently),
 * the whole file is serialized from `target`, losing its comments as it did before this existed.
 */
export function reconcileYamlConfig(
	filePath: string,
	source: string,
	target: Record<string, unknown>,
	listKey?: string,
): string {
	if (source.trim() === "") return stringifyYamlConfig(target);
	let reason: string;
	try {
		const text = reconcile(source, target, listKey);
		const reparsed: unknown = YAML.parse(text);
		if (Bun.deepEquals(isRecord(reparsed) ? reparsed : {}, target)) return text;
		reason = "edited document does not parse back to the settings";
	} catch (error) {
		reason = String(error);
	}
	logger.warn("Settings: rewrote config without preserving its comments", { path: filePath, reason });
	return stringifyYamlConfig(target);
}
