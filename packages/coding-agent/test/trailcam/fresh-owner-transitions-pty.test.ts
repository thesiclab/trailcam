import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { TempDir } from "@thesiclab/trailcam-utils";
import { initGitWithCommit, runGit } from "../helpers/Ucodingagen29";
import { waitFor } from "../helpers/t-coding-agen-34";
import { inWorkspace } from "./fixtures/live-workspace-pty";

type Screen = Parameters<Parameters<typeof inWorkspace>[3]>[0];
const launcher = resolve(import.meta.dir, "../../../../trailcam");
async function extension(tmp: TempDir, code: string) {
	const hook = tmp.join("scenario.ts");
	await Bun.write(hook, code);
	const trust = Bun.spawn([launcher, "trust", hook], {
		cwd: tmp.path(),
		env: { HOME: tmp.path(), PATH: process.env.PATH, TRAILCAM_NO_ESSENCE: "1" },
		stdin: new Blob(["y\n"]),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (await trust.exited) throw new Error(await new Response(trust.stderr).text());
	return ["--trusted-extension", hook];
}
async function openCedar({ key, see }: Screen) {
	await see(s => s.includes("Open Chats"), "Home");
	key("\r/rename Cedar\r");
	await see(s => s.includes("Cedar") && !s.includes("/rename Cedar"), "original named chat");
}
async function replace({ key, see }: Screen, name: string) {
	key("/fresh\r");
	await see(s => s.includes(`Replace ${name}`) && s.includes("Keep its history"), "replacement confirmation");
	key("\x1b[A\r");
	await see(s => s.includes("switch chats") && !s.includes(name), "replacement owner");
}
/** A provider reached only over loopback. Answer each new user input and retain the actual messages for assertions. */
function provider(received: string[], answer: (text: string) => string, gate?: () => Promise<Response>) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 45,
		async fetch(request) {
			if (new URL(request.url).pathname === "/gate" && gate) return gate();
			if (request.method === "GET") return Response.json({ object: "list", data: [{ id: "forest" }] });
			const { model, messages } = (await request.json()) as {
				model: string;
				messages: { role: string; content: unknown }[];
			};
			received.push(JSON.stringify(messages));
			const user = JSON.stringify(messages.filter(m => m.role === "user"));
			const chunk = {
				id: "sample",
				object: "chat.completion.chunk",
				model,
				choices: [{ index: 0, delta: { content: answer(user) }, finish_reason: "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
}

test.skipIf(process.platform === "win32")(
	"declining /fresh preserves input held specifically for compaction",
	async () => {
		using tmp = TempDir.createSync("fresh-held-input-");
		const received: string[] = [];
		const release = Promise.withResolvers<void>();
		let compacting = false;
		using server = provider(
			received,
			text =>
				text.includes("queue-marker-794")
					? "Held input answered."
					: text.includes("second seed")
						? "Second seed saved."
						: "First seed saved.",
			async () => {
				compacting = true;
				await release.promise;
				return new Response("ok");
			},
		);
		const args = await extension(
			tmp,
			`export default pi => pi.on('session_before_compact',async ({preparation,signal})=>{
		await fetch(${JSON.stringify(`${server.url.origin}/gate`)},{signal});
		return {compaction:{summary:'Synthetic compaction.',firstKeptEntryId:preparation.firstKeptEntryId,tokensBefore:preparation.tokensBefore}};
	});`,
		);
		const config = tmp.join("compact.yml");
		await Bun.write(config, JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
		try {
			await inWorkspace(tmp.path(), `${server.url.origin}/v1`, [...args, "--config", config], async screen => {
				await openCedar(screen);
				const { key, see } = screen;
				key("first seed\r");
				await see(s => s.includes("First seed saved."), "first turn");
				key("second seed\r");
				await see(s => s.includes("Second seed saved."), "second turn");
				key("/compact\r");
				await waitFor(() => compacting);
				key("queue-marker-794\x1b[13;5u");
				await see(
					s => /queued|follow.up/i.test(s) && s.includes("queue-marker-794"),
					"message in the compaction queue",
				);
				key("/fresh\r");
				await see(
					s => s.includes("Replace Cedar") && s.includes("Queued messages will not be sent"),
					"warning about held input",
				);
				expect(received.some(body => body.includes("queue-marker-794"))).toBe(false);
				key("\r"); // No is selected by default.
				await see(
					s => !s.includes("Replace Cedar") && s.includes("queue-marker-794"),
					"cancel keeps the held message",
				);
				release.resolve();
				await see(s => s.includes("Held input answered."), "queued input delivered after compaction");
				expect(received.filter(body => body.includes("queue-marker-794"))).toHaveLength(1);
			});
		} finally {
			release.resolve();
		}
	},
	55_000,
);

test.skipIf(process.platform === "win32")(
	"/fresh keeps the checkout and transfers its clean-worktree exit policy",
	async () => {
		using tmp = TempDir.createSync("fresh-owned-wt-");
		const project = tmp.join("project");
		mkdirSync(project);
		await initGitWithCommit(project);
		const config = tmp.join("exit.yml");
		await Bun.write(config, JSON.stringify({ worktree: { onExit: "remove" } }));
		await inWorkspace(
			tmp.path(),
			"http://127.0.0.1:9/v1",
			["--config", config],
			async screen => {
				await openCedar(screen);
				const { key, see } = screen;
				key("/wt sample-wt\r");
				await see(s => s.includes("session-move") && s.includes("sample-wt"), "owned temporary checkout");
				const listing = await runGit(project, "worktree", "list", "--porcelain");
				const path = listing
					.split("\n\n")
					.find(entry => entry.includes("branch refs/heads/sample-wt"))
					?.split("\n")[0]
					?.slice("worktree ".length);
				if (!path || path === project) throw new Error(`No separate checkout in ${listing}`);
				await replace(screen, "Cedar");
				key("/fresh\r");
				await see(
					s => s.includes("Start empty in") && s.includes(path.split("/").at(-1)!),
					"replacement runs in the same checkout",
				);
				key("\r"); // Decline the second replacement.
				await see(s => !s.includes("Start empty in") && s.includes("switch chats"), "replacement ready to quit");
				expect(await Bun.file(join(path, "a.txt")).text()).toBe("one\n");
				key("/quit\r");
				await waitFor(() => !existsSync(path));
				expect(await runGit(project, "worktree", "list", "--porcelain")).not.toContain("sample-wt");
				expect(await Bun.file(join(project, "a.txt")).text()).toBe("one\n");
			},
			project,
		);
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"a replacement quitting under force keeps the transferred worktree being used by a parked sibling",
	async () => {
		using tmp = TempDir.createSync("fresh-shared-wt-");
		const project = tmp.join("project");
		mkdirSync(project);
		await initGitWithCommit(project);
		const config = tmp.join("exit.yml");
		await Bun.write(config, JSON.stringify({ worktree: { onExit: "force" } }));
		const args = await extension(
			tmp,
			`export default pi => pi.registerCommand('sample-checkout', {
			description: 'Read the synthetic sample from this chat’s working directory',
			handler: async (_, ctx) => ctx.ui.notify('Sample is ' + (await Bun.file(ctx.cwd + '/sample.txt').text()).trim(), 'info'),
		});`,
		);
		await inWorkspace(
			tmp.path(),
			"http://127.0.0.1:9/v1",
			[...args, "--config", config],
			async screen => {
				await openCedar(screen);
				const { key, see } = screen;
				key("/wt shared-wt\r");
				await see(s => s.includes("session-move") && s.includes("shared-wt"), "owner moved to the worktree");
				const entry = (await runGit(project, "worktree", "list", "--porcelain"))
					.split("\n\n")
					.find(e => e.includes("branch refs/heads/shared-wt"));
				const path = entry?.split("\n")[0]?.slice("worktree ".length);
				if (!path || path === project) throw new Error("Missing disposable shared worktree");
				await Bun.write(join(path, "sample.txt"), "before-423");
				key("\x1b[15;2~");
				await see(s => s.includes("switch chats") && !s.includes("session-move"), "additional chat");
				key("/rename Birch\r");
				await see(s => s.includes("Birch") && !s.includes("/rename Birch"), "named sibling");
				key("/sample-checkout\r");
				await see(s => s.includes("Sample is before-423"), "sibling reads the worktree-only file");
				key("\x1b[18;2~");
				await see(
					s => s.includes("session-move") && !s.includes("Sample is before-423"),
					"owner with sibling parked",
				);
				await replace(screen, "Cedar");
				key("/rename Spruce\r");
				await see(s => s.includes("Spruce") && !s.includes("/rename Spruce"), "replacement ready to quit");
				await Bun.write(join(path, "sample.txt"), "after-836");
				key("/quit\r");
				await see(
					s => s.includes("Sample is before-423") && !s.includes("Spruce"),
					"quit returned to the parked sibling",
				);
				key("/sample-checkout\r");
				await see(s => s.includes("Sample is after-836"), "sibling can still read from the same checkout");
				expect(await runGit(project, "worktree", "list", "--porcelain")).toContain("branch refs/heads/shared-wt");
				expect(await Bun.file(join(path, "sample.txt")).text()).toBe("after-836");
			},
			project,
		);
	},
	50_000,
);

test.skipIf(process.platform === "win32")(
	"the replacement of the original owns /restart; decline preserves the sibling and accept restores the replacement",
	async () => {
		using tmp = TempDir.createSync("fresh-restart-owner-");
		const journal = tmp.join("starts.jsonl");
		const args = await extension(
			tmp,
			`import {appendFileSync} from 'node:fs';
		export default pi=>pi.on('session_start',(_,ctx)=>appendFileSync(${JSON.stringify(journal)},JSON.stringify(ctx.sessionManager.getSessionId())+'\\n'));`,
		);
		const starts = async () =>
			(await Bun.file(journal).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as string);
		const received: string[] = [];
		using server = provider(received, text =>
			text.includes("root-after-restart")
				? "Restored replacement answered."
				: text.includes("replacement-seed")
					? "Replacement seed saved."
					: "Original seed saved.",
		);
		await inWorkspace(tmp.path(), `${server.url.origin}/v1`, args, async screen => {
			const { key, see, text } = screen;
			await openCedar(screen);
			key("original-seed\r");
			await see(s => s.includes("Original seed saved."), "root history");
			key("\x1b[15;2~");
			await see(s => s.includes("switch chats") && !s.includes("Original seed saved."), "sibling chat");
			key("/rename Birch\r");
			await see(s => s.includes("Birch") && !s.includes("/rename Birch"), "named sibling");
			key("sibling-unsent-493");
			await see(s => s.includes("sibling-unsent-493"), "sibling draft");
			key("\x1b[18;2~");
			await see(s => s.includes("Original seed saved.") && !s.includes("sibling-unsent-493"), "back to original");
			await replace(screen, "Cedar");
			key("replacement-seed\r");
			await see(s => s.includes("Replacement seed saved."), "replacement's own history");
			const before = await starts();
			expect(new Set(before).size).toBe(3);
			key("/restart\r");
			await see(
				s => s.includes("Close the workspace?") && s.includes("other open chat"),
				"restart consults workspace owner",
			);
			key("\x1b");
			await see(
				s => !s.includes("Close the workspace?") && s.includes("Replacement seed saved."),
				"restart declined",
			);
			key("\x1b[19;2~");
			await see(s => s.includes("sibling-unsent-493"), "declining leaves sibling draft intact");
			expect(await starts()).toEqual(before);
			key("\x1b[18;2~");
			await see(
				s => s.includes("Replacement seed saved.") && !s.includes("sibling-unsent-493"),
				"return to replacement slot",
			);
			key("/restart\r");
			await see(s => s.includes("Close the workspace?"), "confirm restart");
			key("\x1b[A\r");
			await waitFor(async () => (await starts()).length > before.length);
			expect((await starts()).slice(before.length)).toEqual([before.at(-1)!]);
			await see(s => s.includes("Open Chats") || s.includes("Replacement seed saved."), "replacement resumed");
			if (text().includes("Open Chats")) key("\r");
			key("root-after-restart\r");
			await see(s => s.includes("Restored replacement answered."), "usable resumed session");
			expect(received.at(-1)).toContain("replacement-seed");
			for (const marker of ["original-seed", "sibling-unsent-493"]) expect(received.at(-1)).not.toContain(marker);
		});
	},
	65_000,
);
