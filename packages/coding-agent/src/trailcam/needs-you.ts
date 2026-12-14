/** Approval and question prompts call {@link signalNeedsYou} once as they open; `/notify` listens. */
const listeners = new Set<(title: string) => void>();

export function onNeedsYou(listener: (title: string) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function signalNeedsYou(title: string): void {
	for (const listener of listeners) listener(title);
}

/** Essence learning calls {@link signalLearningFailed} once per streak of failed ranges; `/notify` listens. */
const learning = new Set<(line: string) => void>();

export function onLearningFailed(listener: (line: string) => void): () => void {
	learning.add(listener);
	return () => learning.delete(listener);
}

export function signalLearningFailed(line: string): void {
	for (const listener of learning) listener(line);
}
