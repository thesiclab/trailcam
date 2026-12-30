/** Reads the board's public JSON shape. No shell, tokens, project settings, handoff files or private integrations. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent, isRecord } from "@thesiclab/trailcam-utils";
import { readKioskActivity } from "./kiosk";
import { trustedDirectory } from "./essence/trusted-path";
import { cleanLabel, type WorkFact } from "./work-kiosk";

export interface BoardConfig {
	origin?: string;
	repositories?: Record<string, string>;
	linear?: Record<string, string>;
}
const component = /^[a-zA-Z0-9_.-]+$/;
const text = (v: unknown) => (typeof v === "string" ? cleanLabel(v) : "");
const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
const ids = (s: string) => [...s.matchAll(/\b([A-Z][A-Z0-9]{0,9}-\d+)\b/g)].map(m => m[1]!);
export interface WorkLink {
	key: string;
	label: string;
	url?: string;
}
/** No title matching, repo-name guessing or fuzzy grouping. A canonical issue number is shared by issues and PRs. */
export function workLinks(fact: WorkFact, cfg: BoardConfig): WorkLink[] {
	const input = [fact.title, fact.state, ...(fact.refs ?? [])].join(" ");
	const links = new Map<string, WorkLink>();
	for (const id of ids(input)) {
		const slug = cfg.linear?.[id.split("-")[0]!];
		links.set(id, {
			key: typeof slug === "string" && /^[\w-]+$/.test(slug) ? `linear:${slug.toLowerCase()}:${id}` : `ticket:${id}`,
			label: id,
			url: typeof slug === "string" && /^[\w-]+$/.test(slug) ? `https://linear.app/${slug}/issue/${id}` : undefined,
		});
	}
	const add = (repo: string, n: string, pr: boolean) => {
		const full = repo.includes("/") ? repo : cfg.repositories?.[repo];
		const valid =
			typeof full === "string" &&
			/^[\w.-]+\/[\w.-]+$/.test(full) &&
			!full.split("/").some(p => p === "." || p === "..");
		const key = `gh:${valid ? full.toLowerCase() : repo}#${n}`;
		const previous = links.get(key);
		links.set(key, {
			key,
			label: `${repo}#${n}`,
			url: valid
				? `https://github.com/${full}/${pr || previous?.url?.includes("/pull/") ? "pull" : "issues"}/${n}`
				: undefined,
		});
	};
	for (const m of input.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\b/gi))
		add(m[1]!, m[3]!, m[2] === "pull");
	for (const m of input.matchAll(/(?:^|[\s(])([\w.-]+(?:\/[\w.-]+)?)#(\d+)\b/g)) add(m[1]!, m[2]!, false);
	for (const m of input.matchAll(/https:\/\/linear\.app\/([\w-]+)\/issue\/([A-Z][A-Z0-9]*-\d+)\b/gi)) {
		const id = m[2]!.toUpperCase();
		links.set(id, {
			key: `linear:${m[1]!.toLowerCase()}:${id}`,
			label: id,
			url: `https://linear.app/${m[1]}/issue/${id}`,
		});
	}
	return [...links.values()];
}

export function boardFacts(flight: unknown, tasks: unknown, cfg: BoardConfig): WorkFact[] {
	const facts: WorkFact[] = [];
	if (isRecord(flight) && flight.show === true) {
		for (const group of ["running", "waiting", "finished"] as const)
			for (const row of records(flight[group])) {
				const title = text(row.text);
				if (!title) continue;
				facts.push({
					id: `board:${group}:${title}`,
					title,
					refs: isRecord(row.owner) && row.owner.kind === "pr" ? [text(row.owner.value)] : [],
					state: [
						group === "waiting" ? "board wait" : group,
						text(row.ci),
						text(row.review),
						text(row.flag),
						text(row.note),
					]
						.filter(Boolean)
						.join(" · "),
					finished: group === "finished",
				});
			}
		for (const pr of records(flight.prs)) {
			const repo = text(pr.repo);
			if (
				!component.test(repo) ||
				typeof pr.number !== "number" ||
				!Number.isSafeInteger(pr.number) ||
				pr.number <= 0
			)
				continue;
			const ref = `${repo}#${pr.number}`;
			const full = cfg.repositories?.[repo];
			facts.push({
				id: `pr:${ref}`,
				title: text(pr.title) || ref,
				refs: [ref, ...(full ? [`https://github.com/${full}/pull/${pr.number}`] : [])],
				state: ["PR", text(pr.ci), text(pr.review)].filter(Boolean).join(" · "),
				finished: false,
			});
		}
	}
	if (isRecord(tasks) && tasks.show === true)
		for (const task of records(tasks.items)) {
			const group = isRecord(task.group) ? records(task.group.tickets) : [];
			const tickets = [text(task.ids), ...group.map(t => text(t.id))];
			const refs = [...tickets, text(task.state), ...group.map(t => text(t.state))];
			const title = text(task.title) || tickets.join(" ").trim();
			if (!title) continue;
			facts.push({
				id: `task:${tickets.join(":")}:${task.n}`,
				title,
				refs,
				state: group.length
					? group.map(t => [text(t.id), text(t.state)].filter(Boolean).join(" ")).join(" · ")
					: text(task.state) || "open",
				finished: task.done === true,
			});
		}
	return facts;
}

/** Open only a trusted account-level file; refuse symlinks, credentials and redirects. Nothing from chat is uploaded. */
async function config(dir: string): Promise<BoardConfig> {
	let f;
	try {
		f = await open(join(dir, "work-kiosk.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (e) {
		if (isEnoent(e)) return {};
		throw e;
	}
	try {
		const s = await f.stat();
		if (!trustedDirectory(dir) || !s.isFile() || s.uid !== process.getuid?.() || s.mode & 0o022 || s.size > 16384)
			throw Error("Unsafe work-kiosk.json");
		const data: unknown = JSON.parse(await f.readFile("utf8"));
		if (!isRecord(data)) throw Error("Invalid work-kiosk.json");
		const map = (v: unknown) =>
			Object.fromEntries(Object.entries(isRecord(v) ? v : {}).filter(([, s]) => typeof s === "string")) as Record<
				string,
				string
			>;
		const origin = data.origin === undefined ? undefined : new URL(String(data.origin));
		if (
			origin &&
			(!["http:", "https:"].includes(origin.protocol) ||
				origin.username ||
				origin.password ||
				origin.search ||
				origin.hash ||
				origin.pathname !== "/")
		)
			throw Error("Expected a board origin without a path or credentials");
		return { origin: origin?.origin, repositories: map(data.repositories), linear: map(data.linear) };
	} finally {
		await f.close();
	}
}
async function json(url: string, signal: AbortSignal): Promise<unknown> {
	const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
	if (!response.ok || !response.body) throw Error("Board request failed");
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > 1024 * 1024) throw Error("Oversized board response");
		chunks.push(chunk);
	}
	const doc: unknown = JSON.parse(Buffer.concat(chunks).toString());
	if (!isRecord(doc) || typeof doc.show !== "boolean") throw Error("Invalid work board response");
	return doc;
}
export async function readBoard(dir: string, stop: AbortSignal) {
	let warning: string | undefined;
	const local: WorkFact[] = await readKioskActivity(dir, stop).catch(() => {
		warning = "Activity feed unavailable.";
		return [];
	});
	let cfg: BoardConfig;
	try {
		cfg = await config(dir);
	} catch {
		return {
			config: {},
			facts: local,
			warning: [warning, "Could not read work board configuration."].filter(Boolean).join(" "),
		};
	}
	if (!cfg.origin) return { config: cfg, facts: local, warning };
	const signal = AbortSignal.any([stop, AbortSignal.timeout(4000)]);
	const [flight, tasks] = await Promise.allSettled(
		["inflight", "tasks"].map(p => json(`${cfg.origin}/api/${p}`, signal)),
	);
	return {
		config: cfg,
		facts: local.concat(
			boardFacts(
				flight?.status === "fulfilled" ? flight.value : null,
				tasks?.status === "fulfilled" ? tasks.value : null,
				cfg,
			),
		),
		warning:
			flight?.status === "rejected" || tasks?.status === "rejected"
				? "Part of the work board is unavailable."
				: warning,
	};
}
