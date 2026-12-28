import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolSession } from "@thesiclab/trailcam-coding-agent/tools";
import { EvalTool } from "@thesiclab/trailcam-coding-agent/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-tool-call-check");

async function runCell(language: "js" | "py", code: string, extra: Partial<ToolSession>, timeout = 30) {
	const result = await new EvalTool(sandbox.session({}, extra)).execute("call", { language, code, timeout });
	return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

const secret = "made-up-value";
const placeholder = "$$SEC9$$";
/** Replaces one text by another in every field. */
const swap = (from: string, to: string) => (args: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(args).map(([key, value]) => [key, String(value).replaceAll(from, () => to)]));

for (const language of ["js", "py"] as const) {
	const wait = language === "js" ? "await " : "";
	const repeat = (call: string, seconds: number) =>
		language === "js"
			? `const end = Date.now() + ${seconds * 1000}; while (Date.now() < end) { await ${call}; await Bun.sleep(50); } print("ended");`
			: `import time\nend = time.time() + ${seconds}\nwhile time.time() < end:\n    ${call}\n    time.sleep(0.05)\nprint("ended")`;

	describe.skipIf(language === "py" && !PYTHON_INTEGRATION)(`hooks on write() and sh() in ${language}`, () => {
		it.each(['write("a.log", "x")', 'sh("true")'])(
			"a cell that keeps calling %s stops at its timeout",
			async call => {
				const out = await runCell(language, repeat(call, 5), { checkToolCall: async () => undefined }, 1);
				expect(out).not.toContain("ended");
				expect(out).toContain("timed out");
			},
			30_000,
		);

		it("the time a check waits does not count", async () => {
			const checkToolCall = async () => {
				await Bun.sleep(1_500);
				return undefined;
			};
			const out = await runCell(language, `${wait}write("a.log", "x")\nprint("ended")`, { checkToolCall }, 1);
			expect(out).toContain("ended");
			expect(await Bun.file(path.join(sandbox.dir(), "a.log")).text()).toBe("x");
		}, 30_000);

		it("input that a hook changes is written and run with the real values", async () => {
			const seen: string[] = [];
			const toolSecrets = {
				sanitizeArguments: swap(secret, placeholder),
				prepareArguments: swap(placeholder, secret),
			};
			await runCell(language, `${wait}write("a.log", "k=${secret}")\n${wait}sh("printf %s 'k=${secret}' > b.log")`, {
				getToolContext: () =>
					({ toolSecrets }) as unknown as ReturnType<NonNullable<ToolSession["getToolContext"]>>,
				checkToolCall: async ({ toolName, input }) => {
					seen.push(JSON.stringify(input));
					return toolName === "write"
						? { content: `${input.content}+hook` }
						: { command: String(input.command).replace("' >", "+hook' >") };
				},
			});
			for (const file of ["a.log", "b.log"])
				expect(await fs.readFile(path.join(sandbox.dir(), file), "utf8"), file).toBe(`k=${secret}+hook`);
			expect(seen).toHaveLength(2);
			for (const input of seen) {
				expect(input).toContain(placeholder);
				expect(input).not.toContain(secret);
			}
		}, 30_000);
	});
}

it("write() with a missing source fails and keeps the target, and files that report size 0 are copied", async () => {
	const dir = sandbox.dir();
	await Bun.write(path.join(dir, "keep.log"), "important");
	const code = [
		'try { await write("keep.log", Bun.file("typo.log")); print("wrote"); } catch (error) { print(error.code); }',
		'await write("empty.log", new Blob([]));',
		'if (process.platform === "linux") await write("cpu.log", Bun.file("/proc/version"));',
	].join("\n");
	const out = await runCell("js", code, { checkToolCall: async () => undefined });
	expect(out).toContain("ENOENT");
	expect(await Bun.file(path.join(dir, "keep.log")).text()).toBe("important");
	expect(await Bun.file(path.join(dir, "empty.log")).text()).toBe("");
	if (process.platform === "linux")
		expect(await fs.readFile(path.join(dir, "cpu.log"), "utf8")).toBe(await fs.readFile("/proc/version", "utf8"));
}, 30_000);
