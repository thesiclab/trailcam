/** What this computer knows of the sessions in other windows. Never starts a daemon to find out. */
import { getSessionsDir } from "@thesiclab/trailcam-utils/dirs";
import { listCollabHosts } from "../../collab/registry";
import { probeDaemon } from "../../daemon/client";
import { SESSION_LEASES_KIND } from "../../session/move-control";
import type { OtherWindows } from "../../ui/scene/home-page";

async function openSessions(ids: readonly string[]): Promise<ReadonlySet<string> | undefined> {
	const client = await probeDaemon({ awaitRestart: false });
	if (!client) return undefined;
	try {
		const held = await client.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids });
		return new Set(ids.filter((_, index) => held[index]));
	} catch {
		return undefined;
	} finally {
		client.close();
	}
}

/** Which of `ids` another process has open, and how the windows that share their state stand. */
export async function readOtherWindows(ids: readonly string[]): Promise<OtherWindows> {
	const [open, hosts] = await Promise.all([openSessions(ids), listCollabHosts().catch(() => [])]);
	return { open, hosts };
}
