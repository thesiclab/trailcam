import { formatSingleLine } from "../tools/details/read";

const readProof = Symbol("public document read");

/** Only an actual read of a reviewed public revision can grant a preview. Nothing in the transcript grants one. */
export class PublicDocExcerpt {
	readonly #reads = new WeakMap<object, { url: string; body: string; numbered?: string }>();
	constructor(private readonly revisions: Readonly<Record<string, string>>) {}

	supports(url: string): boolean {
		return Object.hasOwn(this.revisions, url);
	}

	/** The private symbol survives shallow details copies, not JSON, disk resume, or untrusted input. */
	attest(details: object, url: string, body: string): void {
		const digest = this.revisions[url];
		if (!digest || new Bun.CryptoHasher("sha256").update(body).digest("hex") !== digest) return;
		const token = {};
		this.#reads.set(token, { url, body });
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
		if (requested !== resolved || typeof sent !== "string" || !sent.trim()) return;
		const token = (details as { [readProof]?: object } | undefined)?.[readProof];
		const doc = token && this.#reads.get(token);
		if (!doc || doc.url !== requested || !original.includes(sent)) return;
		// A ranged read may append the reader's continuation notice. It is not
		// source material. Accept only its exact host format and verified line count.
		const footer = /\n\n\[(\d+) more lines in resource\. Use :(\d+)- to continue\]$/.exec(sent);
		let literal = sent;
		if (footer) {
			const total = doc.body.split("\n").length - Number(doc.body.endsWith("\n"));
			if (Number(footer[1]) + Number(footer[2]) - 1 !== total) return;
			literal = sent.slice(0, footer.index);
			if (!literal.trim()) return;
		}
		if (doc.body.includes(literal)) return literal;
		// An ordinary non-raw read numbers its lines. Verify those bytes too, rather
		// than stripping arbitrary prefixes, joining disjoint spans, or opening a file.
		doc.numbered ??= doc.body
			.split("\n")
			.map((line, i) => formatSingleLine(i + 1, line, false, true))
			.join("\n");
		if (doc.numbered.includes(literal)) return literal;
	}
}

/** Reviewed public use guides, not a grant to read the checkout, the store, or future revisions. */
export const publicDocExcerpt = new PublicDocExcerpt({
	"trailcam://doctor.md": "3f7c43bcd8d5eaa2b514cd55dafb033ad8f4768ecc1003f4cde5d2430cd19882",
	"trailcam://inbox.md": "14662d7c1553165db39a37ba268f56986ee983a42bc5c1234a9d7dc50aee7b45",
	"trailcam://project-manager.md": "6e30d149ca4df75cf65dfc0710ac64f79a3307c2eaff621907a47f9202f4030c",
	"trailcam://theme-notes.md": "9ee78fafac6ddf690e0eb6ae5821669574efee725e5dd132302a141ead4ceb26",
});
