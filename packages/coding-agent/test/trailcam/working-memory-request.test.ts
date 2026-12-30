import { expect, test } from "bun:test";
import { observeCollabGuests } from "../../src/session/collab-private-turn";
import { SessionManager } from "../../src/session/session-manager";
import { changeSource, closedSources } from "../../src/session/source-closure";
import { essenceSource, fileSource, workingDetail, workingMemory } from "../../src/session/working-memory";
import {
	createPlan,
	id,
	mark,
	ok,
	readFile,
	readMemory,
	RequestFixture,
	summary,
} from "./fixtures/working-memory-request";

function last(manager: SessionManager) {
	const receipt = workingMemory(manager).last();
	if (!receipt) throw new Error("No receipt for the dispatched request");
	return receipt;
}
function rows(manager: SessionManager, document: string) {
	return last(manager).sources.filter(row => row.id === essenceSource(document, "Automatic").id);
}
function change(manager: SessionManager, document: string, action: "open" | "close", actor: "user" | "agent") {
	return changeSource(manager, essenceSource(document, "Automatic").id, action, actor);
}
function wire(f: RequestFixture, index = -1) {
	const body = f.bodies.at(index);
	if (!body) throw new Error(`No Messages API request at index ${index}`);
	return body;
}

type Block = { type: string; tool_use_id?: string; content?: string | { type: string; text?: string }[] };
type RequestBody = { messages: { content: string | Block[] }[] };
function toolResult(body: RequestBody, callId: string) {
	return body.messages
		.flatMap(m => (Array.isArray(m.content) ? m.content : []))
		.find(b => b.type === "tool_result" && b.tool_use_id === callId);
}
function resultText(block: Block | undefined) {
	return typeof block?.content === "string" ? block.content : block?.content?.find(b => b.type === "text")?.text;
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

test("owner inspection uses optional Essence from the actual dispatch, never names or bodies in receipt JSON", async () => {
	await using f = new RequestFixture();
	await f.init();
	const body = "Water the north orchard only after the frost clears.";
	f.revision = body;
	const { session, manager } = await f.chat();
	await session.prompt("harvest");
	const first = rows(manager, id.match)[0]!;
	expect(wire(f)).toContain(body);
	expect(workingDetail(first)).toEqual({ name: id.match, text: body });
	expect(workingDetail({ ...first })).toBeUndefined();
	expect(workingDetail(rows(manager, id.rules)[0]!)).toBeUndefined();
	expect(workingDetail(last(manager).sources.find(s => s.id === "identity")!)).toBeUndefined();
	for (const text of [body, id.match, mark.identity, mark.rules])
		expect(JSON.stringify(last(manager))).not.toContain(text);
	const unshare = observeCollabGuests(manager, () => false);
	try {
		expect(workingDetail(first)).toBeUndefined();
	} finally {
		unshare();
	}
	const other = await f.chat();
	f.revision = "Stack the empty crates in the west shed.";
	await other.session.prompt("harvest");
	expect(workingDetail(rows(other.manager, id.match)[0]!)?.text).toBe(f.revision);
	expect(workingDetail(first)?.text).toBe(body);
	f.revision = "Use the sample value: password=secret-fixture-only";
	await session.prompt("harvest");
	expect(wire(f)).toContain(f.revision);
	expect(workingDetail(rows(manager, id.match)[0]!)).toBeUndefined();
	expect(workingDetail(first)).toBeUndefined();
}, 30_000);

test("manual Essence detail is the paired supplied slice and not a late replacement", async () => {
	await using f = new RequestFixture();
	await f.init();
	f.revision = "Keep the covered crates in the cold store.";
	let replace = "covered crates";
	const { manager, session } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					const request = structuredClone(payload) as RequestBody;
					const row = toolResult(request, "toolu_cold");
					if (!row) return;
					row.content = replace;
					return request;
				});
			},
		],
	});
	f.replies.push(() => readMemory("toolu_cold", id.match));
	await session.prompt("Inspect the page deliberately.");
	const row = rows(manager, id.match).find(s => s.group === "Manual")!;
	expect(resultText(toolResult(JSON.parse(wire(f)), "toolu_cold"))).toBe(replace);
	expect(workingDetail(row)).toEqual({ name: id.match, text: replace });
	for (const text of [replace, id.match]) expect(JSON.stringify(last(manager))).not.toContain(text);
	replace = "A replacement that did not come from the source.";
	await session.prompt("Continue.");
	expect(resultText(toolResult(JSON.parse(wire(f)), "toolu_cold"))).toBe(replace);
	expect(workingDetail(rows(manager, id.match)[0]!)).toBeUndefined();
	expect(workingDetail(row)).toBeUndefined();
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
	const { manager, session } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					const request = structuredClone(payload) as RequestBody;
					const result = toolResult(request, "toolu_file");
					if (!result) return;
					const text = resultText(result);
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
	const sent = resultText(toolResult(JSON.parse(wire(f)), "toolu_file"));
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
	const mixed = resultText(toolResult(JSON.parse(wire(f)), "toolu_file"));
	expect(mixed).toBe(sent + suffix);
	const receipt = last(manager);
	expect(receipt.sources.find(row => row.id === docId)).toMatchObject({ bytes: Buffer.byteLength(sent + suffix) });
	expect(receipt.sources.every(row => row.publicExcerpt === undefined)).toBe(true);
	expect(JSON.stringify(receipt)).not.toContain(privateMarker);
}, 30_000);

