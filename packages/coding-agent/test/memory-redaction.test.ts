import { describe, expect, it } from "bun:test";
import { redactMemorySecrets } from "@oh-my-pi/pi-coding-agent/memory-backend/redact";

const NPM_TOKEN = `npm_${"a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXy".slice(0, 36)}`;
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

describe("memory secret redaction", () => {
	it("redacts provider token shapes", () => {
		expect(redactMemorySecrets(`token is ${NPM_TOKEN} ok`)).toBe("token is [REDACTED] ok");
		expect(redactMemorySecrets(`id ${AWS_KEY}`)).toBe("id [REDACTED]");
		expect(redactMemorySecrets("ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("[REDACTED]");
		expect(redactMemorySecrets("xoxb-1234567890-abcdef")).toBe("[REDACTED]");
		expect(redactMemorySecrets("secret_aB3dEfGh1JkLmN0pQ")).toBe("[REDACTED]");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(24)}.${"b".repeat(20)}`;
		expect(redactMemorySecrets(`bearer ${jwt} sent`)).toBe("bearer [REDACTED] sent");
		expect(redactMemorySecrets("use password-supersecretvalue here")).toBe("use [REDACTED] here");
		expect(redactMemorySecrets("API token-abcdefghijklmnop leaked")).toBe("API [REDACTED] leaked");
	});

	it("leaves ordinary identifiers alone", () => {
		for (const identifier of [
			"passwordAuthenticationMiddleware",
			"tokenizationStrategy",
			"keyboardInterruptHandler",
			"token_bucket_rate_limiter",
			"secret_manager_client",
			"password_authentication",
			"token_authorization",
			"key_configuration",
		]) {
			expect(redactMemorySecrets(`calls ${identifier} twice`), identifier).toBe(`calls ${identifier} twice`);
		}
	});

	// 220 KB of one unbroken run. The earlier lookahead form took ~25s on this input and
	// would exceed the per-test timeout; a single pass returns in milliseconds.
	it("scans a large unbroken run without rescanning its tail", () => {
		const input = "token_aaaa-".repeat(20000);
		expect(redactMemorySecrets(input)).toBe(input);
	});
});
