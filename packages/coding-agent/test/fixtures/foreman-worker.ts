import { type MessagePort, parentPort } from "node:worker_threads";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { clearedFiles, foremanThreadService } from "../../src/trailcam/hooks/foreman-cleared";

/** The worker's `clearedFiles`; both cross to main as async functions. */
export interface ForemanProbe {
	add(root: string, files: string[]): Promise<void>;
	missing(root: string, files: string[]): Promise<string[]>;
}

const probe: ForemanProbe = {
	add: async (root, files) => clearedFiles.add(root, files),
	missing: async (root, files) => clearedFiles.missing(root, files),
};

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
		{ name: "foreman-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await foremanThreadService.boot?.(globals[foremanThreadService.name], link);
		await (globals.test as { ready(probe: ForemanProbe): void }).ready(probe);
	});
	port.postMessage({ ready: true });
});