test("two chats keep separate public document and task summary receipts; closing never journals their text", async () => {
	await using f = new RequestFixture();
	await f.init();
	const docs = await f.chat();
	let planSlice: string | undefined;
	const plan = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					if (planSlice === undefined) return;
					const body = structuredClone(payload) as RequestBody;
					const result = toolResult(body, "toolu_plan");
					if (!result) return;
					result.content = planSlice;
					return body;
				});
			},
		],
	});
	const url = "trailcam://doctor.md";
	f.replies.push(() => readFile(url));
	await docs.session.prompt("Read the packaged user guide.");
	const docWire = resultText(toolResult(JSON.parse(wire(f)), "toolu_file"));
	if (!docWire?.includes("Doctor is read-only.")) throw new Error("Missing public document at the recipient");
	const docId = fileSource(url).id;
	expect(last(docs.manager).sources.find(row => row.id === docId)?.publicExcerpt).toBe(docWire);
	f.replies.push(() => readFile(`${url}:3`, "toolu_range"));
	await docs.session.prompt("Keep the opening section.");
	const ranged = resultText(toolResult(JSON.parse(wire(f)), "toolu_range"));
	if (!ranged?.includes("more lines in resource.")) throw new Error("Missing paged document on loopback");
	const publicPart = ranged.slice(0, ranged.lastIndexOf("\n\n["));
	expect(
		last(docs.manager)
			.sources.filter(s => s.id === docId && s.form === "excerpt")
			.map(s => s.publicExcerpt),
	).toContain(publicPart);
	const docReceipt = structuredClone(last(docs.manager));

	const names = ["Sort the cedar samples", "Label the birch samples"];
	f.replies.push(() => createPlan(names));
	await plan.session.prompt("Make a sample plan.");
	const progress = "Overall: 0/2 done, 2 open.";
	const result = resultText(toolResult(JSON.parse(wire(f)), "toolu_plan"));
	if (!result?.includes(progress)) throw new Error("Missing task progress at the recipient");
	expect(wire(f)).not.toContain("Doctor is read-only.");
	for (const name of names) expect(result).toContain(name);
	const receipt = last(plan.manager);
	const row = receipt.sources.find(s => s.publicExcerpt === progress);
	expect(row?.form).toBe("summary");
	if (!row) throw new Error("Missing receipt for verified task counts");
	for (const text of [...names, "Private phase", "Doctor is read-only."])
		expect(JSON.stringify(receipt)).not.toContain(text);
	expect(last(docs.manager)).toEqual(docReceipt);

	expect(changeSource(plan.manager, row.id, "close", "user").ok).toBe(true);
	const journal = plan.manager
		.getEntries()
		.filter(e => e.type === "custom" && e.customType === "working-memory:source-control:v1");
	expect(journal).toHaveLength(1);
	for (const text of [progress, ...names, "Private phase", "publicExcerpt"])
		expect(JSON.stringify(journal)).not.toContain(text);
	expect(last(plan.manager)).toBe(receipt);
	await plan.session.prompt("Continue without the plan.");
	expect(toolResult(JSON.parse(wire(f)), "toolu_plan")).toBeUndefined();
	expect(last(plan.manager).sources.some(s => s.id === row.id)).toBe(false);
	expect(changeSource(plan.manager, row.id, "open", "user").ok).toBe(true);
	planSlice = "0/2 done";
	await plan.session.prompt("Retain the short progress line.");
	const clipped = resultText(toolResult(JSON.parse(wire(f)), "toolu_plan"));
	expect(clipped).toBe(planSlice);
	expect(last(plan.manager).sources.find(s => s.id === row.id)?.publicExcerpt).toBe(clipped);
	planSlice = names[0];
	await plan.session.prompt(`The progress I remember is: ${progress}`);
	expect(resultText(toolResult(JSON.parse(wire(f)), "toolu_plan"))).toBe(planSlice);
	const replaced = last(plan.manager);
	expect(replaced.sources.find(s => s.id === row.id)?.publicExcerpt).toBeUndefined();
	expect(JSON.stringify(replaced)).not.toContain(names[0]!);

	expect(last(docs.manager)).toEqual(docReceipt);
}, 30_000);

