"""Install release archives offline, preserving an edited 3.7 store and pending native work."""
import argparse
import base64
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys

GUARD = Path(__file__).resolve().parents[2] / 'packages/coding-agent/test/trailcam/fixtures/confine-installed-pair.py'
PACKAGE = '@thesiclab/essence'
VERSION = '5.0.0'


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def legacy_files(prepare):
    # Run these fixture edits under the same filesystem guard as the candidate.
    home = Path.home()
    state = home / '.trailcam'
    portrait = state / 'essence/portrait.md'
    note = state / 'essence/sketchbook/current.md'
    script = state / 'scripts/note'
    hooks = state / 'essence-hooks.json'
    if prepare:
        for p, extra in ((portrait, 'Private legacy edit.'), (note, 'Private legacy note.'),
                         (script, '# Local edit, do not replace.')):
            with p.open('a') as out:
                out.write('\n' + extra + '\n')
        config = json.loads(hooks.read_bytes())
        config['hooks']['Stop'] = []
        hooks.write_text(json.dumps(config))
    print(json.dumps({str(p.relative_to(home)): hashlib.sha256(p.read_bytes()).hexdigest()
                      for p in (portrait, note, script, hooks)}))


def install_pair(cli, engine, legacy, cache, destination, sha256, candidate_registry, handles):
    require(sys.platform == 'linux' and os.geteuid() != 0, 'use a disposable, unprivileged Linux runner')
    require({line.split(':')[0].strip() for line in Path('/proc/net/dev').read_text().splitlines()[2:]} == {'lo'},
            'refusing to run outside a private loopback network')
    for artifact, expected in zip((cli, engine, legacy), sha256, strict=True):
        with artifact.open('rb') as stream:
            require(hashlib.file_digest(stream, 'sha256').hexdigest() == expected,
                    f'archive differs from authenticated input: {artifact.name}')
    # Never operate on an existing installation or reuse the operator's HOME.
    destination.mkdir(mode=0o700)
    prefix, old_prefix, home, temp = (destination / name for name in ('prefix', 'legacy-prefix', 'home', 'tmp'))
    for path in (prefix, old_prefix, home, temp):
        path.mkdir(mode=0o700)
    roots = {}
    for path in (home, temp, prefix, old_prefix, cache):
        fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        handles.callback(os.close, fd)
        st = os.fstat(fd)
        roots[path] = f'{st.st_dev}:{st.st_ino}'
    # npm must never read config from the home edited by a candidate.
    npmrc = destination / 'empty.npmrc'
    npmrc.touch(mode=0o400, exist_ok=False)
    npm, node, bun = (shutil.which(tool) for tool in ('npm', 'node', 'bun'))
    require(npm and node and bun, 'npm, Node and Bun are required')
    node, bun, npm = map(lambda p: Path(p).resolve(), (node, bun, npm))
    # Pin PATH lookup to the already selected executables; npm is invoked with this Node.
    env = {'HOME': str(home), 'TMPDIR': str(temp), 'CI': '1', 'NO_COLOR': '1',
           'OPENSSL_CONF': os.devnull,
           'PATH': os.pathsep.join((str(Path(node).parent), str(Path(bun).parent), os.defpath)),
           'XDG_CONFIG_HOME': str(home / 'config'), 'XDG_CACHE_HOME': str(home / 'cache'),
           'XDG_STATE_HOME': str(home / 'state'), 'XDG_DATA_HOME': str(home / 'data'),
           'npm_config_userconfig': str(npmrc), 'npm_config_globalconfig': os.devnull,
           'npm_config_update_notifier': 'false', 'npm_config_logs_max': '0'}

    def run(command, *, installer=False, **options):
        reads = [sys.executable, bun, node]
        writes = [home, temp]
        if installer:
            reads.extend([npm.parents[1], npmrc, cli, engine, legacy])
            writes.extend([prefix, old_prefix, cache])
        else:
            # Historical install.sh invokes python3 -I (without -S). Ubuntu's
            # standard sitecustomize imports this hook; do not expose dist-packages.
            if command[0] == '/bin/bash':
                reads.append('/usr/lib/python3/dist-packages/apport_python_hook.py')
            reads.extend([prefix, old_prefix, Path(__file__), '/usr/bin/dirname', '/usr/bin/date'])
        guard = [sys.executable, '-IBS', GUARD]
        for path in writes:
            guard.extend(['--write-id', str(path), roots[path]])
        for path in reads:
            guard.extend(['--read', str(path)])
        return subprocess.run([*guard, '--', *command], cwd=destination, env=env, check=True, timeout=90, **options)

    scope = []
    if candidate_registry:
        seed = runpy.run_path(str(Path(__file__).with_name('essence-candidate-cache.py')))['seed']
        def warm(command, **options):
            return run([node, *command], installer=True, **options)
        scope.append(seed(engine, VERSION, npm, cache, warm))

    def packages(command, *archives, target=prefix):
        # cache is a separately prepared registry cache, never an implicit network fallback.
        run([node, npm, command, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
             '--include=optional', '--registry=https://registry.npmjs.org', *scope, '--cache', cache,
             '--prefix', target, *archives], installer=True, stdout=sys.stderr)

    modules = prefix / 'node_modules'
    companion = modules / '@thesiclab/essence'
    entry = companion / 'scripts/essence-protocol.py'
    binary = modules / '.bin/trailcam'

    packages('install', legacy, target=old_prefix)
    old = old_prefix / 'node_modules' / PACKAGE
    require(json.loads((old / 'package.json').read_bytes())['version'] == '3.7.0', 'expected historical companion')
    run(['/bin/bash', old / 'install.sh', '--harness', 'trailcam', '--bundled-adapter'], stdout=sys.stderr)
    def legacy_hashes(action):
        checked = run([sys.executable, '-IBS', Path(__file__).resolve(), action], capture_output=True)
        return json.loads(checked.stdout)
    before = legacy_hashes('--seed-legacy')
    receipt = destination / 'legacy-receipt.json'
    receipt.write_text(json.dumps({'home': str(home), 'sha256': before}))

    # Only the CLI is requested: npm must independently resolve its exact optional pin.
    packages('install', cli)
    lock = json.loads((prefix / 'package-lock.json').read_bytes())['packages']
    resolved = lock['node_modules/' + PACKAGE]
    with engine.open('rb') as stream:
        sri = 'sha512-' + base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
    require(resolved.get('optional') is True and resolved.get('version') == VERSION and resolved.get('integrity') == sri,
            'npm did not resolve the authenticated optional companion archive')
    bundle = modules / '@thesiclab/trailcam'
    manifest = json.loads((bundle / 'package.json').read_bytes())
    version = json.loads((companion / 'package.json').read_bytes())['version']
    require(manifest['optionalDependencies'][PACKAGE] == version == VERSION, 'optional pin differs from packed engine')
    require((bundle / 'ESSENCE-THIRD-PARTY-NOTICES.txt').is_file(), 'MIT adapter notice missing')
    require(not (bundle / 'scripts/essence-protocol.py').exists(), 'engine belongs in its own package')
    root = home / 'native'

    def call(op, **args):
        if op != 'describe':
            args['path'] = str(root)
        q = json.dumps({'v': 1, 'op': op, 'id': 'upgrade', 'args': args})
        r = json.loads(run([sys.executable, '-I', '-S', entry], input=q, text=True, capture_output=True).stdout)
        require(r.get('ok') is True and r.get('id') == 'upgrade', 'packed operation failed: ' + op)
        return r['result']

    require(call('describe')['packageVersion'] == version, 'installed protocol version mismatch')
    call('store.create', scope='personal')
    # The page the contract's example learns into.
    call('browse.create', kind='landscape', slug='orchard', title='Orchard', triggers=['pear'])
    fixture = json.loads((companion / 'contracts/v1/synthesis.json').read_bytes())
    args = dict(fixture['fixtures'][0]['request']['args'])
    args.pop('path')
    preparation = call('proposal.prepare', **args)
    args.pop('messages')
    output = fixture['modelOutput']
    prompt = json.loads(preparation['prompt'])
    output['requestHash'] = prompt['requestHash']
    output['edits'][0]['baseHash'] = prompt['targets'][0]['baseHash']
    pending = call('proposal.record', **args, snapshotId=preparation['snapshotId'], output=json.dumps(output))
    rules = call('check.list')
    first = rules['rules'][0]['id']
    switch = call('check.set', id=first, enabled=True, baseHash=rules['baseHash'])
    call('check.set', id=first, enabled=False, baseHash=switch['baseHash'])
    packages('ci')
    run([binary, '--help'], stdout=subprocess.DEVNULL)
    require(legacy_hashes('--hash-legacy') == before, 'legacy edits changed')
    require(call('proposal.review', proposalId=pending['proposalId'])['status'] == 'pending', 'pending edit lost')
    require(not next(rule['enabled'] for rule in call('check.list')['rules'] if rule['id'] == first), 'rule re-enabled')
    require(not (home / '.claude').exists(), 'unexpected Claude state')
    print(json.dumps({'TEST_TRAILCAM_BIN': str(binary), 'TEST_ESSENCE_ENTRY': str(entry),
                      'TEST_ESSENCE_LEGACY_RECEIPT': str(receipt)}))


if __name__ == '__main__':
    if sys.argv[1:] in (['--seed-legacy'], ['--hash-legacy']):
        legacy_files(sys.argv[1] == '--seed-legacy')
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('cli', 'engine', 'legacy', 'cache', 'destination'):
        parser.add_argument(name, type=lambda p: Path(p).resolve())
    parser.add_argument('--sha256', nargs=3, required=True, metavar=('CLI', 'NATIVE', 'LEGACY'),
                        help='independently verified SHA-256 digests, in archive argument order')
    parser.add_argument('--candidate-registry', action='store_true',
                        help='test an unpublished companion against a local packument; never registry release evidence')
    with ExitStack() as handles:
        install_pair(**vars(parser.parse_args()), handles=handles)
