import { afterEach, describe, expect, it, mock } from "bun:test";
import { AuthStorage } from "@thesiclab/trailcam-ai/auth-storage";

/**
 * Model discovery resolves its key through `keys.peek()`, and credential-scoped
 * catalogs (GitHub Copilot, Cursor) key their cache rows on the peeked
 * account. A peek that rotates accounts reads a different cache namespace on
 * every discovery pass, so one pass can replace another account's cached
 * catalog with the bundled fallback.
 */
describe("AuthStorage keys.peek", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("returns the same unexpired account on every call, skipping an expired one", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const now = Date.now();
		await storage.credentials.set("cursor", [
			{ type: "oauth", access: "expired-a", refresh: "refresh-a", expires: now - 60_000 },
			{ type: "oauth", access: "live-b", refresh: "refresh-b", expires: now + 3_600_000 },
			{ type: "oauth", access: "live-c", refresh: "refresh-c", expires: now + 3_600_000 },
		]);

		const peeks = [
			await storage.keys.peek("cursor"),
			await storage.keys.peek("cursor"),
			await storage.keys.peek("cursor"),
		];

		expect(peeks).toEqual(["live-b", "live-b", "live-b"]);
	});

	it("marks only the selected command, even when overrides change during resolution", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const pending = Promise.withResolvers<string>();
		storage.keys.setResolver(async value => (value === "!fixture" ? pending.promise : value));
		storage.keys.setConfig("fixture", "!fixture");
		const command = storage.keys.peekWithBinding("fixture");
		storage.keys.setRuntime("fixture", "same-bytes");
		pending.resolve("same-bytes");
		expect(await command).toEqual({ apiKey: "same-bytes", commandKey: true });
		expect(await storage.keys.peekWithBinding("fixture")).toEqual({ apiKey: "same-bytes" });
	});

	it("ChatGPT learning peeks only a current local OAuth row, never running a fallback or key command", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const accountId = "synthetic";
		const access = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.test`;
		const row = {
			type: "oauth" as const,
			accountId,
			orgId: accountId,
			access,
			refresh: "fixture",
			expires: Date.now() + 3600_000,
		};
		const peek = () => storage.keys.peekWithBinding("openai-codex", { localCodexLogin: {} });
		for (const bad of [
			{ ...row, expires: 0 },
			{ ...row, refresh: "__remote__" },
			{ ...row, accountId: "other" },
			{ type: "api_key" as const, key: "!fixture" },
		]) {
			await storage.credentials.set("openai-codex", bad);
			expect(await peek()).toBeUndefined();
		}
		await storage.credentials.set("openai-codex", row);
		expect(await peek()).toEqual({ apiKey: access, codexAccountId: accountId });
		storage.keys.setResolver(async () => {
			throw new Error("must not run");
		});
		storage.keys.setConfig("openai-codex", "!fixture");
		expect(await peek()).toBeUndefined();
	});

	it("never refreshes an expired sibling or guesses an unpinned ChatGPT account", async () => {
		const refresh = mock(async (): Promise<never> => {
			throw new Error("unexpected refresh");
		});
		const storage = await AuthStorage.create(":memory:", { refreshOAuthCredential: refresh });
		storages.push(storage);
		const row = (accountId: string, expires: number) => ({
			type: "oauth" as const,
			accountId,
			orgId: accountId,
			access: `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.synthetic`,
			refresh: `fixture-${accountId}`,
			expires,
		});
		const current = row("current", Date.now() + 3600_000);
		const provider = "openai-codex",
			sessionId = "synthetic";
		await storage.credentials.set(provider, [row("expired", Date.now() - 1000), current]);
		const peek = () => storage.keys.peekWithBinding(provider, { localCodexLogin: { sessionId } });
		expect(await peek()).toBeUndefined();
		const target = storage.oauth.accounts(provider, sessionId).find(a => a.accountId === current.accountId)!;
		expect(storage.sessions.pin(provider, sessionId, target.credentialId)).toBe(true);
		expect(await peek()).toEqual({ apiKey: current.access, codexAccountId: current.accountId });
		expect(refresh).not.toHaveBeenCalled();
	});

	it("treats an incomplete Kiro OAuth row as no credential and serves a complete sibling", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const expires = Date.now() + 3_600_000;
		// A row without `accountId` (the login id) cannot be encoded.
		const incomplete = {
			type: "oauth" as const,
			access: "incomplete-access",
			refresh: "refresh-a",
			expires,
			region: "us-east-1",
		};
		await storage.credentials.set("kiro", incomplete);
		expect(await storage.keys.peek("kiro")).toBeUndefined();
		expect(await storage.keys.peek("kiro", { includeExpired: true })).toBeUndefined();

		await storage.credentials.set("kiro", [
			incomplete,
			{ ...incomplete, access: "complete-access", refresh: "refresh-b", accountId: "login-b" },
		]);
		expect(JSON.parse((await storage.keys.peek("kiro")) ?? "null")).toMatchObject({
			kind: "oauth",
			token: "complete-access",
			loginId: "login-b",
		});
	});
});
