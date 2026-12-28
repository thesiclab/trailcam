/**
 * Regression coverage for extension usage in `omp usage` (#13579) and
 * `models.yml`-only provider credentials (#16081).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type UsageReport } from "@thesiclab/trailcam-ai";
import type { UsageCommandArgs } from "@thesiclab/trailcam-coding-agent/cli/usage-cli";
import { Settings } from "@thesiclab/trailcam-coding-agent/config/settings";
import * as utils from "@thesiclab/trailcam-utils";
import { TempDir } from "@thesiclab/trailcam-utils";
import { memoryAuthStorage, runUsageJson, useUsageEnv } from "./helpers/tcodingagen35-usage";

/** Registers `provider` with a usage endpoint; `extra` adds provider config fields. */
const extensionSource = (provider: string, limits: string, extra = "") => `export default function (pi) {
	pi.registerProvider(${JSON.stringify(provider)}, {${extra}
		usage: { id: ${JSON.stringify(provider)}, async fetchUsage() {
			return { provider: ${JSON.stringify(provider)}, fetchedAt: Date.now(), limits: ${limits} };
		} },
	});
}`;
const CREDITS = `[{ id: "credits", label: "Credits", scope: { provider: "ext-usage" },
	amount: { used: 6, limit: 10, unit: "usd", usedFraction: 0.6 } }]`;

class BrokerUsageStore extends SqliteAuthCredentialStore {
	async fetchUsageReports(): Promise<UsageReport[]> {
		return [{ provider: "anthropic", fetchedAt: Date.now(), limits: [] }];
	}
}

let tmp: TempDir;
let extPath: string;
let authStorage: AuthStorage;

beforeEach(async () => {
	tmp = await TempDir.create("issue-13579-");
	extPath = tmp.join("ext.ts");
	await Bun.write(extPath, extensionSource("ext-usage", CREDITS));
	authStorage = memoryAuthStorage();
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	useUsageEnv(authStorage);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

interface UsageOutput {
	reports: Array<{ provider: string; limits: Array<{ id: string }> }>;
	accountsWithoutUsage: Array<{ provider: string }>;
}

async function usageJson(options: Partial<UsageCommandArgs>): Promise<UsageOutput> {
	return runUsageJson<UsageOutput>({ provider: "ext-usage", ...options });
}

const limitIds = (output: UsageOutput) => output.reports.map(report => [report.provider, report.limits.map(l => l.id)]);

test("omp usage reports accounts through an extension-registered usage provider (issue #13579)", async () => {
	const output = await usageJson({ extensions: [extPath], noExtensions: true });
	expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
	expect(output.accountsWithoutUsage).toEqual([]);
});

test("omp usage fetches extension quota for a models.yml-only credential", async () => {
	const previousAgentDir = utils.getAgentDir();
	const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	try {
		utils.setAgentDir(tmp.path());
		const model = { id: "example", name: "Example", reasoning: false, input: ["text"], contextWindow: 8192 };
		const provider = { baseUrl: "https://example.test/v1", api: "openai-completions", apiKey: "sk-configured" };
		await Bun.write(
			tmp.join("models.yml"),
			Bun.YAML.stringify({
				providers: {
					"ext-usage": {
						...provider,
						models: [{ ...model, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
					},
				},
			}),
		);
		await authStorage.credentials.set("ext-usage", []);

		const output = await usageJson({ extensions: [extPath], noExtensions: true });
		expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
		expect(output.accountsWithoutUsage).toEqual([]);
	} finally {
		utils.setAgentDir(previousAgentDir);
		if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
	}
});

test("omp usage fetches extension usage without discovering the extension's model catalog", async () => {
	const marker = tmp.join("catalog-fetched");
	const catalogExtPath = tmp.join("catalog-ext.ts");
	const catalog = `
		baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "literal-key",
		fetchDynamicModels: async () => { await Bun.write(${JSON.stringify(marker)}, "fetched"); return []; },`;
	await Bun.write(catalogExtPath, extensionSource("ext-catalog", "[]", catalog));

	const output = await usageJson({ extensions: [catalogExtPath], noExtensions: true, provider: "ext-catalog" });
	expect(output.reports.map(report => report.provider)).toEqual(["ext-catalog"]);
	expect(await Bun.file(marker).exists()).toBe(false);
});

test("omp usage loads usage providers from the extensions setting", async () => {
	vi.spyOn(utils, "getProjectDir").mockReturnValue(tmp.path());
	vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(Settings.isolated({ extensions: [extPath] }));

	const output = await usageJson({});
	expect(output.reports.map(report => report.provider)).toEqual(["ext-usage"]);
});

test("omp usage combines broker reports with locally registered extension usage", async () => {
	authStorage.close();
	authStorage = new AuthStorage(new BrokerUsageStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	await authStorage.credentials.set("anthropic", { type: "api_key", key: "sk-broker" });
	const brokerProbe = vi.fn(async (): Promise<UsageReport> => ({ provider: "anthropic", fetchedAt: 0, limits: [] }));
	authStorage.usage.setProvider("anthropic", { id: "anthropic", fetchUsage: brokerProbe });
	useUsageEnv(authStorage);

	const output = await usageJson({ extensions: [extPath], noExtensions: true, provider: undefined });
	expect(limitIds(output)).toEqual([
		["anthropic", []],
		["ext-usage", ["credits"]],
	]);
	expect(output.accountsWithoutUsage).toEqual([]);
	expect(brokerProbe).not.toHaveBeenCalled();
});

test("omp usage prefers extension usage over the broker's retry-after report for that provider", async () => {
	class BlockedBrokerStore extends SqliteAuthCredentialStore {
		async fetchUsageReports(): Promise<UsageReport[]> {
			return [
				{
					provider: "ext-usage",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "retry-after",
							label: "Usage limit",
							scope: { provider: "ext-usage" },
							window: { id: "retry-after", label: "Retry-after", resetsAt: Date.now() + 60_000 },
							amount: { usedFraction: 1, unit: "unknown" },
							status: "exhausted",
						},
					],
				},
			];
		}
	}
	authStorage.close();
	authStorage = new AuthStorage(new BlockedBrokerStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	useUsageEnv(authStorage);

	const output = await usageJson({ extensions: [extPath], noExtensions: true });
	expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
});
