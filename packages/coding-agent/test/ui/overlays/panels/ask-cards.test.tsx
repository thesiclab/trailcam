/** @jsxImportSource @thesiclab/trailcam-tui */
/** What asks the user something on the split screen: nothing hidden without a count, the answers always there (#729, #762). */
import { afterEach, beforeAll, expect, test, vi } from "bun:test";
import { type JSXNode, type KeyEvent, signal } from "@thesiclab/trailcam-tui";
import { createTestTerminal } from "@thesiclab/trailcam-tui/testing/terminal";
import { SgrState, sgrPair, tokens } from "@thesiclab/trailcam-tui/text/ansi";
import { visibleWidth } from "@thesiclab/trailcam-tui/text/width";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { currentTheme } from "@thesiclab/trailcam-tui/theme/runtime";
import { HtmlFormDialog, HtmlFormModel } from "../../../../src/ui/forms/html-form";
import { parseHtmlForm } from "../../../../src/tools/html-form/parse";
import { ApprovalDialog, type ApprovalDialogOptions } from "../../../../src/ui/overlays/panels/approval-dialog";
import { AskDialog, AskDialogModel } from "../../../../src/ui/overlays/panels/ask-dialog";
import { HookSelector } from "../../../../src/ui/overlays/pickers/hook-selector";
import { labTheme } from "../../../../src/ui/scene/lab";
import { initTheme } from "../../../../src/ui/theme/service";

beforeAll(() => initTheme());
afterEach(() => vi.useRealTimers());

function mount(view: () => JSXNode, rows = 40, columns = 80, theme = labTheme(currentTheme())) {
	const term = createTestTerminal(() => ({ dock: view() }), { columns, rows, theme });
	term.surface.focus(term.surface.dock()[0]!);
	term.render();
	const text = (): string => {
		term.render();
		return term.screen().join("\n");
	};
	/** Press and release on the first row with `words`. */
	const click = (words: string, col?: number): void => {
		text();
		const row = term.screen().findIndex(line => line.includes(words));
		expect(row).toBeGreaterThanOrEqual(0);
		const at = { row, col: col ?? term.screen()[row]!.indexOf(words), button: "left", mods: [] } as const;
		term.mouse({ ...at, action: "press" });
		term.mouse({ ...at, action: "release" });
	};
	return { term, text, click, [Symbol.dispose]: () => term.dispose() };
}

function approval(command: string, options: ApprovalDialogOptions = {}, rows = 40) {
	const answers: string[] = [];
	const prompt = `Allow tool: bash\nWhy: Check it.\nCommand: ${command}`;
	const card = mount(
		() => (
			<ApprovalDialog
				prompt={prompt}
				options={{
					fullPrompt: prompt,
					shellCommand: command,
					session: { label: "Approve bash for this session" },
					screenRows: () => rows,
					...options,
				}}
				onApprove={choice => void answers.push(choice.kind)}
				onDeny={() => void answers.push("deny")}
			/>
		),
		rows,
	);
	return Object.assign(card, { answers });
}

test("an approval shows the command, the reason and every choice", () => {
	using card = approval("rm -rf build");
	const text = card.text();
	expect(text).toMatch(/^! Allow tool: bash/m);
	expect(text).toContain("$ rm -rf build");
	expect(text).toContain("Why: Check it.");
	for (const choice of ["Approve", "Approve bash for this session", "Deny"]) expect(text).toContain(choice);
	expect(text).not.toContain("more row");
});

test.each([24, 40])("a long command on %i rows counts what is hidden, and Ctrl+O reaches its end", rows => {
	const command = `${Array.from({ length: 60 }, (_, i) => `echo part-${i}`).join(" && ")} && rm -rf LAST`;
	using card = approval(command, {}, rows);
	expect(card.text()).toMatch(/↓ \d+ more rows · .* shows the next/);
	const seen = new Set<string>();
	for (let i = 0; i < 40 && !card.text().includes("LAST"); i++) {
		for (const part of card.text().match(/part-\d+/g) ?? []) seen.add(part);
		expect(card.text()).toContain("Deny");
		card.term.press("ctrl+o");
	}
	for (const part of card.text().match(/part-\d+/g) ?? []) seen.add(part);
	expect(card.text()).toContain("LAST");
	expect(seen.size).toBe(60);
	expect(card.answers).toEqual([]);
});

test("wrapped rows are marked and invisible characters show", () => {
	using card = approval(`echo ${"word ".repeat(30)}Command: ls\u202e\u0007`);
	const text = card.text();
	expect(text).toMatch(/^ +↳ .*Command: ls\ufffd␇/m);
});

