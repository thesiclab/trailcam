import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeText } from "@thesiclab/trailcam-utils";
import { withPrivateDialog } from "../modes/controllers/private-dialog";
import type { InteractiveModeContext } from "../modes/types";

interface Door {
	name: string;
	service: string | null;
	status: "ok" | "missing credential" | "error";
}

interface DoorTemplateField {
	key: string;
	label: string;
	example: string | null;
	secret: boolean;
}

interface DoorTemplate {
	name: string;
	title: string;
	description: string;
	fields: DoorTemplateField[];
}

type DoorUI = Pick<
	InteractiveModeContext,
	"getToolUIContext" | "showHookSelector" | "showStatus" | "showWarning" | "suspend"
>;

const ADD_DOOR = "Add a door";
const operatorDialog = { kind: "user" } as const;

async function readCatalogue<T>(cli: string, kind: "list" | "templates", terminal = false): Promise<T[]> {
	const proc = Bun.spawn([cli, "doors", kind, "--json"], {
		cwd: "/",
		stdin: terminal ? "inherit" : "ignore",
		stdout: "pipe",
		stderr: terminal ? "inherit" : "ignore",
	});
	const [text, code] = await Promise.all([proc.stdout.text(), proc.exited]);
	const label = kind === "list" ? "list doors" : "read door templates";
	// Exit 2 is an unknown command: Item 17 before the doors commands.
	if (code === 2) throw new Error("This Item 17 version can't manage doors. Update Item 17 to use /doors.");
	if (code !== 0) throw new Error(`Could not ${label}. Check your Item 17 CLI.`);
	try {
		const doc = JSON.parse(text);
		const rows = doc?.[kind === "list" ? "doors" : "templates"];
		if (doc?.schema === 1 && Array.isArray(rows)) return rows;
	} catch {
		// A legacy command may return text instead of the current JSON catalogue.
	}
	throw new Error(`Could not ${label}: unexpected Item 17 response.`);
}

async function chooseTemplateArgs(ctx: DoorUI, cli: string): Promise<string[] | undefined> {
	const templates = await readCatalogue<DoorTemplate>(cli, "templates");
	if (!templates.length) {
		ctx.showStatus("No Item 17 door templates are available.");
		return;
	}
	const names = templates.map(template => sanitizeText(template.name));
	const choice = await ctx.showHookSelector(
		"Choose an Item 17 door template",
		templates.map(({ title, description }, index) => ({
			label: names[index]!,
			description: sanitizeText(`${title} — ${description}`),
		})),
		{ searchable: true },
		operatorDialog,
	);
	const template = choice === undefined ? undefined : templates[names.indexOf(choice)];
	if (!template) return;

	const args = ["doors", "add", template.name];
	const fields = template.fields.filter(field => field.secret === false);
	if (fields.length === 0) return args;
	const ui = ctx.getToolUIContext();
	if (!ui?.formDialog) {
		ctx.showWarning("Open /doors in a terminal to fill in the template.");
		return;
	}
	const controls = fields.map(
		({ label, example }, index) =>
			`<label>${Bun.escapeHTML(label)}<input name="field${index}" placeholder="${Bun.escapeHTML(example ?? "")}"></label>`,
	);
	const secretHint = template.fields.some(field => field.secret)
		? " Item 17 asks for the key separately in the terminal."
		: "";
	const answer = await ui.formDialog(
		`<form><fieldset><legend>Add ${Bun.escapeHTML(template.title)}</legend><p>Leave a field blank to use the terminal prompt.${secretHint}</p>${controls.join("")}</fieldset></form>`,
	);
	if (!answer) return;
	for (const [index, field] of fields.entries()) {
		const value = answer.data[`field${index}`];
		if (typeof value === "string" && value.trim()) args.push("--set", `${field.key}=${value.trim()}`);
	}
	return args;
}

export async function showItem17Doors(ctx: DoorUI): Promise<void> {
	const cli = Bun.which(join(homedir(), ".local/bin/item17")) ?? Bun.which("item17", { cwd: "/" });
	if (!cli) {
		ctx.showWarning("Item 17 CLI not found. Run trailcam item17 install first.");
		return;
	}
	await withPrivateDialog(async () => {
		try {
			// A local catalogue can ask for sudo. Keep its prompt out of the TUI too.
			const doors = await ctx.suspend(() => readCatalogue<Door>(cli, "list", true));
			const names = doors.map(door => sanitizeText(door.name));
			const choice = await ctx.showHookSelector(
				doors.length ? "Item 17 doors — select a door to remove it" : "Item 17 doors — none enrolled",
				[
					{ label: ADD_DOOR, description: "Choose a template" },
					...doors.map(({ service, status }, index) => ({
						label: names[index]!,
						description: sanitizeText(`${service ?? "—"} · ${status}`),
					})),
				],
				{ searchable: true },
				operatorDialog,
			);
			if (choice === undefined) return;
			const door = doors[names.indexOf(choice)];
			const args = choice === ADD_DOOR ? await chooseTemplateArgs(ctx, cli) : door && ["doors", "remove", door.name];
			if (!args) return;

			// Item 17 owns the hidden key prompt and the removal confirmation. Never pipe its output.
			const code = await ctx.suspend(async () => {
				const terminal = { cwd: "/", stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;
				const exit = await Bun.spawn([cli, ...args], terminal).exited;
				// Keep Item 17's error on screen until the operator has read it; the TUI redraw would erase it.
				if (exit !== 0 && exit !== 3) {
					await Bun.spawn(
						["/bin/sh", "-c", "printf 'Press Enter to return to Trailcam. '; IFS= read -r _ || true"],
						terminal,
					).exited;
				}
				return exit;
			});
			const adding = args[1] === "add";
			if (code === 0) ctx.showStatus(`Item 17 door ${sanitizeText(args[2]!)} ${adding ? "added" : "removed"}.`);
			else if (code === 3) ctx.showStatus(`Item 17 door ${adding ? "setup" : "removal"} cancelled.`);
			else ctx.showWarning(`Item 17 could not ${adding ? "add" : "remove"} the door (exit ${code}).`);
		} catch (error) {
			ctx.showWarning(error instanceof Error ? sanitizeText(error.message) : "Could not manage Item 17 doors.");
		}
	});
}
