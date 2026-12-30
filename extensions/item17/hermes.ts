import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExtensionContext } from "@thesiclab/trailcam-coding-agent";

const roles: Record<string, string> = {
	researcher: "hermes-role-researcher",
	"bug-repro": "hermes-role-bug-repro",
	"release-verify": "hermes-role-release-verify",
};
const usage =
	"Usage: /hermes <researcher|bug-repro|release-verify> <prompt>\n" +
	"Recover a receipt: /hermes receipt <role> <session-id> <admission-id>";
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

/** The reviewed dispatcher accepts a single prompt on stdin, or a receipt lookup with no prompt. Never retry. */
export async function hermesDispatch(
	command: readonly string[],
	args: string,
	ctx: ExtensionContext,
	signal: AbortSignal,
) {
	const input = args.trim();
	const head = /^\S+/.exec(input)?.[0] ?? "";
	const body = input.slice(head.length).trimStart();
	const recover = head === "receipt";
	const [role, session, admission, extra] = recover ? body.split(/\s+/, 4) : [head];
	if (!Object.hasOwn(roles, role) || (recover ? extra || !validId(session) || !validId(admission) : !body))
		return ctx.ui.notify(usage, "info");
	if (!recover && Buffer.byteLength(body) > 240 * 1024)
		return ctx.ui.notify("Hermes prompts must be no more than 240 KiB.", "error");

	const origin = ctx.sessionManager.getSessionId();
	const active = () => !signal.aborted && ctx.sessionManager.getSessionId() === origin;
	let sid: string | undefined = session;
	let aid: string | undefined = admission;
	let submission: string | undefined;
	let flags: string[];
	let unknownAdmission = "";
	if (recover) flags = ["--session", session, "--admission", admission];
	else {
		const request = crypto.randomUUID();
		submission = crypto.randomUUID();
		unknownAdmission = `Hermes did not confirm admission. Do not resubmit blindly. Request: ${request}; submission: ${submission}.`;
		flags = ["--create", request, "--submission", submission, "--wait"];
	}
	const lookup = () => `/hermes receipt ${role} ${sid} ${aid}`;
	let answer: string | undefined;
	let outcome: string | undefined;
	let valid = true;
	let ok = false;
	try {
		const done = Promise.withResolvers<boolean>();
		const child = execFile(
			command[0],
			[...command.slice(1), roles[role], ...flags],
			{ cwd: "/", env: {}, signal, timeout: 125_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
			error => done.resolve(!error),
		);
		if (child.stdout)
			createInterface({ input: child.stdout }).on("line", line => {
				if (!line || !valid || !active()) return;
				try {
					const event = JSON.parse(line);
					if (!recover && !sid && event.phase === "session" && validId(event.session_id)) sid = event.session_id;
					if (!sid || event.session_id !== sid) return;
					if (
						!recover &&
						!aid &&
						event.phase === "admission" &&
						event.submission_id === submission &&
						validId(event.admission_id)
					) {
						aid = event.admission_id;
						// Save the lookup in this terminal before waiting: switching chats stops the local wait, not the turn.
						ctx.ui.notify(`Hermes admitted the turn. Receipt: ${lookup()}`, "info");
					}
					if (!aid || event.admission_id !== aid || event.phase !== "settlement" || event.status !== "terminal")
						return;
					if (event.outcome === "completed") {
						if (typeof event.result?.final_response === "string" && event.result.final_response.trim())
							answer = event.result.final_response;
					} else if (validId(event.outcome)) outcome = event.outcome;
				} catch {
					valid = false; // Malformed frames cannot establish settlement. Keep the last confirmed receipt.
				}
			});
		child.stdin?.on("error", () => {}); // An early exit is handled by the same receipt path.
		child.stdin?.end(recover ? undefined : body);
		ok = await done.promise;
	} catch {
		valid = false;
	}
	if (!active()) return;
	if (valid && ok && answer) ctx.ui.notify(`Hermes (${role}):\n${answer}`, "info");
	else if (valid && outcome) ctx.ui.notify(`Hermes turn settled without an answer (${outcome}).`, "warning");
	else if (aid)
		ctx.ui.notify(`Hermes did not confirm an answer. Recover without resubmitting: ${lookup()}`, "warning");
	else ctx.ui.notify(unknownAdmission, "warning");
}
