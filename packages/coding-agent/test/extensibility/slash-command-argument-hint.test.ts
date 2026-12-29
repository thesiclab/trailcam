import { expect, test } from "bun:test";
import { loadSlashCommands } from "@thesiclab/trailcam-coding-agent/extensibility/slash-commands";
import { __saveDirsForTests, setAgentDir } from "@thesiclab/trailcam-utils";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const writeCommands = useFixtureDirs("omp-slash-cmd-");
const command = (frontmatter: string) => `---\ndescription: d\n${frontmatter}\n---\nBody $ARGUMENTS\n`;

test("parses argument-hint and side frontmatter; a quoted side flag stays a main-session prompt", async () => {
	const cwd = await writeCommands({
		".agent/commands/git-sync-branch.md": command('argument-hint: "[base-branch]"'),
		".agent/commands/sitrep.md": command("side: true"),
		".agent/commands/quoted.md": command('side: "true"'),
	});
	const commands = await loadSlashCommands({ cwd });
	const byName = (name: string) => commands.find(entry => entry.name === name);

	expect(byName("git-sync-branch")?.argumentHint).toBe("[base-branch]");
	expect(byName("sitrep")).toMatchObject({ side: true, argumentHint: undefined });
	expect(byName("quoted")?.side).toBeUndefined();
});

test("trailcam: true frontmatter puts a command file in the Trailcam group", async () => {
	const cwd = await writeCommands({
		".agent/commands/flagged.md": command('trailcam: true\nicon: "★"'),
		".agent/commands/plain.md": command('trailcam: "true"'),
	});
	const emptyAgentDir = await writeCommands();
	const restoreDirs = __saveDirsForTests();
	try {
		setAgentDir(emptyAgentDir);
		const commands = await loadSlashCommands({ cwd });
		expect(commands.find(entry => entry.name === "flagged")).toMatchObject({ trailcam: true, icon: "★" });
		expect(commands.find(entry => entry.name === "plain")?.trailcam).toBeUndefined();
		expect(commands.find(entry => entry.name === "seppuku")).toMatchObject({
			source: "bundled",
			trailcam: true,
			icon: "🗡️",
		});
	} finally {
		restoreDirs();
	}
});
