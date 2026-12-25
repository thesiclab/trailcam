import * as fs from "node:fs";
import * as path from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { type EssenceClient, EssenceError, type Scope } from "./client";
import { storeIdentity } from "./consent";
import { Content } from "./content";
import mabus from "./mabus.md" with { type: "text" };

// SHA-256 of the published 3.15.0 npm portrait (unchanged since 3.9.1) after store.create strips the legacy path prefix.
const pristine = "fca04723329c32f0c52103e50199c6cef6f8e2b1ead9cd6d8aafa3640e062840";
const stagingPrefix = ".essence-new-";

/** A competing store must not be adopted automatically after an interrupted publish. */
export function interruptedPublish(destination: string) {
	return (
		fs.existsSync(destination) &&
		fs.readdirSync(path.dirname(destination)).some(name => name.startsWith(stagingPrefix))
	);
}

/** Publish a directory without POSIX rename's replacement of an existing empty directory. */
function publish(source: string, destination: string) {
	const from = Buffer.from(`${source}\0`);
	const to = Buffer.from(`${destination}\0`);
	if (process.platform === "darwin") {
		const lib = dlopen("libSystem.B.dylib", {
			renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		});
		try {
			if (lib.symbols.renamex_np(ptr(from), ptr(to), 0x4 /* RENAME_EXCL */) !== 0)
				throw new EssenceError("conflict");
		} finally {
			lib.close();
		}
		return;
	}
	const atCwd = -100;
	const lib = dlopen("libc.so.6", {
		renameat2: {
			args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
	});
	try {
		if (lib.symbols.renameat2(atCwd, ptr(from), atCwd, ptr(to), 1 /* RENAME_NOREPLACE */) !== 0)
			throw new EssenceError("conflict");
	} finally {
		lib.close();
	}
}

/** Called under the profile lock. Keep a conflicted seed on disk, unbound, for inspection. */
export async function createPrivateStore(client: EssenceClient, destination: string, scope: Scope, seed: boolean) {
	// The companion does not return the created inode. Create under a private, exclusive parent so
	// a replacement at the public path cannot be mistaken for the store we just created.
	const staged = fs.mkdtempSync(path.join(path.dirname(destination), stagingPrefix));
	const store = path.join(staged, "essence-store");
	await client.create(store, scope);
	const identity = storeIdentity(store);
	const check = () => {
		if (storeIdentity(store) !== identity) throw new EssenceError("conflict");
	};
	if (seed) {
		// The profile lock is already held and the staging store is not bound to anyone.
		const content = new Content(client, store, undefined, check);
		const { raw, hash } = await content.readPortrait();
		// browse.read returns exact UTF-8 text, without the display sanitizer.
		if (new Bun.CryptoHasher("sha256").update(raw).digest("hex") !== pristine) {
			throw new EssenceError("conflict", `The new portrait is not pristine. It was kept unbound at ${store}.`);
		}
		await content.editPortrait(hash, mabus);
	}
	check();
	publish(store, destination);
	fs.rmdirSync(staged);
	return identity;
}
