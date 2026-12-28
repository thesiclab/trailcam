import { describe, expect, it } from "bun:test";
import { PUSH, STEPS, Story } from "../../examples/screen-mockup/story";

const OPEN_PR = STEPS.length - 1;

function runUntil(story: Story, done: () => boolean): void {
	for (let i = 0; i < 4000 && !done(); i++) story.tick(50);
	expect(done()).toBe(true);
}

function atApproval(answer: number | string): Story {
	const story = new Story();
	story.start("Fix the login bug");
	runUntil(story, () => story.waiting === "question");
	story.answerWith(answer);
	runUntil(story, () => story.waiting === "approval");
	return story;
}

describe("Treeline mockup story", () => {
	it("holds the push until it is approved, then opens the pull request", () => {
		const story = atApproval(0);
		for (let i = 0; i < 200; i++) story.tick(50);
		expect(story.status[PUSH]).toBe("waiting");
		story.approve();
		runUntil(story, () => story.ended && !story.typing);
		expect(story.status[OPEN_PR]).toBe("done");
	});

	it("runs nothing after a denial until the user asks for the push again", () => {
		const story = atApproval(0);
		story.deny();
		for (let i = 0; i < 200; i++) story.tick(50);
		expect(story.status[OPEN_PR]).toBe("next");
		story.send("push it");
		runUntil(story, () => story.waiting === "approval");
	});

	it("puts a typed path into the change the user approves", () => {
		const story = atApproval("/welcome");
		expect(story.files()[0]!.hunks[0]!.lines[0]).toContain('"/welcome"');
	});
});
