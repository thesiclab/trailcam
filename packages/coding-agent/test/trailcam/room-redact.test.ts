import { describe, expect, it } from "bun:test";
import { redactCredentials } from "../../src/trailcam/room/redact";

const NPM_TOKEN = `npm_${"a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXy".slice(0, 36)}`;
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

describe("room credential redaction", () => {
	it("redacts provider token shapes", () => {
		expect(redactCredentials(`token is ${NPM_TOKEN} ok`)).toBe("token is [REDACTED] ok");
		expect(redactCredentials(`id ${AWS_KEY}`)).toBe("id [REDACTED]");
		expect(redactCredentials("ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("[REDACTED]");
		expect(redactCredentials("xoxb-1234567890-abcdef")).toBe("[REDACTED]");
		expect(redactCredentials("secret_aB3dEfGh1JkLmN0pQ")).toBe("[REDACTED]");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(24)}.${"b".repeat(20)}`;
		expect(redactCredentials(`bearer ${jwt} sent`)).toBe("bearer [REDACTED] sent");
		expect(redactCredentials("use password-supersecretvalue here")).toBe("use [REDACTED] here");
		expect(redactCredentials("API token-abcdefghijklmnop leaked")).toBe("API [REDACTED] leaked");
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
			expect(redactCredentials(`calls ${identifier} twice`), identifier).toBe(`calls ${identifier} twice`);
		}
	});

	// 220 KB of one unbroken run. The earlier lookahead form took ~25s on this input and
	// would exceed the per-test timeout; a single pass returns in milliseconds.
	it("scans a large unbroken run without rescanning its tail", () => {
		const input = "token_aaaa-".repeat(20000);
		expect(redactCredentials(input)).toBe(input);
	});
});
