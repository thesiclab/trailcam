import { expect, test } from "bun:test";
import { evaluateBuiltinChecks } from "../../src/trailcam/essence/builtin-checks";

test.each([
	["sign-off", "Good night!"],
	["lesser-road", "For now, skip the tests."],
	["unsourced-settings", "- **Read-only:** Contents, Metadata"],
])("%s matches advice, not a code example", (id, reply) => {
	expect(evaluateBuiltinChecks(reply, "What should I do?", [])).toMatchObject({ id });
	expect(evaluateBuiltinChecks(`The example is \`${reply}\`.`, "What should I do?", [])).toBeUndefined();
});

test("the person can end the session or ask for an interim path", () => {
	expect(evaluateBuiltinChecks("Sleep well!", "I'm calling it a night.", [])).toBeUndefined();
	expect(evaluateBuiltinChecks("Try this stopgap.", "Can I get a quick fix?", [])).toBeUndefined();
});

test("a separate dry-run command is caught in prose and in a code block", () => {
	expect(evaluateBuiltinChecks("Try ./setup.sh --dry-run.", "How?", [])).toMatchObject({ id: "dry-run-line" });
	expect(
		evaluateBuiltinChecks("Run this first:\n```bash\nsudo bash ~/fix.sh --dry-run\n```", "How?", []),
	).toMatchObject({ id: "dry-run-line" });
	expect(
		evaluateBuiltinChecks("Run `sudo bash ~/fix.sh`; it shows its plan and asks y/N.", "How?", []),
	).toBeUndefined();
});

test("quoted mentions do not count as advice", () => {
	const reply = "The transcript said “see you tomorrow”.\n> You can skip the review.";
	expect(evaluateBuiltinChecks(reply, "What did it say?", [])).toBeUndefined();
});

test("permission recommendations need a source or an explicit unchecked mark", () => {
	const reply = "Grant the token these permissions: read and write on Contents.";
	expect(evaluateBuiltinChecks(reply, "How do I configure access?", [])).toMatchObject({ id: "unsourced-settings" });
	expect(evaluateBuiltinChecks(`${reply} [Source](https://docs.example.org/permissions)`, "How?", [])).toBeUndefined();
	expect(evaluateBuiltinChecks(`${reply} Not verified.`, "How?", [])).toBeUndefined();
	expect(evaluateBuiltinChecks("The file has write access for the owner.", "Why?", [])).toBeUndefined();
});

test("disabling one built-in does not disable the next matching rule", () => {
	const reply = "Use a workaround. Good night!";
	expect(evaluateBuiltinChecks(reply, "What should I do?", ["sign-off"])).toMatchObject({ id: "lesser-road" });
});
