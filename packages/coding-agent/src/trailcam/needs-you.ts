/** Approval and question prompts call {@link signalNeedsYou} once as they open; `/notify` listens. */
const listeners = new Set<(title: string) => void>();

export function onNeedsYou(listener: (title: string) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function signalNeedsYou(title: string): void {
	for (const listener of listeners) listener(title);
}
