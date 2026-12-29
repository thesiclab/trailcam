import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TempDir } from "@thesiclab/trailcam-utils";
import { bumpVersion } from "../../src/skillshare/version";

let tempDir: TempDir;

beforeEach(async () => {
	tempDir = await TempDir.create("pi-skillshare-version-");
});

afterEach(async () => {
	await tempDir.remove();
});

function skillMd(frontmatter: string): string {
	return `---\n${frontmatter}\n---\n\nbody\n`;
}

describe("bumpVersion", () => {
	const original = [
		"---",
		"# leading comment",
		"name: pdf-tools",
		"description: 'Work: with PDFs'",
		"metadata:",
		"    keywords: pdf",
		'    version: "1.2.3" # keep me',
		"    homepage: https://example.com",
		"allowed-tools: Read",
		"---",
		"",
		"version: 9.9.9 in the body stays",
		"",
	].join("\r\n");

	test("rewrites only the metadata version line", async () => {
		await Bun.write(tempDir.join("SKILL.md"), original);
		expect(await bumpVersion(tempDir.path(), "minor")).toBe("1.3.0");
		expect(await Bun.file(tempDir.join("SKILL.md")).text()).toBe(
			original.replace('    version: "1.2.3" # keep me', '    version: "1.3.0" # keep me'),
		);
	});

	test("applies npm-style increments and explicit versions", async () => {
		const withVersion = (version: string) =>
			skillMd(`name: pdf-tools\ndescription: d\nmetadata:\n  version: ${version}`);
		const cases: [from: string, kind: string, to: string][] = [
			["1.2.3", "patch", "1.2.4"],
			["1.2.3", "major", "2.0.0"],
			["1.2.3-beta.1", "patch", "1.2.3"],
			["1.3.0-rc.1", "minor", "1.3.0"],
			["2.0.0-rc.1", "major", "2.0.0"],
			["1.2.3", "2.0.0-beta.1", "2.0.0-beta.1"],
		];
		for (const [from, kind, to] of cases) {
			await Bun.write(tempDir.join("SKILL.md"), withVersion(from));
			expect(await bumpVersion(tempDir.path(), kind)).toBe(to);
			expect(await Bun.file(tempDir.join("SKILL.md")).text()).toBe(withVersion(to));
		}

		await Bun.write(tempDir.join("SKILL.md"), withVersion("1.2.3"));
		await expect(bumpVersion(tempDir.path(), "1.2.0")).rejects.toThrow(/must be greater/);
		await expect(bumpVersion(tempDir.path(), "banana")).rejects.toThrow(/expected patch, minor, major/);
	});

	test.each([
		[
			"name: pdf-tools\ndescription: d",
			"patch",
			"0.0.1",
			"name: pdf-tools\ndescription: d\nmetadata:\n  version: 0.0.1",
		],
		[
			"name: pdf-tools\nmetadata:\n   keywords: pdf\ndescription: d",
			"1.0.0",
			"1.0.0",
			"name: pdf-tools\nmetadata:\n   version: 1.0.0\n   keywords: pdf\ndescription: d",
		],
	] as const)("inserts a missing version from %s", async (before, bump, version, after) => {
		const file = tempDir.join("SKILL.md");
		await Bun.write(file, skillMd(before));
		expect(await bumpVersion(tempDir.path(), bump)).toBe(version);
		expect(await Bun.file(file).text()).toBe(skillMd(after));
	});
});
