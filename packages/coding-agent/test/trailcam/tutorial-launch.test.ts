import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@thesiclab/trailcam-utils";
import {
	isFreshTutorialLaunch,
	isFreshTutorialProfile,
	isPlainTutorialLaunch,
	withTutorialLaunch,
} from "../../src/trailcam/tutorial-launch";

test("only the plain terminal launch can offer the tour", () => {
	expect(isPlainTutorialLaunch(true, true, ["launch"])).toBe(true);
	expect(isPlainTutorialLaunch(true, true, ["launch", "--offline"])).toBe(true);
	for (const argv of [
		["join", "room"],
		["setup"],
		["launch", "--continue"],
		["launch", "--restore"],
		["launch", "--resume", "session"],
		["launch", "--claude"],
		["launch", "--print"],
		["launch", "--mode", "rpc"],
		["launch", "--no-session"],
		["launch", "incoming"],
		["launch", "@attachment.png"],
		["launch", "--goal", "incoming"],
	]) {
		expect(isPlainTutorialLaunch(true, true, argv)).toBe(false);
	}
	expect(isPlainTutorialLaunch(true, false, ["launch"])).toBe(false);
	expect(isPlainTutorialLaunch(false, true, ["launch"])).toBe(false);
});

test("pre-bootstrap detection leaves a fresh home alone and skips a repeated or pre-existing profile", async () => {
	using tmp = TempDir.createSync("tutorial-launch-");
	const profile = tmp.join("profile");
	const agentDir = tmp.join("agent");
	expect(await isFreshTutorialProfile(profile, agentDir)).toBe(true);
	expect(await fs.readdir(tmp.path())).toEqual([]);
	await fs.mkdir(profile);
	expect(await isFreshTutorialProfile(profile, agentDir)).toBe(false);
	await fs.mkdir(agentDir);
	expect(await isFreshTutorialProfile(tmp.join("other-profile"), agentDir)).toBe(false);
});

test("the first-launch offer stays with its CLI invocation across asynchronous startup", async () => {
	const [fresh, existing] = await Promise.all([
		withTutorialLaunch(true, async () => {
			await Promise.resolve();
			return isFreshTutorialLaunch();
		}),
		withTutorialLaunch(false, async () => {
			await Promise.resolve();
			return isFreshTutorialLaunch();
		}),
	]);
	expect([fresh, existing, isFreshTutorialLaunch()]).toEqual([true, false, false]);
});
