// Run in a fresh launch process: the trust policy intentionally snapshots HOME before settings load.
import * as path from "node:path";
import { importExtensionModule } from "../../../src/extensibility/extensions/loader";
import { authService } from "../../../src/thread/services/auth";
import { integrationsThreadService } from "../../../src/thread/services/integrations";
import { settingsThreadService } from "../../../src/thread/services/settings";
import { enableTrailcam } from "../../../src/trailcam/policy";
import type { IntegrationsProbe } from "../../fixtures/integrations-worker";
import { startServiceWorker } from "../../helpers/service-worker";

const [dir, cwd] = process.argv.slice(2);
enableTrailcam();
const operator = await importExtensionModule(path.join(dir, "index.ts"), cwd);
const fixture = await startServiceWorker<IntegrationsProbe>(
	new URL("../../fixtures/integrations-worker.ts", import.meta.url),
	[settingsThreadService, authService, integrationsThreadService],
);
try {
	const firstCall = (where: string) => fixture.probe.firstTool([operator], where);
	const errorOf = async (where: string) => {
		try {
			await firstCall(where);
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};
	const allowedScope = await firstCall(cwd);
	// Same worker and module path, but now this user-only directory is inside the child project.
	const projectScope = await errorOf(dir);
	await Bun.write(path.join(dir, "site.json"), "{}");
	const changed = await errorOf(cwd);
	console.log(JSON.stringify({ allowedScope, projectScope, changed }));
} finally {
	await fixture.stop();
}