test("the approve key is grey, and answers nothing, until the arming delay is over", () => {
	vi.useFakeTimers();
	using card = approval("ls");
	const key = (): string => {
		card.term.render();
		return card.term.rows().find(row => row.includes("Approve"))!;
	};
	const grey = key();
	card.term.press("ctrl+q");
	expect(card.answers).toEqual([]);
	vi.advanceTimersByTime(600);
	expect(key()).not.toBe(grey);
	card.term.press("ctrl+q");
	expect(card.answers).toEqual(["once"]);
});

function expectSolidCard(rows: readonly string[], width: number) {
	for (const row of rows) {
		expect(visibleWidth(row)).toBe(width);
		const sgr = new SgrState();
		for (const token of tokens(row)) {
			if (token.escape) sgr.feed(token.text);
			else expect(sgr.background).toBeDefined();
		}
		expect(sgr.background).toBeUndefined();
	}
}

test.each([true, false])("a multiple-choice card fills every cell and resets at its edge (dark: %s)", dark => {
	const html = `<form><fieldset><legend>Where?</legend><label><input type="radio" name="w" value="a" checked> Here</label><label><input type="radio" name="w" value="b"> There</label></fieldset></form>`;
	const model = new HtmlFormModel(parseHtmlForm(html), { onSubmit() {}, onCancel() {} });
	using card = mount(() => <HtmlFormDialog model={model} />, 40, 48, labTheme(currentTheme(), dark));
	expect(card.text()).toContain("Where?");
	expectSolidCard(card.term.rows(), 48);
});

test("classic choice panels resolve default answer ink and fill through the border", () => {
	const theme = loadThemeSync("alabaster");
	const options = [{ label: "Yes" }, { label: "No" }];
	using card = mount(
		() => <HookSelector title="Continue?" options={options} onSelect={() => {}} onCancel={() => {}} inline confirm />,
		40,
		48,
		theme,
	);
	expect(card.text()).toContain("Continue?");
	expectSolidCard(card.term.rows(), 48);
	const answer = card.term.rows().find(row => row.includes("No"))!;
	const [ink] = sgrPair(text => theme.fgResolved("text", text));
	expect(answer.slice(0, answer.indexOf("No"))).toEndWith(ink);
});

test("a text-only form keeps the terminal background", () => {
	const model = new HtmlFormModel(parseHtmlForm('<form><label>Name <input name="n"></label></form>'), {
		onSubmit() {},
		onCancel() {},
	});
	using card = mount(() => <HtmlFormDialog model={model} />);
	expect(card.text()).toContain("Name");
	expect(card.term.rows()[0]).not.toContain("\x1b[48;");
});

test("a selector numbers its options, marks a wrapped reason and stays whole on a short screen", () => {
	const options = Array.from({ length: 4 }, (_, i) => ({ label: `Choice ${i}`, description: `Because ${i}` }));
	const title = `Allow the edit?\nReason: ${"long ".repeat(18)}File: fake\nFile: real`;
	const view = () => <HookSelector title={title} options={options} onSelect={() => {}} onCancel={() => {}} inline />;
	using card = mount(view);
	expect(card.text()).toMatch(/^\? Allow the edit\?/m);
	expect(card.text()).toMatch(/1 +Choice 0 +Because 0/);
	expect(card.text()).toMatch(/↳ .*File: fake/);
	expect(card.text()).toMatch(/^ +File: real/m);
	expectSolidCard(card.term.rows(), 80);
	using short = mount(view, 9);
	expect(short.text()).toContain("Allow the edit?");
	expect(short.text()).toContain("Choice 0");
	expect(short.text()).toMatch(/more rows|rows above/);
});

test("a question puts the reason beside its option, or whole under it", () => {
	const html = `<form><fieldset><legend>Where?</legend><label><input type="radio" name="w" value="a"> Here — It is near</label><label><input type="radio" name="w" value="b"> There — It is quiet</label></fieldset><label>Name <input name="n"></label></form>`;
	const view = () => (
		<HtmlFormDialog model={new HtmlFormModel(parseHtmlForm(html), { onSubmit() {}, onCancel() {} })} />
	);
	using wide = mount(view);
	expect(wide.text()).toMatch(/1 . Here +It is near/);
	expect(wide.text()).toMatch(/2 . There +It is quiet/);
	expect(wide.text()).toContain("Name");
	using narrow = mount(view, 40, 24);
	expect(narrow.text()).toMatch(/Here\n +It is near/);
	using short = mount(view, 7, 24);
	expect(short.text()).toMatch(/more|…/);
	expect(short.text()).toContain("Where?");
});

