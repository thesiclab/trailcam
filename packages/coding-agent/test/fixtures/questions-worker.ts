import { type MessagePort, parentPort } from "node:worker_threads";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { askUser, questionsThreadService, tellUserOnce } from "../../src/trailcam/hooks/ask";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface QuestionsProbe {
	/** The worker's `askUser`. */
	ask: typeof askUser;
	/** The worker's `tellUserOnce`. */
	tell: typeof tellUserOnce;
}

const probe: QuestionsProbe = { ask: askUser, tell: tellUserOnce };

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "questions-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await questionsThreadService.boot?.(globals[questionsThreadService.name], link);
		await (globals.test as { ready(probe: QuestionsProbe): void }).ready(probe);
	});
	port.postMessage({ ready: true });
});
