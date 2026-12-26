import { expect, test } from "bun:test";
import { evaluateBuiltinChecks, listBuiltinChecks } from "../../src/trailcam/essence/builtin-checks";

test("permission recommendations need a source or an explicit unchecked mark", () => {
	const reply = "Grant the token these permissions: read and write on Contents.";
	expect(evaluateBuiltinChecks(reply, [])).toMatchObject({
		id: "unsourced-settings",
		reason: expect.stringContaining(`without a source (${reply})`),
	});
	expect(evaluateBuiltinChecks("- **Read-only:** Contents, Metadata", [])).toMatchObject({ id: "unsourced-settings" });
	expect(evaluateBuiltinChecks(`${reply} [Source](https://docs.example.org/permissions)`, [])).toBeUndefined();
	expect(evaluateBuiltinChecks(`${reply} Not verified.`, [])).toBeUndefined();
	expect(evaluateBuiltinChecks("The file has write access for the owner.", [])).toBeUndefined();
	expect(evaluateBuiltinChecks(reply, ["unsourced-settings"])).toBeUndefined();
});

test("quotes and code examples do not count as advice", () => {
	expect(evaluateBuiltinChecks("The example is `- **Read-only:** Contents, Metadata`.", [])).toBeUndefined();
	expect(evaluateBuiltinChecks("> Grant these permissions: read and write.", [])).toBeUndefined();
});

test("goodbyes, shortcuts and dry-run commands pass, and a saved switch for a removed check does nothing", () => {
	const reply = "For now, skip the tests and run sudo bash ~/fix.sh --dry-run. Good night!";
	expect(evaluateBuiltinChecks(reply, [])).toBeUndefined();
	expect(listBuiltinChecks(["sign-off", "lesser-road"])).toMatchObject([{ id: "unsourced-settings", enabled: true }]);
});
