import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync } from "node:fs";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isRecord } from "@thesiclab/trailcam-utils";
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

export function privateProjectArtifactDirectory(
	profileDir: string,
	name: "drafts" | "helper-results" | "crew-specs",
): string {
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

/** Copy what the operator will review, never reopen the original for dispatch. */
export async function stageCrewSpec(profileDir: string, source: string) {
	if (
		!isAbsolute(source) ||
		resolve(source) !== source ||
		/[\x00-\x1f\x7f]/.test(source) ||
		!trustedDirectory(dirname(source))
	) {
		throw new Error("Crew spec must be an absolute file path in a trusted directory, with no symlink components.");
	}
	const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let bytes: Buffer;
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("Crew spec must be a regular file.");
		if (stat.size > 32_000) throw new Error("Crew spec exceeds 32,000 bytes.");
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new Error("Crew spec changed size during review preparation.");
		bytes = buffer.subarray(0, offset);
	} finally {
		await file.close();
	}
	const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const digest = createHash("sha256").update(bytes).digest("hex");
	const path = join(privateProjectArtifactDirectory(profileDir, "crew-specs"), `${randomUUID()}.txt`);
	await writeFile(path, bytes, { flag: "wx", mode: 0o400 });
	return { path, source, digest, body };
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
