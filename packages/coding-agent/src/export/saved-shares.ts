/**
 * Delete tokens of the snapshots shared from this agent directory (`shares.json`, owner-only).
 *
 * A share server may return a token with an upload that lets its holder delete the snapshot. Only the
 * snapshot's address and that token are kept, never the key after `#`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSharesPath, isEnoent, isRecord, withFileLock } from "@thesiclab/trailcam-utils";
import { writeFileAtomically } from "../utils/atomic-file";

/** A server that hands out delete tokens removes the snapshot by itself after this long. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export interface SavedShare {
	/** Address from {@link shareAddress}; the only place the token may be sent to. */
	url: string;
	deleteToken: string;
	/** Unix timestamp in milliseconds. */
	sharedAt: number;
}

/** A share link without its key, query and trailing slash; `undefined` when it is not an http(s) URL. */
export function shareAddress(link: string): string | undefined {
	const url = URL.parse(link);
	if (url?.protocol !== "https:" && url?.protocol !== "http:") return undefined;
	return url.origin + url.pathname.replace(/\/+$/, "");
}

export async function saveShare(url: string, deleteToken: string): Promise<void> {
	await updateShares(shares => [
		...shares.filter(share => share.url !== url),
		{ url, deleteToken, sharedAt: Date.now() },
	]);
}

export async function findShare(url: string): Promise<SavedShare | undefined> {
	return (await readShares(getSharesPath())).find(share => share.url === url);
}

export async function forgetShare(url: string): Promise<void> {
	await updateShares(shares => shares.filter(share => share.url !== url));
}

/** Read, change and write under one lock, so sessions that share at the same moment keep each other's entries. */
async function updateShares(change: (shares: SavedShare[]) => SavedShare[]): Promise<void> {
	const file = getSharesPath();
	await fs.mkdir(path.dirname(file), { recursive: true });
	await withFileLock(file, async () => {
		const shares = change(await readShares(file));
		await writeFileAtomically(file, `${JSON.stringify(shares, null, "\t")}\n`);
	});
}

/** Entries that are not too old. Throws on a damaged file, so that a later write cannot replace it. */
async function readShares(file: string): Promise<SavedShare[]> {
	let shares: unknown;
	try {
		shares = await Bun.file(file).json();
	} catch (err) {
		if (isEnoent(err)) return [];
		throw new Error(`cannot read ${file}`, { cause: err });
	}
	if (!Array.isArray(shares) || !shares.every(isSavedShare)) throw new Error(`cannot read ${file}`);
	return shares.filter(share => Date.now() - share.sharedAt < KEEP_MS);
}

function isSavedShare(value: unknown): value is SavedShare {
	return (
		isRecord(value) &&
		typeof value.url === "string" &&
		typeof value.deleteToken === "string" &&
		typeof value.sharedAt === "number"
	);
}
