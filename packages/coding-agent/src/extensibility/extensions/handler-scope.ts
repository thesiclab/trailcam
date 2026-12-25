import { AsyncLocalStorage } from "node:async_hooks";

/** The extension handler that is running now. */
interface HandlerScope {
	/** Aborts when the handler times out or its event is cancelled. */
	readonly signal: AbortSignal;
	/** The handler's clock, for events whose handlers may wait for the person. */
	readonly budget?: { pause(): void; resume(): void };
}

export const handlerScope = new AsyncLocalStorage<HandlerScope>();
