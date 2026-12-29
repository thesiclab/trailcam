/** @jsxImportSource @thesiclab/trailcam-tui */
/**
 * `Host.setMouse`: sets the driver's mouse reporting, and turning it off forgets the hovered hit
 * (no report would clear its band anymore).
 */
import { expect, it } from "bun:test";
import { createSurface, signal, startHost } from "@thesiclab/trailcam-tui";
import { createTerminalDriver } from "@thesiclab/trailcam-tui/driver/index";
import type { StreamSink } from "@thesiclab/trailcam-tui/driver/output/sink";
import type { CanvasProps } from "@thesiclab/trailcam-tui/node";
import { settle } from "@thesiclab/trailcam-tui/surface";
import { TermBackend } from "@thesiclab/trailcam-tui/term/backend";
import { defineRolePainter } from "@thesiclab/trailcam-tui/term/paint";
import { memoryTerminal } from "@thesiclab/trailcam-tui/testing/memory-terminal";
import { loadThemeSync } from "@thesiclab/trailcam-tui/theme/loader";
import { memoryHost } from "../helpers/ttui1";

/** A canvas role drawing rows `a` and `b`, each one hit carrying its letter; `>` marks the hovered row. */
defineRolePainter("canvas", "test.history-hits", (node, cx) => {
	const hover = cx.hovered(node)?.item;
	return {
		rows: ["a", "b"].map(item => (item === hover ? `> ${item}` : item)),
		hits: ["a", "b"].map((item, row) => ({ row, col: 0, width: cx.width, height: 1, node, item })),
	};
});

