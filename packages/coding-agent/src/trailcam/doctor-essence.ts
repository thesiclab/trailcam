import * as fs from "node:fs";
import { errorMessage } from "@thesiclab/trailcam-utils";
import { type DoctorResult, off, ok, problem, shellArg } from "./doctor-result";
import { companionEntry, EssenceError } from "./essence/client";
import { EssenceProfile } from "./essence/consent";
import { createEssenceExtension } from "./essence/index";

interface DoctorEssenceEnvironment {
	cwd: string;
	home: string;
	profile?: string;
	entry: string;
	processEnv: NodeJS.ProcessEnv;
}

export function checkDoctorEssence({
	cwd,
	home,
	profile,
	entry,
	processEnv,
}: DoctorEssenceEnvironment): DoctorResult[] {
	if (processEnv.TRAILCAM_NO_ESSENCE === "1") return [off("Essence is off (TRAILCAM_NO_ESSENCE=1)")];
	if (processEnv.ESSENCE_DIR || processEnv.ESSENCE_HOOKS_FILE) {
		return [
			createEssenceExtension(cwd, processEnv, home)
				? ok("Essence is on (legacy hooks)")
				: problem("Essence is off (legacy hooks are unavailable)", "check ESSENCE_DIR and ESSENCE_HOOKS_FILE"),
		];
	}
	const results: DoctorResult[] = [];
	let mode: string | undefined;
	try {
		mode = new EssenceProfile(home, profile, cwd).read()?.mode;
	} catch (error) {
		results.push(problem(`Essence profile: ${errorMessage(error)}`, "review the profile with /essence"));
	}
	let companion: "missing" | "rejected" | undefined;
	try {
		companionEntry(entry, cwd);
		results.push(ok("Essence companion installation is accepted"));
	} catch (error) {
		if (error instanceof EssenceError && error.code === "missing") {
			companion = "missing";
			results.push(
				mode && mode !== "off"
					? problem("Essence companion is missing", "install a Trailcam build with a native Essence companion")
					: off("Essence companion is missing"),
			);
		} else {
			companion = "rejected";
			const at = error instanceof EssenceError ? error.rejectedPath : undefined;
			let stat: fs.Stats | undefined;
			try {
				if (at) stat = fs.lstatSync(at, { throwIfNoEntry: false });
			} catch {
				// If the rejected path cannot be inspected, report the original rejection.
			}
			if (
				at &&
				stat &&
				(stat.isFile() || stat.isDirectory()) &&
				(stat.uid === 0 || stat.uid === process.geteuid?.()) &&
				stat.mode & 0o022
			) {
				const other = (stat.mode & 0o002) !== 0;
				const who = other ? ((stat.mode & 0o020) !== 0 ? "go" : "o") : "g";
				results.push(
					problem(
						`Essence companion ${other ? "other-writable" : "group-writable"}: ${at}`,
						`chmod ${who}-w ${shellArg(at)}`,
					),
				);
			} else {
				results.push(
					problem(
						`Essence companion rejected${at ? `: ${at} is not a trusted file or directory` : ""}`,
						"reinstall a Trailcam build with a native Essence companion",
					),
				);
			}
		}
	}
	results.push(
		mode === "off"
			? off("Essence is off (turned off with /essence)")
			: companion
				? off(`Essence is off (companion ${companion})`)
				: mode
					? ok("Essence is on for this profile")
					: off("Essence is off (never set up)"),
	);
	return results;
}
