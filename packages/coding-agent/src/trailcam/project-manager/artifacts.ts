import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { trustedDirectory } from "../essence/trusted-path";
import type { ProjectStepAddress } from "./domain";
import type { Observation } from "./handoffs";

export interface NativeProjectHelper {
	address: ProjectStepAddress;
	owner: string;
	observation: Observation;
	output?: string;
}

const nativeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function privateProjectArtifactDirectory(profileDir: string, name: "drafts" | "helper-results"): string {
	const directory = join(profileDir, "project-manager", name);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const stat = lstatSync(directory);
	if (
		!trustedDirectory(directory) ||
		!stat.isDirectory() ||
		(stat.mode & 0o077) !== 0 ||
		stat.uid !== process.geteuid?.()
	) {
		throw new Error("The Project Manager artifact directory is not private.");
	}
	return directory;
}

/** The producer is the native task runner. A feeder event does not write or authenticate this receipt. */
export async function writeNativeProjectHelper(profileDir: string, helper: NativeProjectHelper): Promise<void> {
	const id = helper.observation.ref.id;
	if (!nativeId.test(id)) throw new Error("Invalid native Project Manager helper reference.");
	const directory = privateProjectArtifactDirectory(profileDir, "helper-results");
	const temporary = join(directory, `${randomUUID()}.tmp`);
	await writeFile(temporary, JSON.stringify(helper), { flag: "wx", mode: 0o600 });
	try {
		await rename(temporary, join(directory, `${id}.json`));
	} catch (error) {
		await rm(temporary);
		throw error;
	}
}

export async function readNativeProjectHelper(
	profileDir: string,
	id: string,
): Promise<NativeProjectHelper | undefined> {
	if (!nativeId.test(id)) return;
	const directory = join(profileDir, "project-manager", "helper-results");
	if (!trustedDirectory(directory)) return;
	const file = join(directory, `${id}.json`);
	const stat = await lstat(file).catch(() => undefined);
	if (!stat?.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) return;
	const receipt: unknown = JSON.parse(await readFile(file, "utf8"));
	if (
		!isRecord(receipt) ||
		!isRecord(receipt.address) ||
		typeof receipt.address.requestId !== "string" ||
		typeof receipt.address.stepId !== "string" ||
		typeof receipt.owner !== "string" ||
		!isRecord(receipt.observation) ||
		!isRecord(receipt.observation.ref) ||
		receipt.observation.ref.source !== "native" ||
		receipt.observation.ref.id !== id
	)
		return;
	return receipt as unknown as NativeProjectHelper;
}
