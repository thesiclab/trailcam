import * as fs from "node:fs";
import { errorMessage, isEnoent } from "@thesiclab/trailcam-utils";
import { bridgeConfigPath, loadBridgeConfig, parseListen } from "./bridge";
import { type DoctorResult, off, ok, problem, shellArg } from "./doctor-result";
import { inboxConfigPath, loadInboxConfig, ownerUid, verifyInboxDirectory } from "./inbox";
import { kioskConfigPath, loadKioskConfig, openKioskDirectory } from "./kiosk";

export async function checkDoctorBridge(agentDir: string): Promise<DoctorResult[]> {
	const file = bridgeConfigPath(agentDir);
	try {
		const config = await loadBridgeConfig(file);
		if (!config.enabled) return [off("Bridge is off")];
		const results: DoctorResult[] = [];
		if (!parseListen(config.listen))
			results.push(problem("Bridge listen address is invalid", "/bridge on 127.0.0.1:8765"));
		if (!config.token.trim()) results.push(problem("Bridge token is missing", "/bridge token"));
		return results.length ? results : [ok("Bridge has a valid listen address and a token")];
	} catch (error) {
		return [problem(`Could not read Bridge settings: ${errorMessage(error)}`, `repair ${shellArg(file)}`)];
	}
}

export async function checkDoctorKiosk(agentDir: string): Promise<DoctorResult[]> {
	const file = kioskConfigPath(agentDir);
	try {
		const config = await loadKioskConfig(file);
		if (!config.enabled) return [off("Kiosk is off")];
		if (!config.directory) return [problem("Kiosk has no directory", "/kiosk on <directory>")];
		try {
			fs.closeSync(openKioskDirectory(config.directory));
			return [ok(`Kiosk directory is ready: ${config.directory}`)];
		} catch (error) {
			return [
				isEnoent(error)
					? problem(`Kiosk directory is missing: ${config.directory}`, `mkdir -p -- ${shellArg(config.directory)}`)
					: problem(
							`Kiosk directory is not usable: ${errorMessage(error)}`,
							"/kiosk on <directory you own and can write>",
						),
			];
		}
	} catch (error) {
		return [problem(`Could not read Kiosk settings: ${errorMessage(error)}`, `repair ${shellArg(file)}`)];
	}
}

export async function checkDoctorInbox(agentDir: string): Promise<DoctorResult[]> {
	const file = inboxConfigPath(agentDir);
	try {
		const { folders } = await loadInboxConfig(file);
		if (!folders.length) return [off("Inbox is off")];
		return (
			await Promise.all(
				folders.map(async folder => {
					const results: DoctorResult[] = [];
					try {
						await verifyInboxDirectory(folder.path);
					} catch (error) {
						const fix = isEnoent(error) ? `mkdir -p -- ${shellArg(folder.path)}` : `/inbox add <readable folder>`;
						results.push(problem(`Inbox folder is not readable: ${folder.path} (${errorMessage(error)})`, fix));
					}
					if (folder.owner !== undefined && (await ownerUid(folder.owner)) === undefined) {
						const fix = /\s/.test(folder.path)
							? `remove or correct the owner for ${shellArg(folder.path)} in ${shellArg(file)}`
							: `/inbox add ${folder.path}`;
						results.push(problem(`Inbox folder has an unknown owner: ${folder.path} (${folder.owner})`, fix));
					}
					return results.length ? results : [ok(`Inbox folder is ready: ${folder.path}`)];
				}),
			)
		).flat();
	} catch (error) {
		return [problem(`Could not check Inbox settings: ${errorMessage(error)}`, `repair ${shellArg(file)}`)];
	}
}
