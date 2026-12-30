import { expect, test } from "bun:test";
import { SessionManager } from "../../src/session/session-manager";
import { essenceSource, fileSource, workingMemory } from "../../src/session/working-memory";
import { id, mark, readFile, readMemory, RequestFixture } from "./fixtures/working-memory-request";

function last(manager: SessionManager) {
	const receipt = workingMemory(manager).last();
	if (!receipt) throw new Error("No receipt for the dispatched request");
	return receipt;
}
function rows(manager: SessionManager, document: string) {
	return last(manager).sources.filter(row => row.id === essenceSource(document, "Automatic").id);
}
function wire(f: RequestFixture, index = -1) {
	const body = f.bodies.at(index);
	if (!body) throw new Error(`No Messages API request at index ${index}`);
	return body;
}

test("browsing stays local; the receipt reflects the selected revision and excerpt, not the entire store", async () => {
	await using f = new RequestFixture();
	await f.init();
	const { manager, session, browse } = await f.chat();
	await browse();
	expect(f.reads).toEqual([id.browse]);
	expect(f.bodies).toHaveLength(0);
	expect(workingMemory(manager).last()).toBeUndefined();
	await session.prompt("Plan the harvest.");
	const sent = wire(f);
	for (const text of [mark.identity, mark.excerpt, mark.rules]) expect(sent).toContain(text);
	// One page selected both as action rules and as a match was only sent once.
	expect(sent.split(mark.rules)).toHaveLength(2);
	expect(rows(manager, id.rules)).toHaveLength(1);
	expect(rows(manager, id.match)).toMatchObject([{ group: "Automatic", form: "excerpt" }]);
	for (const text of [mark.tail, mark.browse, mark.omitted]) expect(sent).not.toContain(text);
	for (const document of [id.browse, id.omitted]) expect(rows(manager, document)).toEqual([]);
	const recorded = structuredClone(last(manager));
	f.revision = mark.edited;
	expect(last(manager)).toEqual(recorded);
	await session.prompt("Plan the next harvest.");
	expect(wire(f)).toContain(mark.edited);
	expect(wire(f)).not.toContain(mark.excerpt);
	expect(rows(manager, id.match)).toMatchObject([{ group: "Automatic", form: "excerpt" }]);
	// A view can name what was sent without storing the source bodies or revealing browsed private titles.
	for (const text of [...Object.values(mark), id.browse]) expect(JSON.stringify(last(manager))).not.toContain(text);
}, 30_000);

test("counts the rewritten tool result actually sent, then drops it when the final payload omits the tool exchange", async () => {
	await using f = new RequestFixture();
	await f.init();
	const replacement = "EDITED-WIRE-821c";
	let omit = false;
	const { manager, session } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", event => {
					type Block = { type: string; id?: string; tool_use_id?: string; content?: unknown };
					const payload = structuredClone(event.payload) as {
						messages: { role: string; content: string | Block[] }[];
					};
					for (const message of payload.messages) {
						if (!Array.isArray(message.content)) continue;
						message.content = message.content.flatMap(block => {
							if (block.type === "tool_result" && block.tool_use_id === "toolu_revised")
								return omit ? [] : [{ ...block, content: replacement }];
							return omit && block.type === "tool_use" && block.id === "toolu_revised" ? [] : [block];
						});
					}
					payload.messages = payload.messages.filter(m => m.content.length > 0);
					return payload;
				});
			},
		],
	});
	f.replies.push(() => readMemory("toolu_revised", id.browse));
	await session.prompt("Inspect the quarry.");
	expect(f.reads).toContain(id.browse);
	expect(wire(f)).toContain(replacement);
	expect(wire(f)).not.toContain(mark.browse);
	expect(rows(manager, id.browse)).toMatchObject([{ group: "Manual", bytes: Buffer.byteLength(replacement) }]);
	omit = true;
	await session.prompt("Send just the update.");
	expect(wire(f)).not.toContain(replacement);
	expect(wire(f)).not.toContain(mark.browse);
	expect(rows(manager, id.browse)).toEqual([]);
}, 30_000);

test("previews exactly the theme-notes excerpt received on loopback, but not a result mixed with private text", async () => {
	await using f = new RequestFixture();
	await f.init();
	const url = "trailcam://theme-notes.md";
	const privateMarker = "PRIVATE-HOOK-e74f";
	let suffix = "";
	type Block = { type: string; tool_use_id?: string; content?: string | { type: string; text?: string }[] };
	type RequestBody = { messages: { content: string | Block[] }[] };
	const toolResult = (body: RequestBody) =>
		body.messages
			.flatMap(m => (Array.isArray(m.content) ? m.content : []))
			.find(b => b.type === "tool_result" && b.tool_use_id === "toolu_file");
	const { manager, session } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					const request = structuredClone(payload) as RequestBody;
					const result = toolResult(request);
					if (!result) return;
					const text =
						typeof result.content === "string"
							? result.content
							: result.content?.find(b => b.type === "text")?.text;
					const start = text?.indexOf("## Sasquatch themes") ?? -1;
					if (!text || start < 0) throw new Error("The read did not return the packaged theme notes");
					result.content = text.slice(start, start + 64) + suffix;
					return request;
				});
			},
		],
	});
	f.replies.push(() => readFile(`${url}:raw`));
	await session.prompt("Read the packaged theme notes.");
	const sent = toolResult(JSON.parse(wire(f)))?.content;
	if (typeof sent !== "string" || !sent.startsWith("## Sasquatch themes"))
		throw new Error("Missing clipped theme notes on loopback");
	expect(sent).toHaveLength(64);
	const docId = fileSource(url).id;
	expect(last(manager).sources.find(row => row.id === docId)).toMatchObject({
		publicExcerpt: sent,
		bytes: Buffer.byteLength(sent),
	});
	suffix = `\n${privateMarker}`;
	await session.prompt("Continue with the same document.");
	const mixed = toolResult(JSON.parse(wire(f)))?.content;
	expect(mixed).toBe(sent + suffix);
	const receipt = last(manager);
	expect(receipt.sources.find(row => row.id === docId)).toMatchObject({ bytes: Buffer.byteLength(sent + suffix) });
	expect(receipt.sources.every(row => row.publicExcerpt === undefined)).toBe(true);
	expect(JSON.stringify(receipt)).not.toContain(privateMarker);
}, 30_000);
