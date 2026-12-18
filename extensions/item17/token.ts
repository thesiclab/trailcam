import { existsSync } from "node:fs";
import * as path from "node:path";
import { absolutePath, type ShellCommand, type TokenInspector } from "./schedule";

interface GitHubToken {
	item: string;
	protect: string[];
}

export function validGitHubToken(value: unknown): value is GitHubToken {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { item, protect } = value as Record<string, unknown>;
	return (
		typeof item === "string" &&
		item.trim().length > 0 &&
		!item.includes("\0") &&
		Array.isArray(protect) &&
		protect.every(absolutePath)
	);
}

const proseTools: Record<string, true> = { echo: true, printf: true, grep: true, rg: true };

export function tokenGuard(config: GitHubToken | undefined, doors = "/etc/trailcam/doors"): TokenInspector {
	const item = config?.item.toLowerCase();
	const githubDoor = path.join(doors, "github.json");
	const protect = config?.protect.length ? new Set(config.protect.map(file => path.resolve(file))) : undefined;
	return {
		commandReason: (command: ShellCommand) => tokenCommand(command, githubDoor, item),
		fileReason(file: string) {
			if (protect?.has(file)) return "This file belongs to the GitHub door and is not changed from a shell command.";
		},
	};
}

function tokenCommand({ name, args, words, redirects }: ShellCommand, githubDoor: string, item?: string): string | undefined {
	if (name === "gh" && args[0]?.text === "auth") {
		const sub = args[1]?.text;
		if (
			sub &&
			(/^(?:login|refresh|setup-git|token)$/.test(sub) ||
				(sub === "status" && args.some(({ text }) => /^--show-token(?:=|$)/.test(text))))
		) {
			const advice = existsSync(githubDoor) ? "Use the GitHub door." : "Add a GitHub door first.";
			return `gh auth ${sub} is blocked: it would store or print a GitHub token. ${advice}`;
		}
	}
	if (!item) return;
	const prose = Object.hasOwn(proseTools, name);
	const commit = name === "git" && args[0]?.text === "commit";
	const shown = words.map(({ text, quoted }, i) => {
		const message =
			commit &&
			(words[i - 1]?.text === "-m" ||
				/^-m.+/.test(text) ||
				words[i - 1]?.text === "--message" ||
				text.startsWith("--message="));
		return quoted && (prose || message) ? "\n" : text;
	});
	if (
		shown.join(" ").toLowerCase().includes(item) ||
		redirects.some(
			({ target, hereString, quoted }) => !(hereString && quoted && prose) && target.toLowerCase().includes(item),
		)
	)
		return "The classic GitHub token is used only through its door command; never read it into a shell.";
}
