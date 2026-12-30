import { expect, it } from "bun:test";
import { dispatchReceipts, prepareReceipt } from "@thesiclab/trailcam-ai/utils/dispatch-receipt";
import { convertToLlm } from "../../src/session/messages";
import { PublicDocExcerpt } from "../../src/session/public-doc-excerpt";
import {
	attachmentSource,
	fileSource,
	requestReceipt,
	summarySource,
	withWorkingProof,
	workingMemory,
} from "../../src/session/working-memory";

it("receipts testify to the retained file, summary and media blocks, not other candidates or user-visible store rows", () => {
	const messages = convertToLlm([
		{
			role: "fileMention",
			timestamp: 2,
			files: [
				{ path: "alpha.txt", content: "FILE-c292" },
				{ path: "never.txt", content: "OMIT-3602" },
			],
		},
		{
			role: "user",
			timestamp: 3,
			content: [
				{ type: "text", text: "Prompt" },
				{ type: "image", mimeType: "image/png", data: "YWJj" },
			],
		},
		{ role: "compactionSummary", method: "soft", timestamp: 4, tokensBefore: 80, summary: "SUMMARY-95dd" },
	]);
	const receipt = requestReceipt(
		{ messages },
		{
			system: "HIDDEN-0cd4",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: '<file path="alpha.txt">\nFILE-c292\n</file>' },
						{ type: "image", source: { data: "YWJj" } },
					],
				},
				messages[2],
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "PRIVATE-ddf3", signature: "SIGNATURE-b0c4" }],
				},
			],
		},
	);
	const ids = receipt.sources.map(s => s.id);
	expect(ids).toContain(fileSource("alpha.txt").id);
	expect(ids).not.toContain(fileSource("never.txt").id);
	expect(ids).toContain(attachmentSource(3, 1).id);
	expect(ids).toContain(summarySource(4).id);
	expect(JSON.stringify(receipt)).not.toMatch(
		/FILE-c292|OMIT-3602|alpha\.txt|SUMMARY-95dd|HIDDEN-0cd4|PRIVATE-ddf3|SIGNATURE-b0c4|YWJj/,
	);
});

it("a source descriptor cannot grant a preview of free-form chat summary text", () => {
	const text = "PRIVATE-SUMMARY-ac2e";
	const receipt = requestReceipt(
		{
			messages: [
				withWorkingProof({ role: "user", content: text, timestamp: 1 }, [
					{ source: { ...summarySource(1), publicExcerpt: text }, text },
				]),
			],
		},
		{ messages: [{ role: "user", content: text }] },
	);
	expect(receipt.sources.some(row => row.id === summarySource(1).id)).toBe(true);
	expect(JSON.stringify(receipt)).not.toContain(text);
});

it("only a genuine read of the approved public revision can reveal its exact outgoing portion", () => {
	const doc = "PUBLIC-A\nPUBLIC-SECTION-b51\nPUBLIC-C";
	const url = "trailcam://fixture.md";
	const publicDoc = new PublicDocExcerpt({ [url]: new Bun.CryptoHasher("sha256").update(doc).digest("hex") });
	const read = {},
		edited = {},
		local = {};
	publicDoc.attest(read, url, doc);
	publicDoc.attest(edited, url, `${doc}\nPRIVATE-REVISION-4a1`);
	publicDoc.attest(local, "file:///tmp/same-name.md", doc);
	const slice = "SECTION-b51";
	const oldReceipt = publicDoc.portion(read, url, url, doc, slice);
	expect(oldReceipt).toBe(slice);
	expect(publicDoc.portion(edited, url, url, doc, slice)).toBeUndefined();
	expect(publicDoc.portion(local, url, url, doc, slice)).toBeUndefined();
	expect(publicDoc.portion(JSON.parse(JSON.stringify(read)), url, url, doc, slice)).toBeUndefined();
	expect(publicDoc.portion(read, url, url, "PUBLIC-A", slice)).toBeUndefined();
	expect(publicDoc.portion(read, url, url, doc, `${slice}\nPRIVATE-HOOK`)).toBeUndefined();
	expect(publicDoc.portion(read, "local://another-doc", url, doc, slice)).toBeUndefined();
});
it("a prepared request does not become last sent until dispatched and never follows a switched chat", () => {
	let chat = "fixture:A";
	const manager = { getSessionId: () => chat };
	const first = workingMemory(manager);
	const dispatch = dispatchReceipts.run(
		body => {
			const receipt = requestReceipt({ messages: [] }, body);
			return () => first.publish(receipt);
		},
		() => prepareReceipt({ messages: [{ role: "user", content: "A-MARK" }] }),
	);
	expect(first.last()).toBeUndefined();
	chat = "fixture:B";
	const second = workingMemory(manager);
	dispatch!();
	expect(first.last()?.sources.map(s => s.id)).toContain("conversation");
	expect(second.last()).toBeUndefined();
});