test("closing a file excerpt and attachment changes replay, not the original file or the user's caption", async () => {
	await using f = new RequestFixture();
	await f.init();
	const path = f.kit.dir.join("project", "sensitive-name-f834.txt");
	const first = "FILE-LINE-9f97",
		second = "UNREAD-LINE-4af8";
	await Bun.write(path, `${first}\n${second}\n`);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	const { manager, session } = await f.chat();
	f.replies.push(() => readFile(`${path}:raw:1`));
	await session.prompt("Caption for the sample image.", {
		images: [{ type: "image", data: png, mimeType: "image/png" }],
	});
	expect(wire(f)).toContain(first);
	expect(wire(f)).not.toContain(second);
	const receipt = last(manager);
	const file = receipt.sources.find(row => row.id === fileSource(path).id);
	const attachment = receipt.sources.find(row => row.form === "attachment");
	if (!file || !attachment) throw new Error("The file excerpt and image need separate receipts");
	expect(file.form).toBe("excerpt");
	expect(file.group).toBe("Manual");
	const image = (JSON.parse(wire(f)).messages as { content: { type: string; source?: { data: string } }[] | string }[])
		.flatMap(m => (typeof m.content === "string" ? [] : m.content))
		.find(part => part.type === "image")?.source?.data;
	if (!image) throw new Error("Expected inline image at recipient");
	for (const secret of ["sensitive-name-f834", first, second, image])
		expect(JSON.stringify(receipt)).not.toContain(secret);
	expect(changeSource(manager, file.id, "close", "user").ok).toBe(true);
	expect(changeSource(manager, attachment.id, "close", "user").ok).toBe(true);
	await session.prompt("Retain the caption.");
	expect(wire(f)).toContain("Caption for the sample image.");
	expect(wire(f)).not.toContain(image);
	expect(wire(f)).not.toContain(first);
	expect(await Bun.file(path).text()).toBe(`${first}\n${second}\n`);
	expect(changeSource(manager, file.id, "open", "user").ok).toBe(true);
	expect(changeSource(manager, attachment.id, "open", "user").ok).toBe(true);
	await session.prompt("Restore both.");
	expect(wire(f)).toContain(first);
	expect(wire(f)).toContain(image);
}, 30_000);

test("a late payload hook replaying a closed result cannot produce a receipt claiming complete exclusion", async () => {
	await using f = new RequestFixture();
	await f.init();
	let prior: unknown[] | undefined;
	let replay = false;
	const { manager, session } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					const request = payload as { messages: unknown[] };
					if (replay && prior) return { ...request, messages: [...prior, ...request.messages] };
					if (JSON.stringify(request.messages).includes(mark.browse)) prior = structuredClone(request.messages);
				});
			},
		],
	});
	f.replies.push(() => readMemory("toolu_copy", id.browse));
	await session.prompt("Inspect the sample once.");
	expect(wire(f)).toContain(mark.browse);
	expect(prior).toBeDefined();
	expect(change(manager, id.browse, "close", "user").ok).toBe(true);
	replay = true;
	await session.prompt("Now continue.");
	const sent = wire(f);
	expect(sent).toContain("Now continue.");
	// An implementation may enforce the exclusion even after this hook. If not,
	// the receipt must identify the still-present source or mark its accounting incomplete.
	if (sent.includes(mark.browse)) {
		expect(rows(manager, id.browse).length > 0 || last(manager).partial).toBe(true);
	} else {
		expect(rows(manager, id.browse)).toEqual([]);
	}
}, 30_000);

