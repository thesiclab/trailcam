/**
 * Runs the Singletrack mockup in this terminal. Everything it shows is made up.
 * `--light` or `--dark` picks the theme; without either it follows the terminal.
 */
import { signal, startHost } from "@oh-my-pi/pi-tui";
import { depthOf } from "@oh-my-pi/pi-tui/theme/color";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { mockupSurface, screenWheel } from "./app";
import { NAME, Screen } from "./screen";

const TICK_MS = 100;

if (!process.stdin.isTTY || !process.stdout.isTTY) {
	process.stderr.write(`${NAME} needs a terminal. Run it directly, not through a pipe.\n`);
	process.exit(1);
}

const load = (dark: boolean, depth?: Parameters<typeof loadThemeSync>[1]) =>
	loadThemeSync(dark ? "longstep-night" : "longstep-day", depth);
const theme = signal(load(true));
const screen = new Screen(Date.now);

const host = await startHost({
	surface: mockupSurface(screen),
	theme,
	title: `Trailcam ${NAME}`,
	native: false,
	screen: () => "fullscreen",
	exitTranscript: () => false,
	intercept: event => {
		if (event.type === "key" && event.key.kind !== "release") {
			if (event.key.id === "ctrl+c") {
				void quit();
				return true;
			}
			if (event.key.id === "ctrl+t") {
				theme.set(load(!theme.peek().dark, { depth: theme.peek().depth }));
				return true;
			}
		}
		return screenWheel(screen, event);
	},
});
const { capabilities } = host.driver;
const dark = process.argv.includes("--light") ? false : process.argv.includes("--dark") || capabilities.dark;
theme.set(load(dark, { depth: depthOf(capabilities) }));
host.setMouse("any");

let last = Date.now();
const timer = setInterval(() => {
	const now = Date.now();
	screen.story.tick(Math.min(1000, now - last));
	last = now;
}, TICK_MS);

async function quit(): Promise<void> {
	clearInterval(timer);
	await host.stop();
	process.exit(0);
}

// Killed from outside, or its window closed: still leave the terminal as it was.
process.on("SIGTERM", () => void quit());
process.on("SIGHUP", () => void quit());
