/**
 * Remove variables from this process's environment so no child inherits them.
 *
 * Bun's `delete process.env[name]` only edits the JS object: libc's `environ`
 * (Windows: the process environment block) keeps the variable, and Rust
 * spawners (`std::env::vars_os()`, used by the native shell and PTY) copy it
 * from there. `Bun.spawn` without an explicit `env` uses Bun's launch-time
 * snapshot, which neither edit reaches; pass `env: Bun.env` there.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * Delete `names` from `process.env` and from the OS environment.
 *
 * Call before the process starts threads that read the environment: libc's
 * `unsetenv` is not synchronized with concurrent `getenv`.
 *
 * Never throws: when `bun:ffi` or the C library cannot load, only `process.env`
 * changes.
 */
export function unsetEnv(names: readonly string[]): void {
	for (const name of names) delete process.env[name];
	if (process.platform === "win32") unsetWindowsEnv(names);
	else unsetLibcEnv(names);
}

/**
 * Set `name` in the OS environment only, which native spawners copy; `process.env` keeps its value.
 * Same thread rule as {@link unsetEnv}, and never throws.
 */
export function setOsEnv(name: string, value: string): void {
	const windows = process.platform === "win32";
	const encode = (text: string) => ptr(Buffer.from(`${text}\0`, windows ? "utf16le" : "utf8"));
	for (const library of windows ? ["kernel32.dll"] : LIBC_CANDIDATES) {
		try {
			if (windows) {
				const kernel32 = dlopen(library, {
					SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
				});
				kernel32.symbols.SetEnvironmentVariableW(encode(name), encode(value));
				kernel32.close();
			} else {
				const libc = dlopen(library, {
					setenv: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
				});
				libc.symbols.setenv(encode(name), encode(value), 1);
				libc.close();
			}
			return;
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
}

/**
 * `name` in the OS environment, which dotenv files never reach: null when it is not set, undefined when the
 * OS environment cannot be read (no libc found, or Windows).
 */
export function readOsEnv(name: string): string | null | undefined {
	if (process.platform === "win32") return undefined;
	for (const candidate of LIBC_CANDIDATES) {
		try {
			const libc = dlopen(candidate, { getenv: { args: [FFIType.ptr], returns: FFIType.cstring } });
			try {
				const value = libc.symbols.getenv(ptr(Buffer.from(`${name}\0`)));
				return value === null ? null : String(value);
			} finally {
				libc.close();
			}
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
	return undefined;
}

// Darwin: dyld resolves libSystem from the shared cache. Linux: glibc, then musl-style layouts.
const LIBC_CANDIDATES = process.platform === "darwin" ? ["libSystem.B.dylib"] : ["libc.so.6", "libc.so"];

function unsetLibcEnv(names: readonly string[]): void {
	for (const candidate of LIBC_CANDIDATES) {
		try {
			const libc = dlopen(candidate, { unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 } });
			try {
				for (const name of names) libc.symbols.unsetenv(ptr(Buffer.from(`${name}\0`)));
			} finally {
				libc.close();
			}
			return;
		} catch {
			// bun:ffi unavailable or this soname missing; try the next candidate.
		}
	}
}

function unsetWindowsEnv(names: readonly string[]): void {
	try {
		const kernel32 = dlopen("kernel32.dll", {
			SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		});
		try {
			// A null value deletes the variable.
			for (const name of names) {
				kernel32.symbols.SetEnvironmentVariableW(ptr(Buffer.from(`${name}\0`, "utf16le")), null);
			}
		} finally {
			kernel32.close();
		}
	} catch {
		// bun:ffi unavailable: only process.env changed.
	}
}
