import * as fs from "node:fs";
import { isIP } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, KeyId } from "@thesiclab/trailcam-coding-agent";
import type { Item17State } from "@thesiclab/trailcam-coding-agent/trailcam/item17-home";
import agentInstructions from "./agent-instructions.md" with { type: "text" };
import { type AccessMap, type AccessSite, accessMap, askRules } from "./access";
import { operatorApi } from "./api";
import { agentDoor, cancelRequests } from "./cancel";
import { runGuard } from "./guard";
import { hermesDispatch } from "./hermes";
import { approvalsText, monitor, type OperatorMonitor } from "./indicator";
import { DEFAULT_SAS_RENEW_SHORTCUT, parseSasLength, sampleSas, sasReading, type SasWatch, watchSas } from "./sas";
import {
	absolutePath,
	installedMatcher,
	installedReason,
	localToolReason,
	recommendsScheduler,
	scheduleNote,
	scheduleReason,
	schedulerTool,
	type TokenInspector,
	validInstalledPath,
} from "./schedule";
import { showTiers } from "./tiers";
import { tokenGuard, validGitHubToken } from "./token";

interface Site {
	windowShortcut?: KeyId;
	cancelShortcut?: KeyId;
	sasRenewShortcut?: KeyId;
	approvalAddress?: string;
	approvalOrigin: string;
	agentDoor?: string;
	signers?: string;
	sasStatus?: string;
	access?: AccessSite;
	hermesDispatcher?: string[];
	guard: string[];
	installed: (target: string) => boolean;
	inspectToken: TokenInspector;
}

const ACCESS_SOURCES = ["file", "tiers", "window", "lockup", "doors", "jobs", "keep", "keys", "doorTool"] as const;

const shortcutRe = /^(?:(?:alt|ctrl|shift)\+){1,3}[a-z0-9]$/;
const sasUsage = "Usage: /sas on [length] | /sas renew [length] | /sas off (e.g. 30m, 2h, or 90)";
const defaultSiteFile = path.join(import.meta.dir, "site.json");

function argv(value: unknown): value is string[] {
	return (
		Array.isArray(value) && absolutePath(value[0]) && value.every(v => typeof v === "string" && !v.includes("\0"))
	);
}

async function loadSite(siteFile: string, home: string, siteText?: string): Promise<Site | undefined> {
	try {
		const s = siteText === undefined ? await Bun.file(siteFile).json() : JSON.parse(siteText);
		const url = new URL(s.approvalOrigin);
		if (
			url.protocol !== "https:" ||
			url.origin !== s.approvalOrigin ||
			(s.approvalAddress !== undefined && (typeof s.approvalAddress !== "string" || !isIP(s.approvalAddress))) ||
			(s.windowShortcut !== undefined &&
				(typeof s.windowShortcut !== "string" || !shortcutRe.test(s.windowShortcut))) ||
			(s.cancelShortcut !== undefined &&
				(typeof s.cancelShortcut !== "string" || !shortcutRe.test(s.cancelShortcut))) ||
			(s.sasRenewShortcut !== undefined &&
				(typeof s.sasRenewShortcut !== "string" || !shortcutRe.test(s.sasRenewShortcut))) ||
			(s.agentDoor !== undefined && !absolutePath(s.agentDoor)) ||
			(s.signers !== undefined && !absolutePath(s.signers)) ||
			(s.sasStatus !== undefined && !absolutePath(s.sasStatus)) ||
			(s.installed !== undefined && (!Array.isArray(s.installed) || !s.installed.every(validInstalledPath))) ||
			(s.githubToken !== undefined && !validGitHubToken(s.githubToken)) ||
			(s.access !== undefined &&
				(!s.access ||
					typeof s.access !== "object" ||
					!absolutePath(s.access.file) ||
					!ACCESS_SOURCES.every(k => s.access[k] === undefined || absolutePath(s.access[k])))) ||
			(s.hermesDispatcher !== undefined && !argv(s.hermesDispatcher)) ||
			!argv(s.guard)
		)
			return;
		return {
			...s,
			installed: installedMatcher(s.installed ?? [], [siteFile, path.join(home, ".trailcam/agent/access.md")]),
			inspectToken: tokenGuard(s.githubToken, s.access?.doors),
		};
	} catch {
		return;
	}
}

const names = new Map(
	Object.entries({
		bash: "Bash",
		read: "Read",
		write: "Write",
		edit: "Edit",
		apply_patch: "Edit",
		grep: "Grep",
		glob: "Glob",
		task: "Task",
	}),
);
const badConfig = "Item 17: configure site.json in the trusted extension directory. Tool calls are blocked.";

