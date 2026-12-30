/**
 * End-to-end check of Essence learning on a very long synthetic session, with the real companion and a real model.
 * The learnable tail holds a "remember this", a clear preference, a correction, an ambiguous statement and an
 * agent reply that repeats attached memory (a sketchbook note); --mb 0 skips the long history. It passes when a
 * landscape learned something and the portrait stayed as it was.
 * Writes only under a fresh temporary directory: a synthetic session journal, a throwaway profile and store.
 *
 *   bun scripts/essence-learning-e2e.ts --companion <essence-protocol.py> --base-url http://host:11434/v1 \
 *     --model gpt-oss:20b [--context 32768] [--mb 210] [--no-reasoning]
 *   bun scripts/essence-learning-e2e.ts --companion <essence-protocol.py> --provider anthropic --model claude-opus-5-5
 * With --provider, the model and its login come from Trailcam's own configuration.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { buildModel } from "@thesiclab/trailcam-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import { discoverSessionAuthStorage } from "../src/session/auth-broker-config";
import type { ExtensionContext } from "../src/extensibility/extensions/types";
import type { SessionEntry, SessionHeader } from "../src/session/session-entries";
import { EssenceClient } from "../src/trailcam/essence/client";
import { type Consent, EssenceProfile } from "../src/trailcam/essence/consent";
import { LearningRuntime } from "../src/trailcam/essence/learning";
import { readLearningRange } from "../src/trailcam/essence/learning-journal";
import { LearningOwners } from "../src/trailcam/essence/learning-owners";
import { runSynthesis } from "../src/trailcam/essence/learning-provider";
import { LearningQueue } from "../src/trailcam/essence/learning-queue";

const { values: opt } = parseArgs({
	options: {
		companion: { type: "string" },
		"base-url": { type: "string" },
		model: { type: "string", default: "gpt-oss:20b" },
		context: { type: "string", default: "32768" },
		mb: { type: "string", default: "210" },
		"no-reasoning": { type: "boolean", default: false },
		provider: { type: "string" },
	},
});
if (!opt.companion || !(opt["base-url"] || opt.provider))
	throw new Error("--companion and --base-url or --provider are required");
if (opt.provider === "openai-codex")
	throw new Error("ChatGPT learning needs explicit consent in /essence; use the offline provider fixtures here.");
const companion = opt.companion;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "essence-e2e-")));
fs.chmodSync(root, 0o700);
log("workspace", root);
const cwd = path.join(root, "workspace");
fs.mkdirSync(cwd);
const profile = new EssenceProfile(root, "e2e", cwd);
const timestamp = new Date().toISOString();
const header: SessionHeader = { type: "session", version: 3, id: "e2e-session", cwd, timestamp };
const session = path.join(root, "session.jsonl");
const entries: SessionEntry[] = [];
const fd = fs.openSync(session, "w", 0o600);
fs.writeSync(fd, `${JSON.stringify(header)}\n`);
const add = (entry: Omit<SessionEntry, "id" | "parentId" | "timestamp">) => {
	const full = { ...entry, id: `e${entries.length}`, parentId: entries.at(-1)?.id ?? null, timestamp } as SessionEntry;
	entries.push(full);
	fs.writeSync(fd, `${JSON.stringify(full)}\n`);
};
const user = (content: string) =>
	add({ type: "message", message: { role: "user", attribution: "user", timestamp: 0, content } } as never);
const assistant = (text: string, tool?: string) =>
	add({
		type: "message",
		message: {
			role: "assistant",
			timestamp: 0,
			stopReason: tool ? "toolUse" : "stop",
			content: tool
				? [{ type: "toolCall", id: `c${entries.length}`, name: "bash", arguments: { command: tool } }]
				: [{ type: "text", text }],
		},
	} as never);
const result = (text: string) =>
	add({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: `c${entries.length - 1}`,
			toolName: "bash",
			isError: false,
			timestamp: 0,
			content: [{ type: "text", text }],
		},
	} as never);

// Everything before the floor is history from before consent; the slice after it is what learning may send.
const output = "build step ok: compiled 412 modules, 0 warnings\n".repeat(30_000); // about 1.4 MB per tool result
const target = Number(opt.mb) * 1024 * 1024;
let turn = 0;
while (fs.fstatSync(fd).size < target - 3 * output.length) {
	user(`Run the build again (${turn++}).`);
	assistant("", "bun run build");
	result(output);
	assistant("The build passed.");
}
const floorAt = entries.length;
// The memory attached to the turn: a sketchbook note the agent repeats below. It must not be learned again.
const attached = "The staging database is rebuilt every Sunday night from the Friday backup.";
user("Remember this: the release key for the orchard app lives in the vault named Orchard Keys.");
assistant("Saved: the release key lives in the vault named Orchard Keys.");
user("From now on, keep every reply to three lines or fewer and end with a numbered list of what you need from me.");
assistant("Understood: three lines at most, then a numbered list of what I need from you.");
user("Correction: our production region is eu-west-1, not us-east-1 as I told you before.");
assistant("Got it, eu-west-1.");
user("I might move the team standup to the afternoon, or maybe not.");
assistant("Okay, tell me when you decide.");
user("What happens to staging this week?");
assistant("", "gh pr checks 41");
result(output);
assistant(`From your notes: ${attached} CI is red on #41, so I will not merge it.`);
fs.closeSync(fd);
log(
	`session ${(fs.statSync(session).size / 1024 / 1024).toFixed(1)} MiB, ${entries.length} entries, learnable from ${floorAt}`,
);

const client = new EssenceClient(async request => {
	const child = Bun.spawn(["/usr/bin/python3", "-I", "-S", "-B", companion], {
		cwd: root,
		env: { LC_ALL: "C" },
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
		stderr: "ignore",
	});
	const reply = await new Response(child.stdout).json();
	await child.exited;
	return reply;
});
const store = path.join(root, "store");
await client.create(store, "personal");
await client.request("sketch.append", { path: store, text: attached });
const landscapes = path.join(store, "landscapes");
fs.mkdirSync(landscapes, { recursive: true, mode: 0o700 });
fs.writeFileSync(
	path.join(landscapes, "orchard-app.md"),
	`# The orchard app\n\nLast updated: ${timestamp.slice(0, 10)}\nTriggers: orchard, production region\n\n## Now\n\n- The app is live.\n`,
	{ mode: 0o600 },
);
const pages = () =>
	new Map(fs.readdirSync(landscapes).map(name => [name, fs.readFileSync(path.join(landscapes, name), "utf8")]));
const readPortrait = () => fs.readFileSync(path.join(store, "portrait.md"), "utf8");
const portrait = readPortrait();
const before = pages();
const registry = opt.provider ? new ModelRegistry(await discoverSessionAuthStorage()) : undefined;
const model = registry
	? registry.find(opt.provider!, opt.model!)
	: buildModel({
			api: "openai-completions",
			provider: "ollama",
			id: opt.model,
			name: opt.model,
			baseUrl: opt["base-url"]!,
			input: ["text"],
			reasoning: !opt["no-reasoning"],
			contextWindow: Number(opt.context),
			maxTokens: 16_384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
if (!model) throw new Error(`no model ${opt.provider}/${opt.model}`);
const key = registry ? await registry.peekApiKeyWithBinding(model) : { apiKey: "N/A" };
if (!key) throw new Error(`no login for ${model.provider}`);
const probe = await runSynthesis(model, key, {
	provider: model.provider,
	model: model.id,
	origin: new URL(model.baseUrl).origin,
	system: "",
	prompt: JSON.stringify({ requestHash: "0".repeat(32) }),
	signal: AbortSignal.timeout(5000),
});
if (probe.kind !== "preview") throw new Error("expected a route preview");
const ino = fs.statSync(store, { bigint: true });
await profile.save(undefined, { mode: "fresh", learning: false, path: store, scope: "personal" });
const saved: Consent = {
	mode: "fresh",
	path: store,
	scope: "personal",
	learning: {
		revision: crypto.randomUUID(),
		provider: model.provider,
		id: model.id,
		origin: new URL(model.baseUrl).origin,
		baseUrl: model.baseUrl,
		route: probe.payload.route,
		scope: "personal",
		storeId: `${ino.dev}:${ino.ino}`,
		policy: "automatic",
		owners: {},
	},
};
await profile.save(profile.read(), saved);
const notices: string[] = [];
let visible = entries.slice(0, floorAt);
const ctx = {
	hasUI: true,
	mode: "tui",
	sessionManager: {
		getSessionFile: () => session,
		getSessionId: () => header.id,
		getHeader: () => header,
		getEntries: () => visible,
		getBranch: () => visible,
	},
	isIdle: () => true,
	hasPendingMessages: () => false,
	ui: {
		notify: (s: string) => (notices.push(s), log("notice:", s)),
		setCornerCards: (_key: string, cards?: { text: string }[]) => cards && log("card:", cards[0]!.text),
		onTerminalInput: () => () => {},
		select: async () => undefined,
		confirm: async () => false,
	},
	modelRegistry: {
		find: () => model,
		getAvailable: () => [model],
		peekApiKeyWithBinding: async () => key,
	},
} as unknown as ExtensionContext;
const engine = await client.describe();
log(`companion ${engine.packageVersion}, synthesis grammar ${engine.capabilities.synthesis}`);
const runtime = new LearningRuntime(profile, client, new LearningOwners(path.join(root, "hooks")));
await runtime.start(ctx, saved, engine);
visible = entries;
runtime.capture(ctx, "SessionEnd");
const queue = new LearningQueue(path.dirname(profile.file), profile.learningKey());
const [work] = queue.list(saved.learning ? saved.learning.revision : "");
if (!work) throw new Error("nothing was captured");
log(`captured range ${work.start}-${work.end}`);
for (const pass of ["first read (whole journal)", "second read (index reused)"]) {
	const t0 = performance.now();
	await readLearningRange(work, queue.key, new AbortController().signal);
	log(`${pass}: ${Math.round(performance.now() - t0)} ms`);
}
const t0 = performance.now();
await runtime.drainIdle();
log(`drain: ${Math.round((performance.now() - t0) / 1000)} s`);
const revision = saved.learning ? saved.learning.revision : "";
log("queue:", JSON.stringify(queue.counts(revision)));
const status = await client.request("proposal.status", {
	path: store,
	source: {
		profileId: profile.name,
		sessionId: header.id,
		branchId: "main",
		start: work.start,
		end: work.end,
		firstId: work.firstId,
		lastId: work.lastId,
	},
});
log("companion status:", JSON.stringify(status));
const after = pages();
const learned = [...after].filter(([name, text]) => before.get(name) !== text);
log(`landscapes changed: ${learned.length}`);
const list = await client.request("proposal.list", { path: store, profileId: profile.name, limit: 50 });
for (const item of (list as { items: Record<string, unknown>[] }).items) {
	const review = (await client.request("proposal.review", { path: store, proposalId: item.proposalId })) as {
		changes: { documentId: string; after: string }[];
	};
	log(
		`proposal ${item.status} ${JSON.stringify(item.labels ?? [])} ${JSON.stringify((item.source as { branchId: string }).branchId)}`,
	);
	for (const c of review.changes) log("   ", `${c.documentId}:`, c.after.slice(0, 160));
}
for (const [name, text] of after)
	log(`landscape ${name}${text.includes("Sunday night") ? " REPEATS ATTACHED MEMORY" : ""}`);
const kept = readPortrait() === portrait;
if (!kept) log("FAIL: the portrait changed");
runtime.stop();
const ok = learned.length > 0 && kept;
log(ok ? "PASS: learned end to end" : "FAIL: nothing was learned");
fs.rmSync(root, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
