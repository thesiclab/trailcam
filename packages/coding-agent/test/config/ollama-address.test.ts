import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@thesiclab/trailcam-ai";
import { LoginCancelledError } from "@thesiclab/trailcam-ai/error";
import type { OAuthPrompt } from "@thesiclab/trailcam-ai/oauth/types";
import { ModelRegistry } from "@thesiclab/trailcam-coding-agent/config/model-registry";
import { connectOllamaAddress } from "@thesiclab/trailcam-coding-agent/config/ollama-address";
import { removeSyncWithRetries, Snowflake } from "@thesiclab/trailcam-utils";
import { parse } from "yaml";

/** A fake Ollama: `/api/tags` lists `models`, `/api/show` answers for each; records the Authorization it got. */
function fakeOllama(models: string[]) {
	const seen: (string | null)[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/api/tags") {
				seen.push(request.headers.get("authorization"));
				return Response.json({ models: models.map(name => ({ name, model: name })) });
			}
			if (pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools"] });
			return new Response("not found", { status: 404 });
		},
	});
	return { server, seen, address: `127.0.0.1:${server.port}`, baseUrl: `http://127.0.0.1:${server.port}` };
}

/** A host that answers the flow's prompts in order and records them. */
function answering(...answers: string[]) {
	const prompts: OAuthPrompt[] = [];
	return {
		prompts,
		onPrompt: async (prompt: OAuthPrompt) => {
			prompts.push(prompt);
			return answers.shift() ?? "";
		},
	};
}

describe("Ollama (address) login", () => {
	let dir: string;
	let configPath: string;
	const servers: Bun.Server<unknown>[] = [];

	beforeEach(() => {
		dir = path.join(os.tmpdir(), `omp-ollama-address-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		configPath = path.join(dir, "models.yml");
	});

	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
		removeSyncWithRetries(dir);
	});

	test("a server that answers is saved and its models reach the model picker", async () => {
		const ollama = fakeOllama(["qwen3:8b", "llama3.2:3b"]);
		servers.push(ollama.server);
		fs.writeFileSync(configPath, "# my models\nproviders: {}\n");

		const result = await connectOllamaAddress(configPath, answering(ollama.address, ""));

		expect(result).toEqual({ baseUrl: ollama.baseUrl, models: ["qwen3:8b", "llama3.2:3b"], configPath });
		const text = fs.readFileSync(configPath, "utf8");
		expect(text).toStartWith("# my models\n");
		expect(parse(text).providers.ollama).toEqual({
			baseUrl: ollama.baseUrl,
			api: "openai-responses",
			auth: "none",
			discovery: { type: "ollama" },
		});

		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, configPath, { fetch });
			await registry.refreshProvider("ollama", "online");
			const listed = registry
				.getAvailable()
				.filter(model => model.provider === "ollama")
				.map(model => [model.id, model.baseUrl]);
			expect(listed).toEqual([
				["qwen3:8b", `${ollama.baseUrl}/v1`],
				["llama3.2:3b", `${ollama.baseUrl}/v1`],
			]);
		} finally {
			authStorage.close();
		}
	});

	test("re-running changes the address; the key is sent and saved, and dropped when left empty", async () => {
		const first = fakeOllama(["a"]);
		const second = fakeOllama(["b"]);
		servers.push(first.server, second.server);

		await connectOllamaAddress(configPath, answering(first.baseUrl, "sk-proxy"));
		expect(first.seen).toEqual(["Bearer sk-proxy"]);
		expect(parse(fs.readFileSync(configPath, "utf8")).providers.ollama.headers).toEqual({
			Authorization: "Bearer sk-proxy",
		});

		const host = answering(second.address, "");
		await connectOllamaAddress(configPath, host);
		// The saved address is what the next run offers.
		expect(host.prompts[0]?.placeholder).toBe(first.baseUrl);
		expect(second.seen).toEqual([null]);
		const saved = parse(fs.readFileSync(configPath, "utf8")).providers.ollama;
		expect(saved.baseUrl).toBe(second.baseUrl);
		expect(saved.headers).toBeUndefined();
	});

	test("a server that does not answer is a clear error and nothing is saved", async () => {
		const gone = fakeOllama([]);
		gone.server.stop(true);

		await expect(connectOllamaAddress(configPath, answering(gone.address, ""))).rejects.toThrow(
			`Ollama at ${gone.baseUrl} did not answer`,
		);
		expect(fs.existsSync(configPath)).toBe(false);
	});

	test("an empty address cancels without saving", async () => {
		await expect(connectOllamaAddress(configPath, answering("  "))).rejects.toBeInstanceOf(LoginCancelledError);
		expect(fs.existsSync(configPath)).toBe(false);
	});
});