test("a resumed text summary is a distinct source: close omits its words, reopen restores them", async () => {
	await using f = new RequestFixture();
	await f.init();
	const manager = SessionManager.create(f.cwd, f.kit.dir.join("sessions"));
	manager.appendMessage({ role: "user", content: "Old sample.", timestamp: 1 });
	const keep = manager.appendMessage({ role: "user", content: "Keep this sample.", timestamp: 2 });
	const summaryText = "The north field was planted before the rain.";
	manager.appendCompaction(summaryText, undefined, keep, 25);
	await manager.ensureOnDisk();
	let clip = false;
	const part = "planted before the rain";
	const { session, manager: resumed } = await f.chat({
		extensions: [
			api => {
				api.on("before_provider_request", ({ payload }) => {
					if (!clip) return;
					const request = structuredClone(payload) as {
						messages: { role: string; content: string | { type: string; text?: string }[] }[];
					};
					for (const m of request.messages) {
						if (m.role !== "user") continue;
						if (typeof m.content === "string") m.content = m.content.replace(summaryText, part);
						else
							for (const b of m.content)
								if (b.type === "text" && b.text) b.text = b.text.replace(summaryText, part);
					}
					return request;
				});
			},
		],
		manager: await SessionManager.open(manager.getSessionFile()!, f.kit.dir.join("sessions")),
	});
	await session.prompt("Continue the sample.");
	expect(wire(f)).toContain(summaryText);
	const saved = last(resumed).sources.find(row => row.form === "summary");
	if (!saved) throw new Error("The provider received a text summary with no matching source");
	expect(workingDetail(saved)).toEqual({ name: "Conversation summary", text: summaryText });
	expect(JSON.stringify(last(resumed))).not.toContain(summaryText);
	expect(changeSource(resumed, saved.id, "close", "user").ok).toBe(true);
	await session.prompt("Continue without the summary.");
	expect(wire(f)).not.toContain(summaryText);
	expect(wire(f)).toContain("Keep this sample.");
	expect(last(resumed).sources.some(row => row.id === saved.id)).toBe(false);
	expect(changeSource(resumed, saved.id, "open", "user").ok).toBe(true);
	await session.prompt("Restore the summary.");
	expect(wire(f)).toContain(summaryText);
	expect(last(resumed).sources.some(row => row.id === saved.id)).toBe(true);
	clip = true;
	await session.prompt("Continue with the shorter summary.");
	expect(wire(f)).not.toContain(summaryText);
	expect(wire(f)).toContain(part);
	const clipped = last(resumed).sources.find(row => row.id === saved.id)!;
	expect(workingDetail(clipped)?.text).toBe(part);
	expect(workingDetail(saved)).toBeUndefined();
	await session.registerNamedSecret("late-summary", summaryText, { ephemeral: true });
	expect(workingDetail(clipped)).toBeUndefined();
	await session.prompt("Continue again.");
	expect(last(resumed).sources.flatMap(s => workingDetail(s) ?? [])).not.toContainEqual({
		name: "Conversation summary",
		text: part,
	});
}, 30_000);

test("a close made in flight changes the queued follow-up, not the sent receipt, other chat, or protected identity", async () => {
	await using f = new RequestFixture();
	await f.init();
	const a = await f.chat();
	const b = await f.chat();
	await b.session.prompt("harvest for chat B");
	const beforeB = structuredClone(last(b.manager));
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	f.replies.push(async () => {
		arrived.resolve();
		await release.promise;
		return ok();
	});
	const running = a.session.prompt("harvest for chat A");
	try {
		await Promise.race([
			arrived.promise,
			running.then(() => {
				throw new Error("No in-flight Messages request");
			}),
		]);
		expect(wire(f)).toContain(mark.excerpt);
		expect(rows(a.manager, id.match)).toHaveLength(1);
		const sent = structuredClone(last(a.manager));
		expect(change(a.manager, "portrait", "close", "user").ok).toBe(false);
		expect(closedSources(a.manager).has(essenceSource("portrait", "Automatic").id)).toBe(false);
		expect(change(a.manager, id.match, "close", "user").ok).toBe(true);
		expect(closedSources(a.manager).get(essenceSource(id.match, "Automatic").id)?.actor).toBe("user");
		expect(last(a.manager)).toEqual(sent);
		await a.session.followUp("harvest follow-up for A");
	} finally {
		release.resolve();
		await running;
	}
	await a.session.waitForIdle();
	expect(wire(f)).toContain("harvest follow-up for A");
	expect(wire(f)).not.toContain(mark.excerpt);
	expect(wire(f)).toContain(mark.identity);
	expect(rows(a.manager, id.match)).toEqual([]);
	expect(last(b.manager)).toEqual(beforeB);
	await b.session.prompt("another harvest for B");
	expect(wire(f)).toContain(mark.excerpt);
	expect(wire(f)).not.toContain("harvest follow-up for A");
}, 30_000);