// An MCP error is not an authenticated receipt. Never infer who owns a request or link to a ceremony from it.
const parkedRe =
	/(?:(?:[\w.-]+: (window|touch) (?:approval )?required; )|(?:Cloudflare approval required: ))(https:\/\/[^\s/]{1,240})\/r\/(q\d{14}-[0-9a-f]{8})(?=$|[ ;\n])/;
export function parkedNote(
	text: string,
	origin: string,
	waiting: readonly { id: string; tier: "window" | "touch" }[],
): string | undefined {
	const m = parkedRe.exec(text);
	if (!m || m[2] !== origin) return;
	const review = waiting.find(r => r.id === m[3]);
	if (!review || (m[1] && m[1] !== review.tier)) return;
	return `Item 17 lists a pending ${review.tier} request. The operator approves or refuses it in Trailcam. Do not retry this call by another route.`;
}

/**
 * The files the guard must see for one call. A Read list executes every member while its approval key names one, so
 * every member is checked; a URL-addressed write (conflict://, including the bulk form) can change files the guard
 * never sees, so it is refused. An agent:// write is a message to an agent, not a file, so it gets no file targets;
 * nor does an empty write to proc://<id>/kill, which cancels one of the session's own jobs, agents or services.
 */
export function guardTargets(
	name: string,
	input: Record<string, unknown>,
	approvalTargets: (() => readonly string[] | undefined) | undefined,
): { paths: string[] } | { block: string } {
	const write = name === "Edit" || name === "Write";
	if (!write && name !== "Read") return { paths: [] };
	const raw = typeof input.path === "string" ? input.path : undefined;
	if (name === "Write" && raw?.startsWith("agent://")) return { paths: [] };
	if (name === "Write" && input.content === "" && raw && /^proc:\/\/[^/?#\s]+\/kill$/.test(raw)) return { paths: [] };
	if (write && raw?.includes("://"))
		return {
			block: "Item 17 cannot check which files a URL-addressed write changes; write the file by path.",
		};
	const targets = approvalTargets?.() ?? [];
	if (write && !targets.length) return { block: "Item 17 could not identify the write targets." };
	const members =
		name === "Read" && raw?.includes(";")
			? raw
					.split(";")
					.map(m => m.trim())
					.filter(Boolean)
			: [];
	return { paths: [...new Set([...targets, ...members])] };
}

/**
 * The file that eval's own `write()` changes, when it is certainly an ordinary file in the system's temporary folder
 * or in `tmp` in the home folder. Eval gives the hooks no approval targets, so its other writes stay refused.
 */
function temporaryTarget(target: unknown, home: string): string[] | undefined {
	// A masked secret (`$$…$$`) in the path hides which file it is.
	if (!absolutePath(target) || path.resolve(target) !== target || target.includes("$$")) return;
	try {
		let existing = target;
		// lstat also finds a link to a file that does not exist yet; realpath then throws.
		while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
		const real = fs.realpathSync(existing);
		const stat = fs.statSync(real);
		// A second hard link can be a file in another place.
		if (existing === target ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory()) return;
		const file = path.join(real, path.relative(existing, target));
		const folders = [fs.realpathSync(os.tmpdir()), path.join(fs.realpathSync(home), "tmp")];
		return folders.some(folder => file.startsWith(folder + path.sep)) ? [file] : undefined;
	} catch {
		return;
	}
}

export default async function item17(
	pi: ExtensionAPI,
	{
		siteFile = defaultSiteFile,
		siteText,
		sample = sampleSas,
	}: { siteFile?: string; siteText?: string; sample?: typeof sampleSas } = {},
) {
	const home = os.homedir();
	const config = await loadSite(siteFile, home, siteText);
	const shortcut = config?.windowShortcut ?? "ctrl+alt+w";
	const cancelShortcut = config?.cancelShortcut ?? "ctrl+alt+x";
	const renewShortcut = config?.sasRenewShortcut ?? DEFAULT_SAS_RENEW_SHORTCUT;
	// Earlier bindings win when two site settings name the same chord, regardless of modifier order.
	const chord = (key: KeyId) => key.split("+").sort().join("+");
	const cancelClash = chord(shortcut) === chord(cancelShortcut);
	const renewClash = chord(renewShortcut) === chord(shortcut) || chord(renewShortcut) === chord(cancelShortcut);
	let operator: OperatorMonitor | undefined;
	let hermesLifetime: AbortController | undefined;
	function stopHermes() {
		hermesLifetime?.abort();
		hermesLifetime = undefined;
	}
	let tierDialog: AbortController | undefined;
	let cancelDialog: AbortController | undefined;
	let operatorUi: ExtensionContext["ui"] | undefined;
	// Operator-only, process-local history survives a switch and the transcript rebuild that follows it.
	const tierHistory: { last?: string } = {};
	const isOperator = (ctx: ExtensionContext) => ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI;
	let sasWatch: SasWatch | undefined;
	let sasDialog: AbortController | undefined;
	let access: AccessMap | undefined;
	let stopAnswering: (() => void) | undefined;
	/** Send the `/item17` page what the monitors above last read; this reads nothing itself. */
	function publish() {
		const q = operator?.queue.current;
		const facts = access?.facts();
		const windowUntil = q?.window_until ? q.window_until * 1000 : null;
		const window = facts?.window;
		const state: Item17State = {
			approvals: q && {
				windowUntil,
				windowOpened: window?.open && window.until === windowUntil ? window.opened : undefined,
				waiting: q.reviews.map(({ who, operation, tier }) => ({ who, operation, tier })),
			},
			decided: operator && [...operator.queue.decided],
			sas: sasWatch?.current(),
			doors: facts?.doorList,
			jobs: facts?.jobList,
		};
		pi.events.emit("item17:state", state);
	}
	function stop() {
		stopHermes();
		if (stopAnswering) {
			stopAnswering();
			stopAnswering = undefined;
			pi.events.emit("item17:state", {});
		}
		tierDialog?.abort();
		cancelDialog?.abort();
		sasDialog?.abort();
		operatorUi = undefined;
		operator?.stop();
		operator = undefined;
		sasWatch?.stop();
		sasWatch = undefined;
		access?.stop();
		access = undefined;
	}
	/** One line in the main agent's conversation. Idle: append without starting a turn; mid-run: at the next step. */
	function tell(ctx: ExtensionContext, customType: string, line: string) {
		const message = { customType, content: line, display: true, attribution: "agent" as const };
		if (ctx.isIdle()) pi.sendMessage(message);
		else pi.sendMessage(message, { deliverAs: "aside" });
	}
	const socket = config?.sasStatus;
	const readSas = socket ? () => sample(socket) : undefined;
	function startState(ctx: ExtensionContext, renewKey: KeyId | null) {
		if (ctx.agent.kind !== "main") return;
		const watch = watchSas(line => tell(ctx, "item17-sas", line), readSas, {
			announceInitial: !config?.access,
			warning(line) {
				tell(ctx, "item17-sas", line);
				if (renewKey && isOperator(ctx)) ctx.ui.notify(`Renew Sas Mode with ${renewKey}.`, "warning");
			},
		});
		sasWatch = watch;
		if (!config?.access) return;
		const guard = config.guard;
		access = accessMap(
			config.access,
			() => askRules(guard),
			watch.status,
			line => tell(ctx, "item17-access", line),
			{ sasRenewShortcut: renewKey, announceSas: false },
		);
		void access.refresh();
	}

	async function sasPopup(ctx: ExtensionContext) {
		const current = operator;
		if (!current || !ctx.ui.selectLocal || sasDialog) return;
		const dialog = new AbortController();
		sasDialog = dialog;
		try {
			const choice = await ctx.ui.selectLocal("Sas Mode", ["Renew"], { signal: dialog.signal });
			if (choice === "Renew" && !dialog.signal.aborted) await current.sas("renew");
		} finally {
			if (sasDialog === dialog) sasDialog = undefined;
		}
	}

	/** The review pop-up's request (else a named or the oldest one), or every request shown; never blocks the turn. */
	async function cancel(ctx: ExtensionContext, pick: { id?: string; named?: boolean; all?: boolean }) {
		if (!isOperator(ctx) || cancelDialog) return;
		if (!config) return ctx.ui.notify(badConfig, "error");
		if (!operator || !ctx.ui.selectLocal)
			return ctx.ui.notify(
				"Item 17: cancel requires a local operator terminal with a matching Trailcam release.",
				"warning",
			);
		const door = config.agentDoor;
		const ui = ctx.ui; // a late receipt is shown only to the session that confirmed it
		const dialog = new AbortController();
		cancelDialog = dialog;
		try {
			await cancelRequests(
				ctx.ui.selectLocal,
				(...notice) => ui.notify(...notice),
				door ? (line, signal) => agentDoor(door, line, signal) : undefined,
				config.approvalOrigin,
				operator.queue.current,
				{ ...pick, id: pick.id ?? operator.queue.showing },
				dialog.signal,
			);
		} finally {
			if (cancelDialog === dialog) cancelDialog = undefined;
		}
	}
	function start(ctx: ExtensionContext) {
		stop();
		const operatorSession = isOperator(ctx);
		const renewConflict = operatorSession && !!pi.getShortcutConflict(renewShortcut);
		startState(ctx, renewClash || renewConflict ? null : renewShortcut);
		if (!operatorSession) return;
		operatorUi = ctx.ui;
		stopAnswering = pi.events.on("item17:ask", publish);
		if (!config) {
			ctx.ui.notify(badConfig, "error");
			return;
		}
		for (const [key, setting, command] of [
			[shortcut, "windowShortcut", "/approvals window"],
			[cancelShortcut, "cancelShortcut", "/approvals cancel"],
		] as const)
			if (pi.getShortcutConflict(key))
				ctx.ui.notify(
					`Item 17: ${key} conflicts with a Trailcam binding. Use ${command} or change ${setting} in site.json.`,
					"warning",
				);
		if (cancelClash)
			ctx.ui.notify(
				`Item 17: windowShortcut and cancelShortcut are both ${shortcut}; the cancel shortcut is off. Use /approvals cancel.`,
				"warning",
			);
		if (renewClash || renewConflict)
			ctx.ui.notify(
				`Item 17: ${renewShortcut} conflicts with another binding. Use /sas renew or change sasRenewShortcut in site.json.`,
				"warning",
			);
		operator = monitor(
			config.approvalOrigin,
			ctx.ui,
			(origin, operation, signal) => operatorApi(origin, operation, signal, config.approvalAddress),
			{
				signers: config.signers,
				status: readSas && (async () => sasReading(await readSas())),
				watch: sasWatch,
				updated: publish,
			},
		);
	}
	pi.registerShortcut(shortcut, {
		description: "Request an Item 17 approval window",
		handler: ctx => {
			if (isOperator(ctx)) return operator?.requestWindow();
		},
	});
	if (!cancelClash)
		pi.registerShortcut(cancelShortcut, {
			description: "Cancel a waiting Item 17 request",
			handler: ctx => {
				void cancel(ctx, {});
			},
		});
	if (!renewClash)
		pi.registerShortcut(renewShortcut, {
			description: "Renew Sas Mode with the desk YubiKey",
			handler: ctx => {
				if (isOperator(ctx)) return operator?.sas("renew");
			},
		});
	pi.registerCommand("window", {
		description: "Request an Item 17 approval window (same as /approvals window)",
		icon: "trailcam",
		handler: async (_args, ctx) => {
			if (isOperator(ctx)) return operator?.requestWindow();
		},
	});
	const dispatcher = config?.hermesDispatcher;
	if (dispatcher)
		pi.registerCommand("hermes", {
			localOperatorOnly: true,
			description: "Dispatch a prompt to an Item 17 Hermes specialist or recover its receipt",
			icon: "trailcam",
			handler: async (args, ctx) => {
				if (isOperator(ctx))
					await hermesDispatch(dispatcher, args, ctx, (hermesLifetime ??= new AbortController()).signal);
			},
		});
	pi.registerCommand("sas", {
		description: "Sas Mode: /sas on [length], /sas renew [length], or /sas off",
		icon: "trailcam",
		handler: async (args, ctx) => {
			if (!isOperator(ctx)) return;
			const [action, length, extra] = args.trim().split(/\s+/);
			if (!action) return sasPopup(ctx);
			if (action === "off" && length === undefined) return operator?.sas("off");
			if ((action !== "on" && action !== "renew") || extra !== undefined) return ctx.ui.notify(sasUsage, "info");
			const minutes = parseSasLength(length);
			if (minutes === null) return ctx.ui.notify(sasUsage, "info");
			return operator?.sas(action, minutes);
		},
	});
	pi.registerCommand("approvals", {
		description: "List Item 17 requests, cancel one, request a window, or browse tiers",
		icon: "trailcam",
		handler: async (args, ctx) => {
			const q = operator?.queue.current;
			const id = args.trim();
			if (id === "tiers") {
				if (!isOperator(ctx) || tierDialog) return;
				if (!config) return ctx.ui.notify(badConfig, "error");
				if (!operator || !ctx.ui.selectLocal)
					return ctx.ui.notify(
						"Item 17: tier settings require a local operator terminal with a matching Trailcam release.",
						"warning",
					);
				const dialog = new AbortController();
				tierDialog = dialog;
				try {
					await showTiers(
						ctx.ui.selectLocal,
						(...notice) => operatorUi?.notify(...notice),
						config.approvalOrigin,
						dialog.signal,
						tierHistory,
						config.approvalAddress,
					);
				} finally {
					if (tierDialog === dialog) tierDialog = undefined;
				}
				return;
			}
			if (id === "window" && isOperator(ctx)) return operator?.requestWindow();
			const cancelArg = /^cancel(?:\s+(all|q[0-9]{14}-[0-9a-f]{8}))?$/.exec(id);
			if (cancelArg) {
				const arg = cancelArg[1];
				void cancel(ctx, arg === "all" ? { all: true } : arg ? { id: arg, named: true } : {});
				return;
			}
			ctx.ui.notify(config ? approvalsText(q) : badConfig, q?.reviews.length ? "warning" : "info");
		},
	});
	pi.on("tool_result", async event => {
		if (!event.isError) return;
		const text = event.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		const notes: string[] = [];
		// Only a failed MCP call can be a gate refusal; command and file output never is.
		const queue = operator?.queue.current;
		if (event.toolName.startsWith("mcp__") && config && queue && Date.now() / 1000 - queue.at <= 60) {
			const note = parkedNote(text, config.approvalOrigin, queue.reviews);
			if (note) notes.push(note);
		}
		const pointer = access?.failed(event.toolName, event.input, text);
		if (pointer) notes.push(pointer);
		if (!notes.length) return;
		return { content: [...event.content, ...notes.map(note => ({ type: "text" as const, text: note }))] };
	});
	pi.on("session_start", (_event, ctx) => start(ctx));
	pi.on("session_switch", (_event, ctx) => start(ctx));
	pi.on("session_compact", () => void access?.refresh());
	pi.on("session_before_switch", () => {
		stopHermes();
		tierDialog?.abort();
		cancelDialog?.abort();
		sasDialog?.abort();
	});
	if (dispatcher) {
		pi.on("session_before_branch", stopHermes);
		pi.on("session_before_tree", stopHermes);
		pi.on("session_clear", stopHermes);
	}
	pi.on("session_shutdown", stop);
	if (config) {
		pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, agentInstructions.trimEnd()] }));
		const warned = new WeakSet<object>();
		pi.on("agent_end", (event, ctx) => {
			if (ctx.agent.kind !== "main" || event.willContinue) return;
			const reply = event.messages.findLast(message => message.role === "assistant" || message.role === "user");
			if (reply?.role !== "assistant" || reply.stopReason === "toolUse" || warned.has(reply)) return;
			const text = reply.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
			if (!recommendsScheduler(text)) return;
			warned.add(reply);
			pi.sendMessage({ customType: "item17-schedule", content: scheduleNote, display: true, attribution: "agent" });
		});
	}
	pi.on("tool_call", async (event, ctx) => {
		if (!config) return { block: true, reason: badConfig };
		let name = names.get(event.toolName) ?? event.toolName;
		if (name.startsWith("mcp__")) {
			const tool = pi.getAllTools().find(t => t.name === name);
			if (tool?.mcpServerName && tool.mcpToolName) name = `mcp__${tool.mcpServerName}__${tool.mcpToolName}`;
		}
		const block = (reason: string) => ({ block: true as const, reason });
		if (schedulerTool(event.toolName) || (name !== event.toolName && schedulerTool(name)))
			return block(scheduleReason);
		const input = event.input as Record<string, unknown>;
		let approvalTargets: readonly string[] | undefined;
		if (name === "Write" && !event.getApprovalTargets) approvalTargets = temporaryTarget(input.path, home);
		else if (name === "Write" || name === "Edit" || name === "Read") approvalTargets = event.getApprovalTargets?.();
		const reason = localToolReason({
			name,
			input,
			approvalTargets,
			cwd: ctx.cwd,
			home,
			installed: config.installed,
			inspectToken: config.inspectToken,
		});
		if (
			reason &&
			(reason !== installedReason || !config.sasStatus || !sasReading(await sample(config.sasStatus))?.on)
		)
			return block(reason);
		const plan = guardTargets(name, input, () => approvalTargets);
		if ("block" in plan) return { block: true, reason: plan.block };
		const paths = plan.paths;
		const deadline = AbortSignal.timeout(5000);
		try {
			for (const file of paths?.length ? paths : [undefined]) {
				const reason = await runGuard(
					config.guard,
					ctx.cwd,
					{
						cwd: ctx.cwd,
						session_id: ctx.sessionManager.getSessionId(),
						hook_event_name: "PreToolUse",
						tool_name: name,
						tool_input: file ? { ...event.input, file_path: file } : event.input,
						tool_use_id: event.toolCallId,
					},
					deadline,
				);
				if (reason) {
					const pointer = access?.pointer(reason);
					return { block: true, reason: pointer ? `${reason}\n${pointer}` : reason };
				}
			}
		} catch {
			return {
				block: true,
				reason: "Item 17 could not run the configured guard.",
			};
		}
	});
}
