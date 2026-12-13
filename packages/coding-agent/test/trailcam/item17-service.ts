import * as fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

interface Request {
	v: number;
	op: string;
	body: Record<string, unknown>;
}

type Reply = Record<string, unknown> | Buffer | string | undefined;

/** In the approval protocol, every request gets its own Unix connection. */
export async function approvalService(reply: (request: Request, socket: Socket) => Reply) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "item17-service-"));
	const socketPath = path.join(dir, "approve.sock");
	const requests: Request[] = [];
	const sockets = new Set<Socket>();
	const lines: string[] = [];
	const server = createServer(socket => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		socket.setEncoding("utf8");
		let line = "";
		const receive = (chunk: string) => {
			line += chunk;
			const end = line.indexOf("\n");
			if (end < 0) return;
			socket.off("data", receive);
			const request = JSON.parse(line.slice(0, end)) as Request;
			lines.push(line.slice(0, end + 1));
			requests.push(request);
			const answer = reply(request, socket);
			if (answer === undefined) return;
			socket.end(typeof answer === "string" || Buffer.isBuffer(answer) ? answer : `${JSON.stringify(answer)}\n`);
		};
		socket.on("data", receive);
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(socketPath, listening.resolve);
	try {
		await listening.promise;
	} catch (err) {
		await fs.rm(dir, { recursive: true, force: true });
		throw err;
	}
	return {
		dir,
		socketPath,
		requests,
		lines,
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}
