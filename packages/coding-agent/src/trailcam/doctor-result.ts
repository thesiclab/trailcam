import { quotePosixArgument } from "../utils/shell-quote";

export type DoctorResult =
	| { status: "OK" | "OFF"; message: string }
	| { status: "PROBLEM"; message: string; fix: string };

export const ok = (message: string): DoctorResult => ({ status: "OK", message });
export const off = (message: string): DoctorResult => ({ status: "OFF", message });
export const problem = (message: string, fix: string): DoctorResult => ({ status: "PROBLEM", message, fix });

export function shellArg(value: string): string {
	if (/^[\w@%+=:,./-]+$/.test(value)) return value;
	// Bash ANSI-C quotes keep even a path containing a newline on one command line.
	if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) {
		return `$'${value.replace(/[\\'\p{Cc}\p{Cf}\u2028\u2029]/gu, char => {
			if (char === "\\" || char === "'") return `\\${char}`;
			return `\\U${char.codePointAt(0)!.toString(16).padStart(8, "0")}`;
		})}'`;
	}
	return quotePosixArgument(value);
}

function line(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ");
}

export function doctorExitCode(results: readonly DoctorResult[]): 0 | 1 {
	return results.some(result => result.status === "PROBLEM") ? 1 : 0;
}

export function formatDoctor(results: readonly DoctorResult[]): string {
	const lines: string[] = [];
	let problems = 0;
	for (const result of results) {
		lines.push(`${result.status.padEnd(9)}${line(result.message)}`);
		if (result.status === "PROBLEM") {
			problems++;
			lines.push(`         fix: ${line(result.fix)}`);
		}
	}
	lines.push(problems === 0 ? "No problems" : `${problems} ${problems === 1 ? "problem" : "problems"}`);
	return lines.join("\n");
}
