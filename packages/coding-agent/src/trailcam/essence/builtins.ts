import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import type { Settings } from "../../config/settings";
import type { ExtensionAPI, ExtensionContext } from "../../extensibility/extensions/types";
import { notReread } from "../claude-import/memory";
import type { Consent, EssenceProfile } from "./consent";
import { learningSession } from "./learning-journal";
import notes from "./session-notes.md" with { type: "text" };
import {
	cfgEssenceNudgeAgainKb,
	cfgEssenceNudgeFirstKb,
	cfgEssenceReread,
	cfgEssenceTimeStamp,
	cfgEssenceTimeZone,
} from "./settings";

const portraitWarning =
	"Essence: the portrait does not match its recorded checksum. It may have been edited outside Essence. Check it before relying on it.";
const rereadLimit = 10_000;
const minute = 60_000;
const utc = new Intl.DateTimeFormat("en-GB", {
	timeZone: "UTC",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

function duration(ms: number) {
	const minutes = Math.floor(ms / minute);
	if (minutes < 1) return "under a minute";
	if (minutes < 60) return `${minutes} min`;
	if (ms <= 48 * 60 * minute) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
	return `${Math.floor(minutes / 1440)} days`;
}

function stamp(at: number, zone: string) {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: zone || undefined,
		weekday: "short",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "numeric",
		minute: "2-digit",
		hourCycle: "h12",
		timeZoneName: "short",
	}).formatToParts(at);
	const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value;
	return `${part("weekday")} ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${part("dayPeriod")} ${part("timeZoneName")} (${utc.format(at)} UTC)`;
}