it("routes clicks and hover below visible history and ignores reports over that history", async () => {
	const memory = memoryTerminal({ columns: 20, rows: 6, driver: { resizeScrollback: "preserve" } });
	const driver = createTerminalDriver(memory.options);
	const selected: string[] = [];
	const surface = createSurface(() => ({
		main: <rows lines={["1", "2", "3", "4", "5"]} />,
		dock: <canvas role="test.history-hits" paint={() => []} onSelect={item => selected.push(item)} />,
	}));
	const backend = new TermBackend({ surface, driver, theme: () => loadThemeSync("dark") });
	await driver.start();
	try {
		backend.start();
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(backend.retired(surface.main()[0]!)).toBe(true);
		// The whole settled block retired; the last four history rows remain above the two live rows.
		memory.feed("\x1b[<35;1;6M");
		expect(backend.environment.hover?.()?.item).toBe("b");
		memory.feed("\x1b[<0;1;5M");
		memory.feed("\x1b[<0;1;1M");
		expect(selected).toEqual(["a"]);
		expect(backend.environment.hover?.()).toBeNull();
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

it("forgets the hovered hit when pointer tracking turns off", async () => {
	const seen: (string | undefined)[] = [];
	defineRolePainter("canvas", "test.host-hover", (node, cx) => {
		seen.push(cx.hovered(node)?.item);
		return {
			rows: ["a", "b"],
			hits: [0, 1].map(i => ({ row: i, col: 0, width: cx.width, height: 1, node, item: `r${i}` })),
		};
	});
	await using s = await memoryHost(() => ({ main: <canvas role="test.host-hover" paint={() => []} /> }));
	s.host.setMouse("any");
	const lastSeen = async (): Promise<string | undefined> => {
		await Bun.sleep(40);
		return seen.at(-1);
	};
	// SGR motion (no button) over the second row of the canvas, wherever it is on screen.
	for (let row = 1; row <= 6 && (await lastSeen()) === undefined; row++) s.term.feed(`\x1b[<35;1;${row}M`);
	expect(seen.at(-1)).toMatch(/^r[01]$/);
	s.host.setMouse("off");
	expect(await lastSeen()).toBeUndefined();
});

defineRolePainter("canvas", "test.release-hit", (node, { width }) => {
	// The registered canvas painter is called with a canvas node.
	const props = node.props() as CanvasProps;
	return {
		rows: props.paint(width),
		hits: [{ row: 0, col: 0, width, height: 1, node, act: "choose", onRelease: true }],
	};
});

it("rejects release-only clicks on a newer fullscreen hit map that output backpressure kept off screen", async () => {
	const memory = memoryTerminal({ columns: 20, rows: 6 });
	const base = memory.options.sink!;
	let pending = 0;
	let onDrain: (() => void) | undefined;
	const sink: StreamSink = {
		...base,
		pending: () => pending,
		onDrain: callback => {
			onDrain = callback;
		},
	};
	const newer = signal(false);
	const selected: string[] = [];
	const surface = createSurface(() => ({
		main: () =>
			newer() ? (
				<canvas
					key="new"
					role="test.release-hit"
					paint={() => ["new reply"]}
					onAction={() => selected.push("new")}
				/>
			) : (
				<canvas
					key="old"
					role="test.release-hit"
					paint={() => ["old reply"]}
					onAction={() => selected.push("old")}
				/>
			),
	}));
	const host = await startHost({
		surface,
		driver: { ...memory.options, sink },
		theme: () => loadThemeSync("dark"),
		native: false,
		screen: () => "fullscreen",
	});
	const click = () => memory.feed("\x1b[<0;1;1M\x1b[<0;1;1m");
	try {
		host.setMouse("drag");
		host.presentNow();
		click();
		memory.feed("\x1b[<0;1;1M");
		pending = 256; // A submitted frame can be in flight even without hitting the defer threshold.
		host.presentNow();
		memory.feed("\x1b[<0;1;1m");
		expect(selected).toEqual(["old"]);
		pending = 0;
		onDrain?.();
		pending = 128 * 1024;
		newer.set(true);
		host.presentNow();
		expect(memory.output.join("")).not.toContain("new reply");
		click();
		pending = 0;
		onDrain?.();
		click(); // An empty queue is not enough: the held frame still needs to be repainted.
		expect(selected).toEqual(["old"]);
		host.presentNow();
		expect(memory.output.join("").replace(/\x1b\[[\d;]*m/g, "")).toContain("new reply");
		click();
		expect(selected).toEqual(["old", "new"]);
	} finally {
		pending = 0;
		await host.stop();
		surface.dispose();
	}
});

it("lets the inline terminal own selection outside the reader and under an explicit mouse-off overlay", async () => {
	const overlay = signal(false);
	const selected: string[] = [];
	await using s = await memoryHost(() => ({
		main: <canvas role="test.release-hit" paint={() => ["find me"]} onAction={act => selected.push(act)} />,
		layer: () => (overlay() ? <overlay size="full" head="Read-only" /> : null),
	}));
	const bytes = () => s.term.output.join("");
	const click = () => s.term.feed("\x1b[<0;1;1M\x1b[<0;1;1m");
	expect(bytes()).not.toContain("\x1b[?1002h");
	click();
	expect(selected).toEqual([]);
	expect(s.host.openSearch()).toBe(true);
	s.term.feed("find me");
	s.term.feed("\x1b[13;5u"); // Ctrl+Enter keeps the inline reader on the match.
	s.host.presentNow();
	expect(bytes()).toContain("\x1b[?1002h");
	click();
	expect(selected).toEqual(["choose"]);
	expect(s.host.scroll("end")).toBe(true);
	s.host.presentNow();
	overlay.set(true);
	s.host.setMouse("off", "off");
	s.host.presentNow();
	expect(bytes().lastIndexOf("\x1b[?1002l")).toBeGreaterThan(bytes().lastIndexOf("\x1b[?1002h"));
	const beforeJump = bytes().length;
	expect(s.host.revealTranscript(s.surface.main()[0]!, () => undefined)).toBe(true);
	s.host.presentNow();
	expect(bytes().slice(beforeJump)).not.toContain("\x1b[?1002h");
	overlay.set(false);
	s.host.setMouse("off");
	s.host.presentNow();
	click();
	expect(selected).toEqual(["choose", "choose"]);
	expect(s.host.scroll("end")).toBe(true);
	s.host.presentNow();
	expect(bytes().lastIndexOf("\x1b[?1002l")).toBeGreaterThan(bytes().lastIndexOf("\x1b[?1002h"));
	click();
	expect(selected).toEqual(["choose", "choose"]);
});
