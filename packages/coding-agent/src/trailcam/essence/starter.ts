import * as fs from "node:fs";
import * as path from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { type EssenceClient, EssenceError, type Scope } from "./client";
import { storeIdentity } from "./consent";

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

/** Called under the profile lock. The companion writes the starter Identity. A conflicted store stays on disk, unbound. */
export async function createPrivateStore(client: EssenceClient, destination: string, scope: Scope) {
	// The companion does not return the created inode. Create under a private, exclusive parent so
	// a replacement at the public path cannot be mistaken for the store we just created.
	const staged = fs.mkdtempSync(path.join(path.dirname(destination), stagingPrefix));
	const store = path.join(staged, "essence-store");
	await client.create(store, scope);
	// The caller binds this identity, so a store swapped in after the publish is refused.
	const identity = storeIdentity(store);
	publish(store, destination);
	fs.rmdirSync(staged);
	return identity;
}
