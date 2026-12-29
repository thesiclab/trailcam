import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
import { withFileLockSync } from "@thesiclab/trailcam-utils/file-lock";
import { writeFileAtomicallySync } from "../../utils/atomic-file";
import { type Approval, displayPath } from "../trust-store";

/** Something a popup asks about, by the path and hash its approval has. */
export type Content = Pick<Approval, "path" | "sha256">;

/** Text on one line, so that it cannot pass for another line of a popup. */
export const line = (text: string) => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();

/** Longer than any reason Trailcam saves: other programs can write the file too. */
const maxShown = 400;

const reasonsFile = (agentDir: string) => path.join(agentDir, "change-reasons.json");

/** The last reason for each path, with the hash of the content it belongs to. */
function readReasons(agentDir: string): Record<string, unknown> {
	try {
		const saved: unknown = JSON.parse(fs.readFileSync(reasonsFile(agentDir), "utf8"));
		return isRecord(saved) ? saved : {};
	} catch {
		// Missing or broken: there are no reasons.
		return {};
	}
}

/** Keep the agent's reason for these contents until a popup asks about them. Without one, an older reason goes. */
export function keepReason(agentDir: string, contents: readonly Content[], reason: string): void {
	if (!contents.length) return;
	const file = reasonsFile(agentDir);
	withFileLockSync(file, () => {
		const reasons = readReasons(agentDir);
		for (const { path: at, sha256 } of contents) {
			if (reason) reasons[at] = { sha256, reason };
			else delete reasons[at];
		}
		writeFileAtomicallySync(file, `${JSON.stringify(reasons, null, "\t")}\n`);
	});
}

/**
 * The popup's lines that say why these contents changed. A file that is only `new` needs no line of its own beside
 * the reason for what names it.
 */
export function whyLines(agentDir: string, contents: readonly (Content & { new?: boolean })[]): string[] {
	const reasons = readReasons(agentDir);
	const found = new Set<string>();
	const silent: string[] = [];
	for (const { path: at, sha256, new: isNew } of contents) {
		const kept = reasons[at];
		const reason =
			isRecord(kept) && kept.sha256 === sha256 && typeof kept.reason === "string"
				? line(kept.reason).slice(0, maxShown)
				: "";
		if (reason) found.add(`Why: ${reason}`);
		else if (!isNew) silent.push(at);
	}
	if (!found.size) return ["Why: no reason was given. Trailcam did not see who changed this file."];
	return [
		...found,
		...silent.map(
			at => `Why: no reason was given for ${displayPath(at)}. Trailcam did not see who changed this file.`,
		),
	];
}
