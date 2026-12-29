import { afterEach, expect, it, spyOn } from "bun:test";
import { cfgDisplaySplitToolDetails } from "../../../src/modes/settings";
import { createModeHarness } from "../../helpers/tcodingagen19";
import { LiveWorkspace, type ChatSummary, type WorkspaceDraft } from "../../../src/modes/interactive/live-workspace";

const draft: WorkspaceDraft = { rich: ["new job"], images: [], links: [], audios: [], audioLinks: [] };
const chat: ChatSummary = { id: "child", name: "Child", cwd: process.cwd(), state: "resting", said: "Idle" };
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

it.each([true, false])(
	"the receiving composer keeps its typeahead and cursor when dispatch accepts=%s",
	async accepts => {
		const h = await createModeHarness({ startTerminal: true });
		const priorChild = process.env.TRAILCAM_WORKSPACE_CHILD;
		const priorSend = Object.getOwnPropertyDescriptor(process, "send");
		const reply = Promise.withResolvers<string>();
		try {
			process.env.TRAILCAM_WORKSPACE_CHILD = "1";
			Object.defineProperty(process, "send", {
				configurable: true,
				value: (msg: { kind: string }) => {
					if (msg.kind.startsWith("draft-")) reply.resolve(msg.kind);
				},
			});
			cfgDisplaySplitToolDetails.set(h.mode.settings, true);
			const composer = h.mode.composer;
			await composer.releaseStartupSubmissions(async () => true);
			const submitted: string[] = [];
			composer.onSubmit = text => {
				submitted.push(text);
			};
			h.mode.shell.focus(composer.field);
			expect(h.mode.enableLiveWorkspace([])).toBe(true);
			if (!accepts) composer.setSubmitTransform(() => undefined);
			composer.setText("typeahead");
			composer.setCursor(3);
			process.emit("message", { kind: "focus", draft }, undefined);
			const receipt = await reply.promise;
			if (receipt === "draft-declined") process.emit("message", { kind: "focus" }, undefined);
			expect(receipt).toBe(accepts ? "draft-accepted" : "draft-declined");
			expect(submitted).toEqual(accepts ? ["new job"] : []);
			expect(composer.text()).toBe("typeahead");
			expect(composer.cursor()).toBe(3);
		} finally {
			await h.dispose();
			if (priorChild === undefined) delete process.env.TRAILCAM_WORKSPACE_CHILD;
			else process.env.TRAILCAM_WORKSPACE_CHILD = priorChild;
			if (priorSend) Object.defineProperty(process, "send", priorSend);
			else Reflect.deleteProperty(process, "send");
		}
	},
);

/** An owned child with controllable IPC delivery and exit, independent of rendering and startup speed. */
function start() {
	const pending = Promise.withResolvers<number>();
	const wakes = Promise.withResolvers<void>();
	let page = "home";
	const restores: WorkspaceDraft[] = [];
	const sends: { kind: string; draft?: WorkspaceDraft }[] = [];
	const stdin = process.stdin;
	const raw = Object.getOwnPropertyDescriptor(stdin, "setRawMode");
	Object.defineProperty(stdin, "setRawMode", { configurable: true, value: () => stdin });
	const resume = spyOn(stdin, "resume").mockReturnValue(stdin);
	const pause = spyOn(stdin, "pause").mockReturnValue(stdin);
	const spawn = spyOn(Bun, "spawn").mockReturnValue({
		exitCode: null,
		exited: pending.promise,
		send(msg: (typeof sends)[number]) {
			sends.push(msg);
		},
		kill() {},
	} as never);
	cleanups.push(() => {
		spawn.mockRestore();
		resume.mockRestore();
		pause.mockRestore();
		if (raw) Object.defineProperty(stdin, "setRawMode", raw);
		else Reflect.deleteProperty(stdin, "setRawMode");
	});
	const live = new LiveWorkspace(
		{
			async suspend(run) {
				await run();
				wakes.resolve();
			},
			showChat() {
				page = "chat";
			},
			showHome() {
				page = "home";
			},
			draft(d, send) {
				if (send) throw new Error("wrong target");
				restores.push(d);
			},
			error() {},
		},
		[],
	);
	cleanups.push(() => {
		live.dispose();
		pending.resolve(0);
	});
	live.go({ id: chat.id, open: { cwd: chat.cwd, draft } });
	const options = spawn.mock.calls[0]?.[1] as { ipc: (msg: unknown) => void } | undefined;
	if (!options?.ipc) throw new Error("child did not start");
	return { live, page: () => page, ipc: options.ipc, sends, restores, exit: pending.resolve, woke: wakes.promise };
}

it.skipIf(process.platform === "win32")(
	"restores the original Home draft when the child exits after focus but before accepting",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "state", chat: { ...chat, said: "Ready" } });
		expect(h.sends.filter(msg => msg.draft)).toHaveLength(1);
		h.exit(1);
		await h.woke;
		expect(h.restores).toEqual([draft]);
		expect(h.page()).toBe("home");
	},
);

it.skipIf(process.platform === "win32")(
	"does not restore a second copy of an accepted request when its owner closes",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "draft-accepted" });
		h.exit(0);
		await h.woke;
		expect(h.restores).toEqual([]);
	},
);

it.skipIf(process.platform === "win32")(
	"a rejecting child stays open with its own editor; the source gets the request back on Home",
	async () => {
		const h = start();
		h.ipc({ kind: "state", chat });
		h.ipc({ kind: "draft-declined" });
		await h.woke;
		expect(h.live.otherCount).toBe(1);
		expect(h.page()).toBe("home");
		expect(h.restores).toEqual([draft]);
	},
);
