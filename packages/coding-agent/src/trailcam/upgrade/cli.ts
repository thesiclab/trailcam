import * as path from "node:path";
import { withFileLock } from "@thesiclab/trailcam-utils/file-lock";
import type { ImportWhere } from "../claude-import/plan";
import {
	checkRecord,
	digestOf,
	laterEdits,
	readUpgrade,
	restoreBackup,
	saveUpgrade,
	type UpgradeRecord,
} from "./backup";
import {
	checkMoved,
	essenceProfile,
	moveReread,
	moveStore,
	storeChanged,
	storeInClaude,
	undoMove,
	waitingRanges,
} from "./essence";
import { dismissOpen, noticeText, stillOpen, undoneText, upgradeCommand, upgradeFrom2 } from "./index";

export interface UpgradeIo {
	/** Asks with y/N. Undefined without a terminal: then nothing that needs an answer is done. */
	confirm?: (question: string) => Promise<boolean>;
	write: (text: string) => void;
}
const locked = <T>({ agentDir }: ImportWhere, run: () => Promise<T>) =>
	withFileLock(path.join(agentDir, "upgrade-3.0"), run);

async function undo(where: ImportWhere, record: UpgradeRecord, { confirm, write }: UpgradeIo): Promise<number> {
	const { agentDir, cwd } = where;
	await checkRecord(agentDir, record);
	if (record.store) await checkMoved(where, record.store);
	const edited = await laterEdits(record);
	const storeEdited = record.store && (await storeChanged(record.store));
	write(
		`${[
			`This puts back the files from ${record.folder} and removes the copies the upgrade made.`,
			...(record.store ? [`Essence uses ${record.store.from} again.`] : []),
			...(edited.length
				? [
						"You changed these after the upgrade. Your version is kept beside the backup:",
						...edited.map(file => `  ${file}`),
					]
				: []),
			...(storeEdited
				? [
						"The Essence store changed after the move. What was written since stays in a renamed folder, not in the old store.",
					]
				: []),
		].join("\n")}\n`,
	);
	if (!confirm) {
		write("Nothing changed. Run this in a terminal to confirm.\n");
		return 1;
	}
	if (!(await confirm("Undo the upgrade? [y/N] "))) {
		write("Nothing changed.\n");
		return 0;
	}
	if (!Bun.deepEquals(await laterEdits(record), edited)) throw new Error("Files changed meanwhile; try again");
	if (record.store) {
		const kept = await undoMove(where, record.store);
		write(`The newer Essence store is kept in ${kept}\n`);
		delete record.store;
		await saveUpgrade(agentDir, record);
	}
	const kept = await restoreBackup(agentDir, cwd, record);
	await saveUpgrade(agentDir, { ...record, state: "undone" });
	write(
		`Undone. What was replaced is in ${kept}\nThis version does not upgrade again by itself. To upgrade again: ${upgradeCommand} --again\n`,
	);
	return 0;
}

async function moveEssence(where: ImportWhere, record: UpgradeRecord, { confirm, write }: UpgradeIo): Promise<number> {
	const from = await storeInClaude(where);
	if (!from) {
		write("The Essence store is not in Claude Code's folder. Nothing to move.\n");
		return 0;
	}
	const profile = essenceProfile(where);
	const waiting = waitingRanges(profile);
	write(
		`${[
			`Move the Essence store from ${from} to ${profile.freshPath}.`,
			"Every file is copied and compared. Then the old folder is renamed to essence-moved-<date>, so a script that still uses it fails instead of writing to an old copy.",
			"Claude Code may still use that folder. Close other Trailcam sessions first.",
			"A store that is already in the new place is renamed and kept. The two are not merged.",
			...(waiting
				? [
						`${waiting} learning ranges still wait and are cancelled by the move. To finish or retry them first, answer n and open /essence → Learning.`,
					]
				: []),
		].join("\n")}\n`,
	);
	if (!confirm) {
		write("Nothing changed. Run this in a terminal to confirm.\n");
		return 1;
	}
	if (!(await confirm("Move it? [y/N] "))) {
		write("Nothing changed.\n");
		return 0;
	}
	const edited = new Set(await laterEdits(record));
	record.store = await moveStore(where, from);
	await saveUpgrade(where.agentDir, record);
	await moveReread(where.agentDir, record.store);
	// The new path in config.yml is not an edit by the user.
	for (const entry of record.files) if (!edited.has(entry.file)) entry.after = await digestOf(entry.file);
	await saveUpgrade(where.agentDir, record);
	write(
		`Moved. Essence uses ${record.store.to}. The old folder is ${record.store.renamed}\n${record.store.replaced ? `The store that was there before is ${record.store.replaced}\n` : ""}`,
	);
	return 0;
}

export async function runUpgradeCommand(
	where: ImportWhere,
	action: "show" | "undo" | "again" | "dismiss" | "move-essence",
	io: UpgradeIo,
	/** For `dismiss`: the numbers of the items, as typed. Undefined dismisses all. */
	items?: string[],
): Promise<number> {
	const { agentDir } = where;
	const record = await readUpgrade(agentDir);
	if (action === "again" && record?.state === "undone") {
		io.write(`${(await upgradeFrom2(where, true)) ?? "Nothing from Trailcam 2.x was found. Nothing changed."}\n`);
		return (await readUpgrade(agentDir))?.state === "done" ? 0 : 1;
	}
	if (action === "again" && record?.state === "done") {
		io.write("The upgrade is already done. Nothing changed.\n");
		return 1;
	}
	if (!record || record.state !== "done") {
		io.write(record?.state === "undone" ? `${undoneText}\n` : "There was no upgrade from Trailcam 2.x here.\n");
		return action === "show" ? 0 : 1;
	}
	if (action === "show") {
		io.write(`${noticeText(record.notice, await stillOpen(where, record.open))}\nBackup: ${record.folder}\n`);
		return 0;
	}
	return locked(where, async () => {
		if (action === "undo") return undo(where, record, io);
		if (action === "move-essence") return moveEssence(where, record, io);
		const numbers = items?.flatMap(item => item.split(/[,\s]+/)).filter(Boolean);
		if (numbers && !numbers.length) {
			io.write("No number given. Nothing changed.\n");
			return 1;
		}
		const wrong = await dismissOpen(where, numbers);
		if (wrong.length) {
			io.write(`Not in the list: ${wrong.join(", ")}. Nothing changed. The numbers are in ${upgradeCommand}\n`);
			return 1;
		}
		io.write("Dismissed.\n");
		return 0;
	});
}
