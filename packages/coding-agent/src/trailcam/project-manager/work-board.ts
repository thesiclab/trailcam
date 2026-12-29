import { createHash } from "node:crypto";
import { sanitizeText, truncate } from "@thesiclab/trailcam-utils";
import { redactCredentialPatterns } from "../../secrets/patterns";

/** Only a trusted adapter can supply a verifiable running owner. */
export type WorkBoardOwner = `agent:${string}` | `pid:${number}` | `run:${string}` | `pr:${string}` | `touch:${string}`;

export type WorkBoardRow =
	| { key: string; state: "waiting"; text: string }
	| { key: string; state: "running"; text: string; owner: WorkBoardOwner }
	| { key: string; state: "finished"; text: string };

export interface WorkBoardPort {
	/** All currently eligible manual rows; automatic feeds are not inputs or targets. */
	sync(rows: readonly WorkBoardRow[], isInteractive: () => boolean, revision: number): Promise<void>;
}

export type InflightCommand = { file?: string } & (
	| { verb: "show" }
	| { verb: "start"; text: string; owner: WorkBoardOwner }
	| { verb: "wait"; text: string }
	| { verb: "finish" | "done" | "drop"; marker: string }
);

const MARKER = /\[pm:[0-9a-f]{16}:[0-9a-f]{24}\]/;
const hash = (value: string, length: number) => createHash("sha256").update(value).digest("hex").slice(0, length);

/** Fixed argv for the policy-checked interactive tool, never shell text from a row. */
export function inflightArgs(command: InflightCommand): string[] {
	const args = command.file ? ["--file", command.file, command.verb] : [command.verb];
	switch (command.verb) {
		case "show":
			return args;
		case "start":
		case "wait":
			if (
				!new RegExp(`^${MARKER.source} `).test(command.text) ||
				/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(command.text)
			) {
				throw new Error("Invalid PM work board row");
			}
			if (command.verb === "start") args.push("--owner", command.owner);
			return [...args, command.text];
		case "finish":
		case "done":
		case "drop":
			if (!new RegExp(`^${MARKER.source}$`).test(command.marker)) throw new Error("Invalid PM work board selector");
			return [...args, command.marker];
	}
}

interface LocatedRow {
	kind: "W" | "R" | "F";
	marker: string;
	line: string;
}

export class InflightWorkBoard implements WorkBoardPort {
	readonly #prefix: string;

	constructor(
		namespace: string,
		private readonly invoke: (
			command: InflightCommand,
			revision: number,
		) => Promise<{ status: number; stdout: string }>,
		private readonly testFile?: string,
		private readonly redact?: (text: string) => string,
	) {
		this.#prefix = `[pm:${hash(namespace, 16)}:`;
	}

	async sync(rows: readonly WorkBoardRow[], isInteractive: () => boolean, revision: number): Promise<void> {
		if (!isInteractive()) return;
		const desired = new Map(rows.map(row => [`${this.#prefix}${hash(row.key, 24)}]`, row]));
		const located = await this.#show(revision);
		// Validate every candidate before mutating anything. Inflight also rejects a selector
		// if an unrelated row copied the token, so the subsequent write cannot become broader.
		const existing = new Map<string, LocatedRow>();
		for (const row of located) {
			if (existing.has(row.marker)) throw new Error("Ambiguous PM work board selector");
			existing.set(row.marker, row);
		}
		const change = async (command: InflightCommand): Promise<boolean> => {
			if (!isInteractive()) return false;
			const result = await this.invoke({ ...command, file: this.testFile }, revision);
			if (result.status !== 0) throw new Error(`Work board ${command.verb} was not confirmed`);
			return true;
		};

		for (const [marker, row] of existing) {
			const wanted = desired.get(marker);
			if (row.kind === "F") continue;
			if (row.kind === "R" && wanted?.state === "finished") {
				if (!(await change({ verb: "finish", marker }))) return;
				continue;
			}
			if (
				((row.kind === "W" && wanted?.state === "waiting") || (row.kind === "R" && wanted?.state === "running")) &&
				row.line === this.#text(marker, wanted.text)
			)
				continue;
			if (!(await change({ verb: "drop", marker }))) return;
			existing.delete(marker);
		}
		for (const [marker, row] of desired) {
			if (existing.has(marker) || row.state === "finished") continue;
			const text = this.#text(marker, row.text);
			if (
				!(await change(
					row.state === "waiting" ? { verb: "wait", text } : { verb: "start", text, owner: row.owner },
				))
			)
				return;
		}
	}

	#text(marker: string, label: string): string {
		const safe = redactCredentialPatterns(sanitizeText(this.redact?.(label) ?? label))
			.replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, " ")
			.replaceAll("[pm:", "[pm ")
			.replaceAll("[owner ", "[owner: ")
			.trim();
		return `${marker} ${truncate(safe, 220) || "Work request"}`;
	}

	async #show(revision: number): Promise<LocatedRow[]> {
		const result = await this.invoke({ verb: "show", file: this.testFile }, revision);
		if (result.status !== 0 || !/^In flight \(.+\): newest block /m.test(result.stdout)) {
			throw new Error("Work board could not be read");
		}
		const rows: LocatedRow[] = [];
		for (const match of result.stdout.matchAll(/^  ([WRF])\. (?:\d\d:\d\d |--:-- )?(.*)$/gm)) {
			const kind = match[1] as LocatedRow["kind"];
			// `inflight show` appends its own owner annotation to running labels.
			const line = kind === "R" ? match[2].replace(/ {2}\[(?:owner |no owner: )[^\]]*\]$/, "") : match[2];
			const marker = line.toLowerCase().match(MARKER)?.[0];
			if (!marker?.startsWith(this.#prefix)) continue;
			if (!line.startsWith(`${marker} `)) throw new Error("Ambiguous PM work board selector");
			rows.push({ kind, marker, line });
		}
		return rows;
	}
}
