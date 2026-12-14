import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EssenceClient } from "../../src/trailcam/essence/client";
import { EssenceProfile } from "../../src/trailcam/essence/consent";
import { chooseEssence } from "../../src/trailcam/essence/native";
import { hooksMadeStore } from "./fixtures/hooks-made-store";

// Point at the companion checkout (scripts/essence-protocol.py) to run this against a real companion.
const companion = process.env.ESSENCE_TEST_COMPANION;
let temp: string;
beforeEach(() => {
	temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trailcam-existing-")));
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

test.skipIf(!companion)(
	"a store the Essence hooks made migrates, keeps learning, and the migration undoes",
	async () => {
		const client = new EssenceClient(async request => {
			const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion!], {
				cwd: path.resolve(companion!, "../.."),
				env: { LC_ALL: "C" },
				stdin: new Blob([JSON.stringify(request)]),
				stdout: "pipe",
				stderr: "ignore",
			});
			const output = await new Response(child.stdout).json();
			expect(await child.exited).toBe(0);
			return output;
		});
		const home = path.join(temp, "home");
		fs.mkdirSync(home, { mode: 0o700 });
		const store = path.join(home, ".claude/essence");
		const shape = hooksMadeStore(store);
		const portrait = fs.readFileSync(shape.portrait);
		const workspace = path.join(temp, "workspace");
		fs.mkdirSync(workspace, { mode: 0o700 });
		const profile = new EssenceProfile(home, undefined, workspace);
		const engine = await client.describe();
		const titles: string[] = [];
		const bind = (how: string) => {
			const answers = ["Use an existing store", "personal", how];
			return chooseEssence(
				{
					select: async (title, _choices, opts) => {
						// The inspection's Cancel dialog stays open until the inspection ends.
						if (opts?.signal) {
							const pending = Promise.withResolvers<undefined>();
							opts.signal.addEventListener("abort", () => pending.resolve(undefined), { once: true });
							return pending.promise;
						}
						titles.push(title);
						return answers.shift();
					},
					input: async () => store,
					confirm: async () => {
						throw new Error("Unexpected confirmation");
					},
				},
				client,
				engine,
				profile,
				profile.readForManagement(),
				"chat/model",
			);
		};
		expect(await client.inspect(store)).toMatchObject({
			kind: "legacy",
			migrationRequired: true,
			documents: { portrait: 1, landscapes: 24, months: 2 },
		});

		const migrated = await bind("Migrate it and keep learning");
		expect(titles.at(-1)).toContain("legacy, format 0: 1 portrait, 24 landscapes, 2 monthly sketches.");
		expect(titles.at(-1)).toContain("only adds a .essence-store.json marker");
		expect(migrated).toEqual({
			mode: "fresh",
			path: store,
			scope: "personal",
			learning: false,
			migrationId: expect.stringMatching(/^[0-9a-f]{32}$/),
		});
		expect(profile.read()).toEqual(migrated!);
		expect(await client.inspect(store)).toMatchObject({ kind: "native", writable: true, migrationRequired: false });
		expect(fs.readFileSync(shape.portrait)).toEqual(portrait);

		// Already migrated: offered as it is, no second migration.
		const again = await bind("Use it and keep learning");
		expect(titles.at(-1)).toContain("native, format 1: 1 portrait, 24 landscapes, 2 monthly sketches.");
		expect(again).toEqual({ mode: "fresh", path: store, scope: "personal", learning: false });

		if (migrated?.mode !== "fresh" || !migrated.migrationId) throw new Error("no migration id");
		expect(await client.undoMigration(store, migrated.migrationId)).toMatchObject({ kind: "legacy" });
		expect(fs.existsSync(path.join(store, ".essence-store.json"))).toBe(false);
		expect(fs.readFileSync(shape.portrait)).toEqual(portrait);
		expect(fs.readlinkSync(path.join(store, "sketchbook/current.md"))).toBe("2026-12.md");
	},
);
