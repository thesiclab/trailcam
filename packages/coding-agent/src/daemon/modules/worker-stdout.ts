/** Private handle on a daemon worker child's stdout protocol channel. */
export interface WorkerStdout {
	/** False once the stream buffers; the data is still accepted. */
	write(data: string | Uint8Array): boolean;
	/** Resolves on the next `drain`. */
	drained(): Promise<void>;
	/** Resolves once the stream no longer buffers beyond its high-water mark. */
	flush(): Promise<void>;
}

/**
 * Reserve stdout for the worker protocol of a daemon child (infer workers): `console.log`/`info`/`debug` and every later
 * `process.stdout.write` — library chatter, progress bars — go to stderr,
 * which the daemon only logs. Call once, before loading any library.
 */
export function claimWorkerStdout(): WorkerStdout {
	const stdout = process.stdout;
	const stderr = process.stderr;
	const write = stdout.write.bind(stdout);
	const toStderr = (...args: unknown[]): void => {
		stderr.write(`${args.map(arg => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" ")}\n`);
	};
	console.log = toStderr;
	console.info = toStderr;
	console.debug = toStderr;
	stdout.write = (...args: unknown[]): boolean => {
		const [chunk] = args;
		const done = args.at(-1);
		const data = typeof chunk === "string" || chunk instanceof Uint8Array ? chunk : String(chunk);
		return stderr.write(data, typeof done === "function" ? () => done() : undefined);
	};
	const drained = (): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		stdout.once("drain", () => resolve());
		return promise;
	};
	return {
		write: data => write(data),
		drained,
		flush: () => (stdout.writableNeedDrain ? drained() : Promise.resolve()),
	};
}
