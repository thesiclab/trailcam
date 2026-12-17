import { expect, test } from "bun:test";
import {
	captureStartupPrivateDialogs,
	isPrivateDialog,
	withPrivateDialog,
} from "../../../src/modes/controllers/private-dialog";

test("a nested startup notice keeps the next screen waiting after its preflight finishes", async () => {
	const preflight = Promise.withResolvers<void>();
	const noticeOpen = Promise.withResolvers<void>();
	const noticeAnswer = Promise.withResolvers<void>();
	const seen: string[] = [];
	const wait = await captureStartupPrivateDialogs(async () => {
		void withPrivateDialog(async () => {
			await preflight.promise;
			void withPrivateDialog(async () => {
				seen.push(isPrivateDialog() ? "private notice" : "public notice");
				noticeOpen.resolve();
				await noticeAnswer.promise;
			});
		});
	});
	seen.push("required setup done");
	const ready = wait().then(() => seen.push("next screen"));
	preflight.resolve();
	await noticeOpen.promise;
	await Promise.resolve();
	expect(seen).toEqual(["required setup done", "private notice"]);
	noticeAnswer.resolve();
	await ready;
	expect(seen).toEqual(["required setup done", "private notice", "next screen"]);
});

test("startup dialog errors release waiting without picking up later private work", async () => {
	const interrupted = Promise.withResolvers<void>();
	const later = Promise.withResolvers<void>();
	const laterOpen = Promise.withResolvers<void>();
	let reopen: Promise<void> | undefined;
	const wait = await captureStartupPrivateDialogs(async () => {
		void withPrivateDialog(() => interrupted.promise).catch(() => {});
		reopen = interrupted.promise.catch(() =>
			withPrivateDialog(async () => {
				laterOpen.resolve();
				await later.promise;
			}),
		);
	});
	interrupted.reject(new Error("dialog cancelled"));
	await laterOpen.promise;
	try {
		await wait();
	} finally {
		later.resolve();
		await reopen;
	}
});