test("manual tool history is excluded following a close; only an intentional read revives an agent-closed page", async () => {
	await using f = new RequestFixture();
	await f.init();
	const { session, manager } = await f.chat();
	f.replies.push(() => readMemory("toolu_first", id.match));
	await session.prompt("Inspect the page.");
	expect(wire(f, -2)).not.toContain(mark.tail);
	expect(wire(f)).toContain(mark.tail);
	expect(rows(manager, id.match)).toMatchObject([{ group: "Manual" }]);
	expect(change(manager, id.match, "close", "agent").ok).toBe(true);
	await session.prompt("harvest again");
	expect(wire(f)).not.toContain(mark.tail);
	expect(wire(f)).not.toContain(mark.excerpt);
	// A fresh, successful tool read, not another automatic match, can reopen this closure.
	f.replies.push(() => readMemory("toolu_intentional", id.match));
	await session.prompt("Inspect it intentionally.");
	expect(wire(f, -2)).not.toContain(mark.tail);
	expect(wire(f)).toContain(mark.tail);
	expect(rows(manager, id.match).some(row => row.group === "Manual")).toBe(true);
	expect(closedSources(manager).has(essenceSource(id.match, "Manual").id)).toBe(false);
	// A user close is sticky through both a trigger and a tool continuation.
	expect(change(manager, id.match, "close", "user").ok).toBe(true);
	f.replies.push(() => readMemory("toolu_user_closed", id.match));
	await session.prompt("harvest once more");
	for (const body of f.bodies.slice(-2)) {
		expect(body).not.toContain(mark.tail);
		expect(body).not.toContain(mark.excerpt);
	}
	expect(closedSources(manager).get(essenceSource(id.match, "Manual").id)?.actor).toBe("user");
	expect(change(manager, id.match, "open", "agent").ok).toBe(false);
	expect(change(manager, id.match, "open", "user").ok).toBe(true);
	await session.prompt("harvest restored");
	expect(wire(f)).toContain(mark.tail); // unmodified tool history returns without another read
	expect(wire(f)).toContain(mark.excerpt);
}, 30_000);

test("closing a page does not erase the same literal independently typed by the user", async () => {
	await using f = new RequestFixture();
	await f.init();
	const { session, manager } = await f.chat();
	await session.prompt("harvest");
	expect(wire(f)).toContain(mark.excerpt);
	expect(change(manager, id.match, "close", "user").ok).toBe(true);
	await session.prompt(`harvest; my own copy: ${mark.excerpt}`);
	expect(wire(f)).toContain(`my own copy: ${mark.excerpt}`);
	expect(wire(f).split(mark.excerpt)).toHaveLength(2);
	expect(rows(manager, id.match)).toEqual([]);
}, 30_000);

test("compaction and disk resume retain the closure, not the closed tool output; reopen restores selection", async () => {
	await using f = new RequestFixture();
	await f.init();
	const { session, manager } = await f.chat();
	f.replies.push(() => readMemory("toolu_compact", id.match));
	await session.prompt("Inspect for later.");
	expect(wire(f)).toContain(mark.tail);
	expect(change(manager, id.match, "close", "user").ok).toBe(true);
	await session.prompt("Keep this checkpoint.");
	const start = f.bodies.length;
	f.replies.push(summary);
	await session.compact();
	expect(f.bodies.length).toBeGreaterThan(start);
	for (const body of f.bodies.slice(start)) expect(body).not.toContain(mark.tail);
	await session.prompt("harvest after compaction");
	expect(wire(f)).toContain("harvest after compaction");
	expect(wire(f)).not.toContain(mark.excerpt);
	expect(wire(f)).not.toContain(mark.tail);
	// An opaque compaction may be omitted wholesale while a source remains closed.
	const file = manager.getSessionFile()!;
	await manager.flush();
	await session.dispose();
	const resumed = await f.chat({ manager: await SessionManager.open(file, f.kit.dir.join("sessions")) });
	await resumed.session.prompt("harvest after resume");
	expect(wire(f)).toContain("harvest after resume");
	expect(wire(f)).toContain(mark.identity);
	expect(wire(f)).not.toContain(mark.excerpt);
	expect(wire(f)).not.toContain(mark.tail);
	expect(rows(resumed.manager, id.match)).toEqual([]);
	expect(change(resumed.manager, id.match, "open", "user").ok).toBe(true);
	await resumed.session.prompt("harvest reopened");
	expect(wire(f)).toContain(mark.excerpt);
	expect(wire(f)).toContain(mark.summary);
	expect(rows(resumed.manager, id.match)).toMatchObject([{ group: "Automatic", form: "excerpt" }]);
}, 30_000);
