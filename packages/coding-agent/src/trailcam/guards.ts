import * as path from "node:path";
import { AstMatchStrictness, astMatch } from "@oh-my-pi/pi-natives";
import type { ModelRegistry } from "../config/model-registry";
import { resolveModelOverride } from "../config/model-resolver";
import { type Settings, findScopedSettings } from "../config/settings";
import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "../extensibility/extensions/types";
import { parseInternalUrl } from "../internal-urls/parse";
import type { StructuredSubagentRequest } from "../task/structured-subagent";
import { resolveTaskEffortLevel, TASK_EFFORTS, type TaskEffort } from "../thinking/levels";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { isShellEnvironmentAssignment, lexShellCommand, readShellWord } from "../tools/shell-tokenize";
import { cfgSubagentsModel } from "./guard-settings";
import { shippedHookOn } from "./hooks/shipped";
import { recordFired } from "./hooks/state";

const privateKey = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const github = /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{36,})(?![\w-])/;
const anthropic = /(?<![\w-])sk-ant-[A-Za-z0-9_-]{20,}(?![\w-])/;
const openai = /(?<![\w-])sk-(?!ant-)(?:(?:proj|svcacct)-)?[A-Za-z0-9_-]{20,}(?![\w-])/;
const slack = /(?<![\w-])xox[bpaors]-[A-Za-z0-9]+-[A-Za-z0-9-]{8,}(?![\w-])/;
const aws = /\bAKIA[A-Z0-9]{16}\b/;
const plaid = /\b(?:access|public)-(?:production|development|sandbox)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/;
const telegram = /(?<![\w-])\d{8,12}:[A-Za-z0-9_-]{35}(?![\w-])/;
const jwt = /(?<![\w-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![\w-])/;

const inputCredential = new RegExp(
	[privateKey, github, anthropic, openai, slack, aws, plaid, telegram, jwt].map(pattern => pattern.source).join("|"),
);

const outputCredentials = (
	[
		["private-key", /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END \1PRIVATE KEY-----/],
		["bearer", /(?<=\bauthorization:[ \t]+bearer[ \t]+)[A-Za-z0-9._~+/-]+=*/i],
		["anthropic", anthropic],
		["slack", slack],
		["slack-app", /(?<![\w-])xapp-\d+-[A-Za-z0-9]+-[A-Za-z0-9]+-[A-Za-z0-9]{16,}(?![\w-])/],
		["github", github],
		["linear", /\blin_api_[A-Za-z0-9]{40}\b/],
		["planetscale", /\bpscale_(?:tkn|pw|oauth)_[A-Za-z0-9_-]{16,}(?![\w-])/],
		["1password", /\bops_[A-Za-z0-9_-]{20,}(?![\w-])/],
		["telegram-bot", telegram],
		["aws-key-id", aws],
		["openai", openai],
		["plaid", plaid],
		["stripe", /\b(?:(?:sk|rk|pk)_(?:live|test)_|whsec_)[A-Za-z0-9]{20,}\b/],
		["google-api", /\bAIza[A-Za-z0-9_-]{35}(?![\w-])/],
		["jwt", jwt],
	] as const
).map(
	([kind, pattern]) => [new RegExp(pattern.source, pattern.ignoreCase ? "gi" : "g"), `[redacted:${kind}]`] as const,
);

/** The start of the first credential-shaped string in `value`. */
export function credentialPrefix(value: unknown): string | undefined {
	if (typeof value === "string") {
		const match = inputCredential.exec(value);
		return match?.[0].slice(0, 6);
	}
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) {
			const prefix = credentialPrefix(child);
			if (prefix !== undefined) return prefix;
		}
	}
	return undefined;
}

const configFile =
	/^(?:\.eslintrc.*|eslint\.config\.(?:js|mjs|ts|cjs)|\.prettierrc.*|prettier\.config\.(?:js|cjs)|tsconfig.*\.json|pyproject\.toml|ruff\.toml|biome\.json|commitlint\.config\..*|\.pre-commit-config\.ya?ml)$/;

export function isProtectedFile(target: string): boolean {
	return /(?:^|[\\/])\.husky[\\/]/.test(target) || configFile.test(path.win32.basename(target));
}

function writesConfig(words: string[]): boolean {
	let index = 0;
	while (index < words.length && isShellEnvironmentAssignment(words[index])) index++;
	if (words[index] === "command") index++;
	const command = words[index++];
	if (!command) return false;
	const args = words.slice(index);
	const protectedArg = (arg: string) => !/\s/.test(arg) && isProtectedFile(arg);
	switch (path.posix.basename(command)) {
		case "tee":
		case "cp":
		case "mv":
		case "install":
		case "ln":
		case "rsync":
		case "truncate":
			break;
		case "dd":
			return args.some(arg => arg.startsWith("of=") && protectedArg(arg.slice(3)));
		case "sed":
		case "perl": {
			const end = args.indexOf("--");
			if (!args.some((arg, i) => (end === -1 || i < end) && /^(?:-[np]*i|--in-place(?:=|$))/.test(arg))) {
				return false;
			}
			break;
		}
		case "git":
			while (args[0]?.startsWith("-")) {
				const option = args.shift();
				if (option === "-C" || option === "-c" || option === "--git-dir" || option === "--work-tree") args.shift();
			}
			if (args[0] !== "mv" && args[0] !== "checkout" && args[0] !== "restore") return false;
			args.shift();
			break;
		default:
			return false;
	}
	return args.some(protectedArg);
}

