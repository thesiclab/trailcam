/**
 * `omp skill version`: edits only the `metadata.version` line of a skill's SKILL.md.
 */
import * as path from "node:path";
import { isEnoent, parseFrontmatter } from "@thesiclab/trailcam-utils";

/** Strict SemVer 2.0.0 (semver.org regex). */
const SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const SKILL_FILE = "SKILL.md";

async function readSkillFile(dir: string): Promise<string> {
	try {
		return await Bun.file(path.join(dir, SKILL_FILE)).text();
	} catch (error) {
		if (isEnoent(error)) throw new Error(`no ${SKILL_FILE} in ${dir}`);
		throw error;
	}
}

function parseSkillFrontmatter(text: string, source: string): Record<string, unknown> {
	try {
		return parseFrontmatter(text, { source, level: "fatal", repair: false, rawKeys: true }).frontmatter;
	} catch (error) {
		throw new Error(
			`${SKILL_FILE}: malformed YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function nextVersion(current: string | undefined, kind: string): string {
	if (kind !== "patch" && kind !== "minor" && kind !== "major") {
		const explicit = kind.startsWith("v") ? kind.slice(1) : kind;
		if (!SEMVER_RE.test(explicit)) {
			throw new Error(`expected patch, minor, major, or a semantic version; got ${JSON.stringify(kind)}`);
		}
		if (current !== undefined && SEMVER_RE.test(current) && Bun.semver.order(explicit, current) <= 0) {
			throw new Error(`new version ${explicit} must be greater than the current ${current}`);
		}
		return explicit;
	}
	if (current === undefined) return kind === "patch" ? "0.0.1" : kind === "minor" ? "0.1.0" : "1.0.0";
	const match = SEMVER_RE.exec(current);
	if (!match) throw new Error(`current "metadata.version" is not a semantic version: ${JSON.stringify(current)}`);
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const prerelease = match[4] !== undefined;
	// npm semantics: a prerelease bumps to its own release when the bumped field is the highest non-zero one.
	if (kind === "major") return prerelease && minor === 0 && patch === 0 ? `${major}.0.0` : `${major + 1}.0.0`;
	if (kind === "minor") return prerelease && patch === 0 ? `${major}.${minor}.0` : `${major}.${minor + 1}.0`;
	return prerelease ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`;
}

interface FrontmatterLine {
	start: number;
	/** Line text without its `\n` / `\r\n`. */
	text: string;
	/** Offset of the following line. */
	next: number;
}

/**
 * Set `metadata.version` in `<dir>/SKILL.md` to the bumped (`patch`/`minor`/
 * `major`) or explicit version and return it. Only the `version:` line inside
 * the frontmatter `metadata:` block changes (it is inserted, with a `metadata:`
 * block if needed); every other byte is preserved.
 */
export async function bumpVersion(dir: string, kind: "patch" | "minor" | "major" | string): Promise<string> {
	const root = path.resolve(dir);
	const skillPath = path.join(root, SKILL_FILE);
	const text = await readSkillFile(root);
	const open = /^---\r?\n/.exec(text);
	if (!open) throw new Error(`${SKILL_FILE} has no YAML frontmatter`);
	const eol = open[0].endsWith("\r\n") ? "\r\n" : "\n";

	const lines: FrontmatterLine[] = [];
	let closeStart = -1;
	for (let pos = open[0].length; pos < text.length;) {
		const newline = text.indexOf("\n", pos);
		const end = newline === -1 ? text.length : newline;
		const lineText = text.slice(pos, end).replace(/\r$/, "");
		if (lineText === "---") {
			closeStart = pos;
			break;
		}
		const next = newline === -1 ? text.length : newline + 1;
		lines.push({ start: pos, text: lineText, next });
		pos = next;
	}
	if (closeStart === -1) throw new Error(`${SKILL_FILE}: unterminated YAML frontmatter`);

	const frontmatter = parseSkillFrontmatter(text, skillPath);
	const metadata = frontmatter.metadata;
	if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) {
		throw new Error(`${SKILL_FILE}: "metadata" must be a map`);
	}
	const currentRaw = (metadata as Record<string, unknown> | undefined)?.version;
	if (currentRaw !== undefined && typeof currentRaw !== "string") {
		throw new Error(`${SKILL_FILE}: "metadata.version" must be a string`);
	}
	const version = nextVersion(currentRaw, kind);

	let updated: string;
	const metadataIndex = lines.findIndex(line => /^metadata\s*:/.test(line.text));
	if (metadataIndex === -1) {
		updated = `${text.slice(0, closeStart)}metadata:${eol}  version: ${version}${eol}${text.slice(closeStart)}`;
	} else {
		const metadataLine = lines[metadataIndex];
		const inline = metadataLine.text.slice(metadataLine.text.indexOf(":") + 1).trim();
		if (inline !== "" && !inline.startsWith("#")) {
			throw new Error(`${SKILL_FILE}: "metadata" must be a block mapping to set its version`);
		}
		let childIndent: string | undefined;
		let versionLine: FrontmatterLine | undefined;
		for (let i = metadataIndex + 1; i < lines.length; i++) {
			const line = lines[i];
			if (line.text.trim() === "") continue;
			const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
			if (indent === "") break;
			childIndent ??= indent;
			if (indent === childIndent && /^version\s*:/.test(line.text.slice(indent.length))) {
				versionLine = line;
				break;
			}
		}
		if (versionLine) {
			const indent = childIndent ?? "";
			const match = /^(version\s*:\s*)(["']?)(.*?)\2(\s*(?:#.*)?)$/.exec(versionLine.text.slice(indent.length));
			if (!match) throw new Error(`${SKILL_FILE}: cannot parse the "metadata.version" line`);
			const replacement = `${indent}${match[1]}${match[2]}${version}${match[2]}${match[4]}`;
			updated =
				text.slice(0, versionLine.start) + replacement + text.slice(versionLine.start + versionLine.text.length);
		} else {
			const insertion = `${childIndent ?? "  "}version: ${version}${eol}`;
			updated = text.slice(0, metadataLine.next) + insertion + text.slice(metadataLine.next);
		}
	}

	const check = parseSkillFrontmatter(updated, skillPath).metadata as Record<string, unknown> | undefined;
	if (check?.version !== version) {
		throw new Error(`${SKILL_FILE}: could not rewrite "metadata.version" (unexpected frontmatter layout)`);
	}
	await Bun.write(skillPath, updated);
	return version;
}
