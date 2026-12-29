import { expect, it } from "bun:test";
import type { ImageContent } from "@thesiclab/trailcam-ai";
import { parseArgs } from "@thesiclab/trailcam-coding-agent/cli/args";
import { buildInitialMessage } from "@thesiclab/trailcam-coding-agent/cli/initial-message";

it("prepends stdin and file content and consumes exactly the first CLI message", () => {
	const parsed = parseArgs(["first", "second"]);
	const images: ImageContent[] = [{ type: "image", data: "abc123", mimeType: "image/png" }];
	const result = buildInitialMessage({ parsed, stdinContent: "stdin", fileText: "file-", fileImages: images });
	expect(result).toMatchObject({ initialMessage: "stdin\nfile-first", initialImages: images });
	expect(parsed.messages).toEqual(["second"]);
});

it("consumes no arguments when there is no file or stdin input", () => {
	const parsed = parseArgs(["first", "second"]);
	const { initialMessage, initialImages } = buildInitialMessage({ parsed });
	expect(initialMessage).toBeUndefined();
	expect(initialImages).toBeUndefined();
	expect(parsed.messages).toEqual(["first", "second"]);
});

it.each([
	[
		["/share delete https://x/s/a#key", "next"],
		["/share delete https://x/s/a#key", "next"],
	],
	[["/share", "delete", "https://x/s/a#key"], ["/share delete https://x/s/a#key"]],
	[
		["first", "/share", "delete", "https://x/s/a#key"],
		["first", "/share delete https://x/s/a#key"],
	],
	[
		["/share", "this"],
		["/share", "this"],
	],
])("keeps a startup /share delete out of the prompt: %j", (argv, messages) => {
	const parsed = parseArgs(argv);
	expect(buildInitialMessage({ parsed }).initialMessage).toBeUndefined();
	expect(parsed.messages).toEqual(messages);
});

it("leaves /share delete out of the message that carries file or stdin content", () => {
	const parsed = parseArgs(["/share", "delete", "https://x/s/a#key"]);
	const result = buildInitialMessage({ parsed, stdinContent: "stdin", fileText: "file" });
	expect(result).toMatchObject({ initialMessage: "stdin\nfile", commandStart: 10 });
	expect(parsed.messages).toEqual(["/share delete https://x/s/a#key"]);
});
