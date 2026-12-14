// Verify the specific npm provenance bundle before allowing either installer to run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [npm, version, destination] = process.argv.slice(2);
assert.ok(['3.7.0', '3.9.1'].includes(version));
// Use the verifier distributed with the trusted npm CLI, not one from the artifact.
const fromNpm = createRequire(realpathSync(npm));
const { verify } = fromNpm('sigstore');
const { X509Certificate } = fromNpm('@sigstore/core');
const registry = 'https://registry.npmjs.org';
const repo = 'https://github.com/thesiclab/essence';
const workflow = '.github/workflows/essence-npm-release.yml';
const ref = 'refs/heads/main';
const predicate = 'https://slsa.dev/provenance/v1';
async function get(url) {
  assert.equal(new URL(url).origin, registry);
  const response = await fetch(url, { redirect: 'error' });
  assert.equal(response.status, 200, 'registry resource unavailable');
  return response;
}
const manifest = await (await get(`${registry}/@thesiclab%2fessence/${version}`)).json();
assert.equal(manifest.name, '@thesiclab/essence');
assert.equal(manifest.version, version);
const bytes = Buffer.from(await (await get(manifest.dist.tarball)).arrayBuffer());
const digest = createHash('sha512').update(bytes).digest();
assert.equal(manifest.dist.integrity, `sha512-${digest.toString('base64')}`);
const { attestations } = await (await get(manifest.dist.attestations.url)).json();
const proofs = attestations.filter(a => a.predicateType === predicate);
assert.equal(proofs.length, 1, 'expected one SLSA v1 provenance attestation');
const { bundle } = proofs[0];
await verify(bundle, { certificateIdentityURI: `${repo}/${workflow}@${ref}`,
                       certificateIssuer: 'https://token.actions.githubusercontent.com' });
const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64'));
assert.equal(statement.predicateType, predicate);
assert.deepEqual(statement.subject, [{ name: `pkg:npm/%40thesiclab/essence@${version}`,
                                      digest: { sha512: digest.toString('hex') } }]);
const build = statement.predicate.buildDefinition;
assert.deepEqual(build.externalParameters.workflow, { repository: repo, path: workflow, ref });
const tag = `refs/tags/v${version}`;
const refs = new Map(execFileSync('git', ['ls-remote', '--exit-code', repo, tag, `${tag}^{}`],
  { encoding: 'utf8' }).trim().split('\n').map(line => line.split('\t').reverse()));
const commit = refs.get(`${tag}^{}`) ?? refs.get(tag);
assert.match(commit, /^[0-9a-f]{40}$/);
// The statement is signed, but its author chooses its contents. Independently
// bind the tag to Fulcio's authenticated Source Repository Digest extension.
const material = bundle.verificationMaterial;
const leaf = material.certificate ?? material.x509CertificateChain?.certificates[0];
const extension = X509Certificate.parse(Buffer.from(leaf.rawBytes, 'base64')).extension('1.3.6.1.4.1.57264.1.13');
assert.deepEqual(extension?.value, Buffer.concat([Buffer.from([0x0c, 40]), Buffer.from(commit, 'ascii')]),
                 'Fulcio source commit differs from the release tag');
assert.ok(build.resolvedDependencies.some(d => d.uri === `git+${repo}@${ref}` && d.digest.gitCommit === commit),
          'published companion was not built from the tagged commit');
writeFileSync(destination, bytes, { flag: 'wx', mode: 0o444 });
console.log(createHash('sha256').update(bytes).digest('hex'));