async function portraitMismatch(store: string) {
	const portrait = path.join(store, "portrait.md");
	let sidecar: string;
	try {
		sidecar = await Bun.file(`${portrait}.sha256`).text();
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	const recorded = /^\s*([a-f\d]{64})(?=\s|$)/i.exec(sidecar)?.[1]?.toLowerCase();
	let actual: string | undefined;
	try {
		actual = new Bun.CryptoHasher("sha256").update(await Bun.file(portrait).bytes()).digest("hex");
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	if (actual && actual === recorded) return;
	return { recorded: recorded?.slice(0, 16) ?? "invalid", actual: actual?.slice(0, 16) ?? "missing" };
}

async function reread(file: string, label: string) {
	let preview = "";
	let total = 0;
	let terminated = false;
	let cut = false;
	try {
		if (!(await fs.stat(file)).isFile()) throw new Error("Not a regular file");
		const chunks = Bun.file(file).stream().pipeThrough(new TextDecoderStream());
		for await (const chunk of chunks) {
			if (!cut) {
				const remaining = rereadLimit + 1 - preview.length;
				preview += chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
				cut = preview.length > rereadLimit;
			}
			for (let i = chunk.indexOf("\n"); i !== -1; i = chunk.indexOf("\n", i + 1)) total++;
			terminated = chunk.endsWith("\n");
		}
	} catch {
		return prompt.render(notes, { reread: true, file: label, text: "The file is missing or unreadable." }).trimEnd();
	}
	if (!cut) return prompt.render(notes, { reread: true, file: label, text: preview }).trimEnd();
	if (!terminated) total++;
	const end = preview.lastIndexOf("\n");
	let shown = 0;
	for (let i = preview.indexOf("\n"); i !== -1; i = preview.indexOf("\n", i + 1)) shown++;
	return prompt
		.render(notes, {
			reread: true,
			file: label,
			text: end === -1 ? "" : preview.slice(0, end),
			cut: true,
			shown,
			total,
			nextLine: shown + 1,
		})
		.trimEnd();
}

export class EssenceBuiltins {
	#binding?: { profile: EssenceProfile; path: string; session: string; writable: boolean };
	#half = false;
	/** When the person last typed a message that has not started its turn yet. */
	#typed?: number;
	/** Session growth since the last compaction: bytes measured when the file was `size` long; growth at the last nudge. */
	#growth?: { session: string; file: string; before: number; size: number; nudged: number };

	constructor(
		readonly pi: ExtensionAPI,
		readonly settings: () => Settings,
		readonly home: string,
		readonly now: () => number,
	) {
		pi.on("input", (event, ctx) => {
			if (event.source === "interactive" && this.#eligible(ctx)) this.#typed = this.now();
		});
		pi.on("before_agent_start", (event, ctx) => {
			const at = this.#typed;
			if (event.reason !== "prompt" || at === undefined) return;
			this.#typed = undefined;
			if (!cfgEssenceTimeStamp.get(settings()) || !this.#active(ctx)) return;
			// The person's earlier messages in this session; the one being sent now is not counted.
			let first: number | undefined;
			let last: number | undefined;
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type !== "message") continue;
				const { message } = entry;
				if (message.role !== "user" || message.attribution !== "user" || message.synthetic || message.parentIrc)
					continue;
				if (message.timestamp >= at) continue;
				first ??= message.timestamp;
				last = message.timestamp;
			}
			const elapsed =
				first === undefined || last === undefined
					? "First message of this session."
					: `Since the last message: ${duration(at - last)}. Session so far: ${duration(at - first)}.`;
			return {
				message: {
					customType: "essence-time-stamp",
					content: prompt.render(notes, { stamp: stamp(at, cfgEssenceTimeZone.get(settings())), elapsed }).trim(),
					display: false,
					attribution: "agent",
				},
			};
		});
		pi.on("before_agent_start", async (event, ctx) => {
			if (event.reason !== "prompt") return;
			const grown = await this.#grown(ctx);
			if (grown === undefined) return;
			return {
				message: {
					customType: "essence-nudge",
					content: prompt.render(notes, { nudge: true, megabytes: (grown / 1e6).toFixed(1) }).trim(),
					display: false,
					attribution: "agent",
				},
			};
		});
		pi.on("session_compact", async (_event, ctx) => {
			this.#half = false;
			this.#growth = undefined;
			await this.#reread(ctx);
		});
		pi.on("turn_end", async (_event, ctx) => {
			if (this.#half || !this.#binding || !cfgEssenceReread.get(settings().grantAuthority()).length) return;
			if ((ctx.getContextUsage()?.percent ?? 0) < 50) return;
			if (!this.#active(ctx)) return;
			this.#half = true;
			await this.#reread(ctx);
		});
	}

	#eligible(ctx: ExtensionContext) {
		return (
			ctx.agent.kind === "main" &&
			ctx.hasUI &&
			ctx.mode === "tui" &&
			ctx.sessionManager.getSessionFile() &&
			learningSession(ctx.sessionManager.getHeader())
		);
	}

	#active(ctx: ExtensionContext) {
		const binding = this.#binding;
		if (!binding || !this.#eligible(ctx) || binding.session !== ctx.sessionManager.getSessionId()) return false;
		const saved = binding.profile.read();
		return saved && saved.mode !== "off" && saved.path === binding.path;
	}

	bind(ctx: ExtensionContext, profile: EssenceProfile, bound?: Consent) {
		this.#binding =
			bound && bound.mode !== "off" && this.#eligible(ctx)
				? {
						profile,
						path: bound.path,
						session: ctx.sessionManager.getSessionId(),
						writable: bound.mode === "fresh",
					}
				: undefined;
	}

	reset() {
		this.#binding = undefined;
		this.#half = false;
		this.#typed = undefined;
		this.#growth = undefined;
	}

	/**
	 * Bytes the session grew since its last compaction (or start), when a nudge is due. The entries after the last
	 * compaction are measured once per session; later growth is read from the session file's size.
	 */
	async #grown(ctx: ExtensionContext) {
		const first = cfgEssenceNudgeFirstKb.get(this.settings()) * 1000;
		if (!first || !this.#binding?.writable || !this.#active(ctx)) return;
		const file = ctx.sessionManager.getSessionFile()!;
		const session = ctx.sessionManager.getSessionId();
		let size: number;
		try {
			size = (await fs.stat(file)).size;
		} catch {
			return;
		}
		let growth = this.#growth;
		if (!growth || growth.session !== session || growth.file !== file || size < growth.size) {
			let before = 0;
			for (const entry of ctx.sessionManager.getBranch())
				before = entry.type === "compaction" ? 0 : before + Buffer.byteLength(JSON.stringify(entry)) + 1;
			growth = this.#growth = { session, file, before, size, nudged: 0 };
		}
		const grown = growth.before + size - growth.size;
		const again = cfgEssenceNudgeAgainKb.get(this.settings()) * 1000;
		if (grown < first || (growth.nudged && (!again || grown - growth.nudged < again))) return;
		growth.nudged = grown;
		return grown;
	}

	async start(ctx: ExtensionContext, profile: EssenceProfile, bound?: Consent) {
		this.bind(ctx, profile, bound);
		const binding = this.#binding;
		if (!binding) return;
		const mismatch = await portraitMismatch(binding.path);
		if (binding !== this.#binding || !this.#active(ctx)) return;
		if (mismatch) {
			ctx.ui.notify(portraitWarning, "warning");
			this.#send("essence-portrait-integrity", prompt.render(notes, { integrity: true, ...mismatch }).trim());
		}
		await this.#reread(ctx);
	}

	async #reread(ctx: ExtensionContext) {
		if (!this.#binding) return;
		const files = cfgEssenceReread.get(this.settings().grantAuthority());
		if (!files.length || !this.#active(ctx)) return;
		const binding = this.#binding;
		const skip = await notReread(this.settings().getAgentDir(), ctx.cwd, this.home).catch(() => new Set<string>());
		for (const file of files) {
			const at = path.resolve(ctx.cwd, expandTilde(file, this.home));
			if (skip.has(at)) continue;
			const content = await reread(at, file);
			if (binding !== this.#binding || !this.#active(ctx)) return;
			this.#send("essence-reread", content);
		}
	}

	#send(customType: string, content: string) {
		this.pi.sendMessage({ customType, content, display: false }, { deliverAs: "nextTurn" });
	}
}
