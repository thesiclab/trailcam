import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	recordPredictionAcceptance,
	recordPredictionOffers,
} from "@thesiclab/trailcam-coding-agent/session/session-index";
import { getHistoryDbPath } from "@thesiclab/trailcam-utils";
import { $ } from "bun";
import { useTempAgentDir } from "./helpers/session-dirs-3";

describe("omp stats --predictions", () => {
	const dirs = useTempAgentDir("omp-prediction-stats-");
	const cli = path.join(import.meta.dir, "../src/cli.ts");

	async function stats(...args: string[]): Promise<string> {
		const result = await $`${process.execPath} ${cli} stats --predictions ${args}`.cwd(dirs.cwd).quiet().nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		return result.text();
	}

	it("reports accepted alternatives divided by all offers across sessions", async () => {
		const offers = recordPredictionOffers(
			"/sessions/first.jsonl",
			"first",
			"turn-a",
			["Run tests", "Show the diff"],
			"a/chat",
		);
		const accepted = offers![1]!;
		recordPredictionAcceptance(accepted);
		recordPredictionAcceptance(accepted);
		recordPredictionOffers("/sessions/second.jsonl", "second", "turn-b", ["Commit it"], "a/small");

		const text = await stats();
		expect(text).toContain("33.3% (1 of 3 offered alternatives)");
		expect(text).toContain("a/chat: 50.0% (1 of 2)");
		expect(JSON.parse(await stats("--json"))).toEqual({
			offered: 3,
			accepted: 1,
			acceptanceRate: 1 / 3,
			models: [
				{ model: "a/chat", offered: 2, accepted: 1 },
				{ model: "a/small", offered: 1, accepted: 0 },
			],
		});
	});

	it("counts offers logged before the model was, and adds new ones to the same log", async () => {
		{
			using db = new Database(getHistoryDbPath(dirs.dir));
			db.run(`
CREATE TABLE composer_prediction_offers (
	id INTEGER PRIMARY KEY AUTOINCREMENT, session_path TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
	text TEXT NOT NULL, UNIQUE (session_id, turn_id, text)
);
CREATE TABLE composer_prediction_accepts (
	offer_id INTEGER PRIMARY KEY REFERENCES composer_prediction_offers(id) ON DELETE CASCADE
);
INSERT INTO composer_prediction_offers VALUES (1, '/old.jsonl', 'old', 'turn', 'Run tests');
INSERT INTO composer_prediction_accepts VALUES (1);
			`);
		}
		const old = { model: null, offered: 1, accepted: 1 };
		expect(JSON.parse(await stats("--json")).models).toEqual([old]);

		recordPredictionOffers("/new.jsonl", "new", "turn", ["Commit it"], "a/small");
		expect(JSON.parse(await stats("--json")).models).toEqual([old, { model: "a/small", offered: 1, accepted: 0 }]);
	});

	it("reports no observations without creating a history database", async () => {
		expect(await stats()).toContain("No composer predictions recorded");
		expect(await Bun.file(getHistoryDbPath(dirs.dir)).exists()).toBe(false);
	});

	it("reports an undefined rate for legacy history without prediction tables", async () => {
		using db = new Database(getHistoryDbPath(dirs.dir));
		db.run("CREATE TABLE history(prompt TEXT); INSERT INTO history VALUES ('An ordinary prompt');");
		expect(JSON.parse(await stats("--json"))).toEqual({ offered: 0, accepted: 0, acceptanceRate: null, models: [] });
	});
});
