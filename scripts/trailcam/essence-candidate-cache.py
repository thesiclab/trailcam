"""Cache an unpublished companion under a loopback registry for pre-release tests only."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import subprocess
from threading import Thread
from urllib.parse import unquote


def cached_natives(npm, cache, run):
    """Read the public native packuments from the dedicated cache; never fetch or rewrite a dist record."""
    # npm cache ls also uses its bundled cacache to read integrity-checked packument bytes.
    read = r"""
const [npm, dir] = process.argv.slice(1);
const cache = require('node:module').createRequire(npm)('cacache');
(async () => {
    const docs = {};
    const prefix = 'make-fetch-happen:request-cache:https://registry.npmjs.org/';
    for (const key of Object.keys(await cache.ls(dir))) {
        if (!key.startsWith(prefix)) continue;
        const path = key.slice(prefix.length);
        if (!/^@thesiclab%2ftrailcam-natives(?:-[a-z0-9-]+)?$/.test(path)) continue;
        const name = decodeURIComponent(path);
        const doc = JSON.parse((await cache.get(dir, key)).data);
        if (doc.name !== name) throw Error('Unexpected cached packument: ' + name);
        docs[name] = doc;
    }
    const wrapper = '@thesiclab/trailcam-natives';
    for (const name of [wrapper, `${wrapper}-${process.platform}-${process.arch}`])
        if (!docs[name]) throw Error('Prewarm the public npm cache for ' + name);
    process.stdout.write(JSON.stringify(docs));
})().catch(error => { console.error(error); process.exitCode = 1 });
"""
    return json.loads(run(['-e', read, npm, cache / '_cacache'], stdout=subprocess.PIPE).stdout)


def seed(engine, version, npm, cache, run):
    archive = Path(engine).read_bytes()
    integrity = 'sha512-' + base64.b64encode(hashlib.sha512(archive).digest()).decode()
    name = '@thesiclab/essence'
    natives = cached_natives(npm, cache, run)

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            package = unquote(self.path).removeprefix('/')
            if package == name:
                payload = json.dumps({'name': name, 'dist-tags': {'latest': version}, 'versions': {
                    version: {'name': name, 'version': version, 'dist': {'tarball': base + 'engine.tgz',
                                                                         'integrity': integrity}}}}).encode()
                mime = 'application/json'
            elif package in natives:
                payload = json.dumps(natives[package]).encode()
                mime = 'application/json'
            elif self.path == '/engine.tgz':
                payload, mime = archive, 'application/octet-stream'
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with HTTPServer(('127.0.0.1', 0), Registry) as server:
        base = f'http://127.0.0.1:{server.server_port}/'
        scope = f'--@thesiclab:registry={base}'
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            # Only metadata changes cache address. The native tarballs retain their original public URLs
            # and integrities and are consumed from the prewarmed cache by the subsequent offline install.
            # npm caches abbreviated (install) and full (view) requests separately.
            warm = """
const [npm, registry, cache, ...names] = process.argv.slice(1);
const pacote = require('node:module').createRequire(npm)('pacote');
(async () => {
    for (const name of names)
        for (const fullMetadata of [false, true])
            await pacote.packument(name, {registry, cache, fullMetadata, fetchRetries: 0});
})().catch(error => { console.error(error); process.exitCode = 1 });
"""
            run(['-e', warm, npm, base, cache / '_cacache', *natives])
            run([npm, 'cache', 'add', name + '@' + version, scope, '--cache', cache, '--ignore-scripts',
                 '--no-audit', '--no-fund', '--fetch-retries=0'], stdout=subprocess.DEVNULL)
        finally:
            server.shutdown()
            serving.join()
    return scope