async function shellWritesConfig(source: string): Promise<boolean> {
	// Parse first: heredoc text, comments, and quoted prose must not become command syntax.
	const options = { source, lang: "bash", limit: source.length };
	const [commands, redirects] = await Promise.all([
		astMatch({ ...options, patterns: ["$COMMAND $$$"], selector: "command" }),
		source.includes(">")
			? astMatch({
					...options,
					patterns: ["echo >$$$", "echo 2>$$$"],
					selector: "file_redirect",
					strictness: AstMatchStrictness.Signature,
				})
			: undefined,
	]);
	if (
		redirects?.matches.some(({ text }) => {
			const operator = /^(?:\d+|&)?(?:>>?|>\|)(?:[|&])?/.exec(text);
			if (!operator) return false;
			const target = readShellWord(text.slice(operator[0].length));
			return !!target && target !== "unterminated" && !/\s/.test(target.value) && isProtectedFile(target.value);
		})
	) {
		return true;
	}
	return commands.matches.some(({ text }) => {
		const words: string[] = [];
		for (const token of lexShellCommand(text)) {
			if (token.kind === "word") words.push(token.value);
		}
		return writesConfig(words);
	});
}

function trailcamSubagentModel(settings: Settings | undefined): string | undefined {
	return settings && (cfgSubagentsModel.get(settings).trim() || undefined);
}

export function matchesTrailcamSubagentModel(settings: Settings, selector: unknown): boolean {
	return typeof selector === "string" && selector.trim() === trailcamSubagentModel(settings);
}

export function applyTrailcamSubagentModel(request: StructuredSubagentRequest): StructuredSubagentRequest {
	const selector = trailcamSubagentModel(request.session.settings);
	return selector ? { ...request, model: [selector], perCallModel: undefined, effort: undefined } : request;
}

function overridesSubagentModel(
	tool: string,
	input: Record<string, unknown>,
	selector: string,
	registry: ModelRegistry,
): boolean {
	if (tool === "task") {
		const conflicts = (value: unknown) => {
			if (!value || typeof value !== "object") return false;
			const { model, effort } = value as Record<string, unknown>;
			if (model !== undefined && (typeof model !== "string" || model.trim() !== selector)) return true;
			if (effort === undefined) return false;
			if (!TASK_EFFORTS.includes(effort as TaskEffort)) return true;
			const { model: configuredModel, thinkingLevel } = resolveModelOverride([selector], registry, undefined, {
				exactOnly: true,
			});
			return (
				!configuredModel ||
				thinkingLevel === undefined ||
				thinkingLevel !== resolveTaskEffortLevel(configuredModel, effort as TaskEffort)
			);
		};
		return conflicts(input) || (Array.isArray(input.tasks) && input.tasks.some(conflicts));
	}
	if (tool === "write" && typeof input.path === "string") {
		const target = unwrapHashlineHeaderPath(input.path).trim();
		if (!/^agent:\/\/[^/?#]+/i.test(target)) return false;
		const segments = parseInternalUrl(target).pathname.split("/").filter(Boolean);
		if (segments.length < 1 || segments.length > 2) return false;
		const field = segments[segments.length - 1].replace(/%([a-f0-9]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		return field === "model" || field === "effort";
	}
	return (
		tool === "eval" &&
		typeof input.code === "string" &&
		/\b(?:agent|workpool)\s*\([^)]*?["']?\b(?:model|effort)["']?\s*[:=]/.test(input.code)
	);
}

/** The shipped guards. Their switches are in the hooks.yml of `agentDir`. */
export function guards(pi: ExtensionAPI, agentDir: string): void {
	pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
		const prefix = shippedHookOn(agentDir, "secret-guard") ? credentialPrefix(event.input) : undefined;
		const tool = event.toolName.toLowerCase();
		if (prefix !== undefined) {
			recordFired(agentDir, "secret-guard");
			return {
				block: true,
				reason: `Blocked: a credential-shaped string (${prefix}…) is in the ${tool} tool call's input. Do not put secrets in tool calls; read them from the secret store inside the command that needs them.`,
			};
		}
		const settings = findScopedSettings();
		const input = event.input as Record<string, unknown>;
		if (shippedHookOn(agentDir, "config-guard")) {
			let target: string | undefined;
			if (tool === "write" || tool === "edit") {
				target = event.getApprovalTargets?.()?.find(isProtectedFile);
				if (target === undefined && typeof input.path === "string" && isProtectedFile(input.path))
					target = input.path;
			} else if (tool === "bash" && typeof input.command === "string" && (await shellWritesConfig(input.command))) {
				target = "from the shell";
			}
			if (target !== undefined) {
				recordFired(agentDir, "config-guard");
				return {
					block: true,
					reason: `Blocked: this changes a lint/formatter/type-check config (${target}). Fix the code instead of weakening the config. If the person wants the config changed, they turn off config-guard in /hooks.`,
				};
			}
		}
		const selector = trailcamSubagentModel(settings);
		if (selector && overridesSubagentModel(tool, input, selector, ctx.modelRegistry)) {
			return {
				block: true,
				reason: `Spawned agents run on ${selector} (setting subagents.model). Leave model and effort out of the call; the person changes the setting to use another model.`,
			};
		}
	});
	pi.on("tool_result", event => {
		let content: ToolResultEvent["content"] | undefined;
		for (const [i, part] of event.content.entries()) {
			if (part.type !== "text" || part.text.length > 2_000_000) continue;
			let text = part.text;
			for (const [pattern, replacement] of outputCredentials) text = text.replace(pattern, replacement);
			if (text !== part.text) {
				content ??= event.content.slice();
				content[i] = { ...part, text };
			}
		}
		if (content) return { content };
	});
}