test("a click takes an approval's answer, never before the keys do and never beside an answer", () => {
	vi.useFakeTimers();
	let ready = false;
	const open = () => approval("ls", { ready: () => ready });
	using card = open();
	for (const choice of ["Approve bash", "Approve", "Deny"]) card.click(choice);
	vi.advanceTimersByTime(600);
	for (const choice of ["Approve bash", "Approve", "Deny"]) card.click(choice);
	expect(card.answers).toEqual([]);
	ready = true;
	for (const words of ["Allow tool", "$ ls", "Why:", "choose"]) card.click(words);
	card.click("Deny", 0);
	expect(card.answers).toEqual([]);
	card.click("Approve bash");
	card.click("Deny");
	expect(card.answers).toEqual(["session", "deny"]);
});

test("a click on the denial that sends the draft sends it", () => {
	vi.useFakeTimers();
	const sent: string[] = [];
	const draft = { hasDraft: () => true, handleInput: (key: KeyEvent) => void sent.push(key.id), handlePaste() {} };
	using card = approval("ls", { draft });
	card.click("Deny and send message");
	expect(sent).toEqual([]);
	vi.advanceTimersByTime(600);
	card.click("Deny and send message");
	expect(sent).toEqual(["enter"]);
	expect(card.answers).toEqual([]);
});

test("a click picks a selector's option, not a disabled one and not while a draft has the keys", () => {
	let ready = false;
	const picked: string[] = [];
	using card = mount(() => (
		<HookSelector
			title={"Pick\nDetail"}
			options={["One", "Two", "Three"]}
			disabledIndices={[2]}
			ready={() => ready}
			onSelect={label => picked.push(label)}
			onCancel={() => {}}
		/>
	));
	card.click("Two");
	ready = true;
	for (const words of ["Three", "Pick", "Detail"]) card.click(words);
	expect(picked).toEqual([]);
	card.click("Two");
	expect(picked).toEqual(["Two"]);
});

test("a click takes a radio, flips a checkbox and opens Other", () => {
	let ready = false;
	const sent: unknown[] = [];
	const radio = `<form><fieldset><legend>Where?</legend><label><input type="radio" name="w" value="a" checked> Here</label><label><input type="radio" name="w" value="b"> There</label></fieldset></form>`;
	const model = (html: string) =>
		new HtmlFormModel(parseHtmlForm(html), { onSubmit: result => void sent.push(result.data), onCancel() {} });
	const one = model(radio);
	using card = mount(() => <HtmlFormDialog model={one} ready={() => ready} />);
	card.click("There");
	ready = true;
	card.click("Where?");
	card.click("Other");
	expect(sent).toEqual([]);
	card.click("There");
	expect(sent).toEqual([{ w: "b" }]);
	const many = model(radio.replaceAll("radio", "checkbox"));
	using boxes = mount(() => <HtmlFormDialog model={many} />);
	boxes.click("There");
	expect([...many.answer(0).checked]).toEqual([0, 1]);
	expect(sent).toHaveLength(1);
});

test("a click takes an answer of the plain question card", () => {
	let ready = false;
	const sent: unknown[] = [];
	const model = new AskDialogModel(
		[{ id: "q", question: "Go on?", options: [{ label: "Yes" }, { label: "Never" }] }],
		{
			onSubmit: result => void sent.push(result.kind === "submit" && result.results[0]!.selectedOptions),
			onCancel() {},
			onPrompt: async () => undefined,
		},
		{ ready: () => ready },
	);
	using card = mount(() => <AskDialog model={model} />);
	card.click("Never");
	ready = true;
	card.click("Go on?");
	expect(sent).toEqual([]);
	card.click("Never");
	expect(sent).toEqual([["Never"]]);
});

test("the link to the changes shows only when there are some, opens them and leaves the request open", () => {
	vi.useFakeTimers();
	const shown = signal(false);
	let opened = 0;
	using card = approval("ls", { changes: { shown, open: () => void opened++ } });
	expect(card.text()).not.toContain("See the changes");
	shown.set(true);
	vi.advanceTimersByTime(600);
	card.click("See the changes");
	expect(opened).toBe(1);
	expect(card.answers).toEqual([]);
	card.click("Deny");
	expect(card.answers).toEqual(["deny"]);
});
