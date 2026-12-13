import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { item17SweepReminder } from "../../src/trailcam/item17-command";

test("the secret sweep reminder shows only while Item 17 is installed and the sweep has not run", async () => {
	const etc = await fs.mkdtemp(path.join(os.tmpdir(), "trailcam-etc-"));
	try {
		expect(item17SweepReminder(etc)).toBeUndefined();
		await fs.writeFile(path.join(etc, "site.toml"), "schema = 1\n");
		expect(item17SweepReminder(etc)).toContain("trailcam item17 sweep");
		await fs.writeFile(path.join(etc, "key-sweep.swept"), "{}\n");
		expect(item17SweepReminder(etc)).toBeUndefined();
	} finally {
		await fs.rm(etc, { recursive: true, force: true });
	}
});
