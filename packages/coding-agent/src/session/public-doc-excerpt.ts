const readProof = Symbol("public document read");

/** Only an actual read of a reviewed public revision can grant a preview. Nothing in the transcript grants one. */
export class PublicDocExcerpt {
	readonly #reads = new WeakMap<object, string>();
	constructor(
		readonly url: string,
		private readonly digest: string,
	) {}

	/** The private symbol survives shallow details copies, not JSON, disk resume, or untrusted input. */
	attest(details: object, url: string, body: string): void {
		if (url !== this.url || new Bun.CryptoHasher("sha256").update(body).digest("hex") !== this.digest) return;
		const token = {};
		this.#reads.set(token, body);
		Object.assign(details, { [readProof]: token });
	}

	/** Return bytes from the approved corpus, not from a tool argument, path, or edited file. */
	portion(
		details: unknown,
		requested: string,
		resolved: unknown,
		original: string,
		sent: unknown,
	): string | undefined {
		if (requested !== this.url || resolved !== this.url || typeof sent !== "string" || !sent.trim()) return;
		const token = (details as { [readProof]?: object } | undefined)?.[readProof];
		const body = token && this.#reads.get(token);
		if (!body || !original.includes(sent)) return;
		const at = body.indexOf(sent);
		return at < 0 ? undefined : body.slice(at, at + sent.length);
	}
}

/** One reviewed public page. Review its new text before ever changing this pin. */
export const publicDocExcerpt = new PublicDocExcerpt(
	"trailcam://theme-notes.md",
	"9ee78fafac6ddf690e0eb6ae5821669574efee725e5dd132302a141ead4ceb26",
);
