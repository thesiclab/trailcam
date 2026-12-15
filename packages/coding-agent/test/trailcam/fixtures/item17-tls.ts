import * as path from "node:path";

export const approvalHost = "approval.fixture.invalid";

export function item17Tls(dir: string) {
	const cert = path.join(dir, "server.pem");
	const key = path.join(dir, "server.key");
	const result = Bun.spawnSync([
		"openssl",
		"req",
		"-config",
		"/dev/null",
		"-x509",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-nodes",
		"-subj",
		`/CN=${approvalHost}`,
		"-addext",
		`subjectAltName=DNS:${approvalHost}`,
		"-days",
		"1",
		"-keyout",
		key,
		"-out",
		cert,
	]);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return { cert, tls: { cert: Bun.file(cert), key: Bun.file(key) } };
}
