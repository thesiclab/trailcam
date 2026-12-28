"""User-side launcher, embedded in the Trailcam CLI; never execute Trailcam as root."""
from contextlib import contextmanager, ExitStack, suppress
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.request


def copy_and_hash(reader, target, limit):
    digest = hashlib.sha256()
    while block := reader.read(min(limit + 1, 1 << 20)):
        limit -= len(block)
        if limit < 0:
            raise ValueError('release artifact exceeds size limit')
        digest.update(block)
        if target is not None:
            target.write(block)
    return digest.hexdigest()


@contextmanager
def cache_dir(home, *parts):
    # Keep each directory pinned during descent. A concurrent rename cannot redirect a write.
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    with ExitStack() as stack:
        fd = os.open(home, flags)
        stack.callback(os.close, fd)
        for part in (*parts, None):
            st = os.fstat(fd)
            if st.st_uid != os.getuid() or st.st_mode & 0o022:
                raise ValueError('unsafe cache directory')
            if part is not None:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                fd = os.open(part, flags, dir_fd=fd)
                stack.callback(os.close, fd)
        yield Path(f'/proc/self/fd/{fd}')


def open_artifact(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise ValueError(f'expected a regular release artifact: {path}')
    return os.fdopen(fd, 'rb')


def prepare(cache, item, opener=None):
    name, url, expected, limit = item
    path = cache / name
    if os.path.lexists(path):
        with open_artifact(path) as src:
            if copy_and_hash(src, None, limit) == expected:
                return path
    if opener is None:
        # Only public release assets are fetched; do not load proxy credentials from the environment.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({})).open
    print(f'Preparing {name} from {url}', flush=True)
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as tmp:
        try:
            with opener(url, timeout=30) as src:
                if not src.geturl().startswith('https://') or copy_and_hash(src, tmp, limit) != expected:
                    raise ValueError(f'{name}: release SHA-256 mismatch or insecure redirect; not installed')
            tmp.flush()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    return path


# The elevated interpreter sees only fixed code, pins and a byte stream: it never opens
# a path in the invoking user's home. Preserve neither a writable cwd nor Python/tool env.
STAGE = '''
import hashlib, os, pwd, stat, subprocess, sys, tempfile
from pathlib import Path
os.umask(0o077)
os.chdir('/')
mode, expected_uid, *args = sys.argv[1:]
uid = int(os.environ.get('SUDO_UID', '0'))
if mode not in ('uninstall', 'door-add', 'door-remove', 'job-add', 'wallet-setup') or os.geteuid() != 0 or not uid or uid != int(expected_uid):
    sys.exit('invalid native install identity')
operator = pwd.getpwuid(uid).pw_name
if pwd.getpwnam(operator).pw_uid != uid:
    sys.exit('operator identity changed')
env = {'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'HOME':'/root', 'LC_ALL':'C'}
def run(base, entry, args):
    with open('/dev/tty', 'r+b', buffering=0) as tty:
        return subprocess.run([str(base / entry), *args, '--operator', operator],
                              cwd=base, stdin=tty, stdout=tty, stderr=tty, env=env, umask=0o022).returncode

installed = Path('/usr/local/lib/trailcam-fw')
native = 'tools/item17-native'
entry = installed / native
for path in (*reversed(entry.parents), entry):
    st = path.lstat()
    if st.st_uid != 0 or st.st_mode & 0o022 or not (stat.S_ISREG(st.st_mode) if path == entry else stat.S_ISDIR(st.st_mode)):
        sys.exit('untrusted installed native entry; install Item 17 or use the recorded root undo')
if mode == 'uninstall':
    sys.exit(run(installed, native, ['uninstall']))
if mode == 'door-remove':
    sys.exit(run(installed, native, ['door', 'remove', args[0]]))

with tempfile.TemporaryDirectory(prefix='trailcam-item17-', dir='/var/lib') as temp:
    base = Path(temp)
    if mode in ('door-add', 'job-add'):
        payload = base / ('door.json' if mode == 'door-add' else 'job.toml')
        artifacts = [(payload.name, None, 1 << 20)]
    else:
        artifacts = [('source.tar', fw, 32 << 20)]
    for name, digest, limit in artifacts:
        size = int.from_bytes(sys.stdin.buffer.read(8), 'big')
        if not 0 < size <= limit:
            sys.exit('invalid artifact size')
        h = hashlib.sha256()
        with (base / name).open('xb') as dst:
            while size:
                block = sys.stdin.buffer.read(min(size, 1 << 20))
                if not block: sys.exit('truncated artifact')
                if digest is not None: h.update(block)
                dst.write(block); size -= len(block)
        if digest is not None and h.hexdigest() != digest:
            sys.exit('staged release digest mismatch; nothing installed')
    if sys.stdin.buffer.read(1): sys.exit('unexpected trailing data')
    if mode in ('door-add', 'job-add'):
        sys.exit(run(installed, native, ['door' if mode == 'door-add' else 'klass', 'add', str(payload)]))
    subprocess.run(['/usr/bin/tar', '--no-same-owner', '--no-same-permissions', '-xf', str(base / 'source.tar'), '-C', temp], check=True, env=env, umask=0o022)
    addon = base / 'framework/addons/wallet'
    sys.exit(run(addon, 'install.sh', ['install']))
'''


def release_source():
    # RELEASE is embedded from Trailcam's package, never read from argv or cwd.
    revision, digest = RELEASE['revision'], RELEASE['sha256']
    return ('item17-native.tar', f'https://github.com/thesiclab/item17/releases/download/native-{revision}/item17-native.tar', digest, 32 << 20)


def launch(mode, value=None):
    if os.geteuid() == 0:
        raise ValueError('run as your own user, not as root')
    user = pwd.getpwuid(os.getuid())
    revision, digest = RELEASE['revision'], RELEASE['sha256']
    with open('/dev/tty', 'rb', buffering=0) as tty:
        if not os.isatty(tty.fileno()):
            raise ValueError('a controlling terminal is required')
    with ExitStack() as opened:
        paths = []
        if mode == 'wallet-setup':
            cache = opened.enter_context(cache_dir(user.pw_dir, '.cache', 'trailcam', 'item17', revision))
            paths.append(prepare(cache, release_source()))
        if mode in ('door-add', 'job-add'):
            document = opened.enter_context(open_artifact(Path(value)))
            if not 0 < os.fstat(document.fileno()).st_size <= 1 << 20:
                raise ValueError('door and job files must be nonempty and at most 1 MiB')
            return elevate(mode, revision, digest, (), document=document)
        if mode == 'door-remove':
            return elevate(mode, revision, digest, paths, value)
        return elevate(mode, revision, digest, paths)


def elevate(mode, revision, digest, paths, *args, document=None):
    if mode == 'uninstall':
        print('Uninstall reverses this native installation only; remove its classes and seals first.', flush=True)
    print('Review the plan before answering y/N.', flush=True)
    program = f'fw = {digest!r}\n' + STAGE
    cmd = ['/usr/bin/sudo', '--', '/usr/bin/python3', '-ISB', '-c', program, mode, str(os.getuid()), *args]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, cwd='/') as proc:
        try:
            with proc.stdin as stream:
                if document is not None:
                    size = os.fstat(document.fileno()).st_size
                    stream.write(size.to_bytes(8, 'big'))
                    shutil.copyfileobj(document, stream, 1 << 20)
                for path in paths:
                    with open_artifact(path) as src:
                        stream.write(os.fstat(src.fileno()).st_size.to_bytes(8, 'big'))
                        shutil.copyfileobj(src, stream, 1 << 20)
        except BrokenPipeError:
            pass  # Return the real sudo / installer failure below.
        return proc.wait()


# The YubiKey connector (Item 17's docs/approve.md): a user service on the computer the key is plugged into. No sudo.
CONNECTOR_MEMBER = 'framework/connector/trailcam_connector.py'
CONNECTOR_SERVICE = 'trailcam-connector.service'
CONNECTOR_UNIT = '''[Unit]
Description=Trailcam YubiKey connector (Item 17 desk touch with the key on this computer)

[Service]
ExecStart=/usr/bin/python3 -I %h/.local/lib/trailcam-connector/trailcam_connector.py
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
'''
# What the connector's own load_config accepts, checked here before anything is set up.
CONNECTOR_CONFIG = {
    'origin': ('https:// and the approval page\'s host name', r'https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+'),
    'name': ('lowercase letters, digits and dashes, at most 32', r'[a-z0-9][a-z0-9-]{0,31}'),
    'address': ('an IPv4 address', r'(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})(?:\.(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})){3}'),
}


def connector_source():
    """The connector from the pinned, verified release. Downloaded to a temporary folder, so nothing stays behind."""
    with tempfile.TemporaryDirectory() as temp:
        with open_artifact(prepare(Path(temp), release_source())) as src, tarfile.open(fileobj=src, mode='r:') as tar:
            try:
                member = tar.getmember(CONNECTOR_MEMBER)
            except KeyError:
                raise ValueError(f'the Item 17 release this Trailcam uses ({RELEASE["revision"][:12]}) has no YubiKey '
                                 'connector yet; nothing was changed') from None
            if not member.isfile() or member.size > 1 << 20:
                raise ValueError('unexpected connector in the release archive; nothing was changed')
            return tar.extractfile(member).read()


def confirm():
    # Unbuffered: Python cannot open a terminal for both reading and writing any other way.
    with open('/dev/tty', 'r+b', buffering=0) as tty:
        tty.write(b'Go ahead? [y/N] ')
        if tty.readline().strip().lower() in (b'y', b'yes'):
            return True
    print('Stopped. Nothing was changed.')
    return False


def systemctl_user(*args):
    return subprocess.run(['/usr/bin/systemctl', '--user', *args], cwd='/').returncode


def connector_undo(lib, config, unit, failed_setup=False):
    wants = unit.parent / 'default.target.wants'
    if os.path.lexists(unit):
        # After a failed setup systemd may not know the unit; that is fine unless the service runs.
        if systemctl_user('disable', '--now', CONNECTOR_SERVICE) and (
                not failed_setup or systemctl_user('is-active', '--quiet', CONNECTOR_SERVICE) == 0):
            raise ValueError(f'systemd could not stop {CONNECTOR_SERVICE}; nothing was deleted')
        unit.unlink()
        (wants / CONNECTOR_SERVICE).unlink(missing_ok=True)
        systemctl_user('daemon-reload')
    for folder in (lib, config):
        shutil.rmtree(folder, ignore_errors=True)
    # Setup may have made these. rmdir leaves any folder that holds something else.
    for folder in (wants, unit.parent, unit.parent.parent, config.parent, lib.parent, lib.parent.parent):
        with suppress(OSError):
            folder.rmdir()
    left = [str(p) for p in (lib, config, unit, wants / CONNECTOR_SERVICE) if os.path.lexists(p)]
    if left:
        raise ValueError(f'TEST failed: still present: {", ".join(left)}')


def connector(action, *values):
    if os.geteuid() == 0:
        raise ValueError('run as your own user, not as root')
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    lib = home / '.local/lib/trailcam-connector'
    config = home / '.config/trailcam-connector'
    unit = home / '.config/systemd/user' / CONNECTOR_SERVICE
    script = lib / 'trailcam_connector.py'
    program = ['/usr/bin/python3', '-I', str(script), '--config-dir', str(config)]

    def existing():
        return [str(p) for p in (lib, config, unit) if os.path.lexists(p)]

    present = existing()
    if action != 'setup':
        if not present:
            raise ValueError('the YubiKey connector is not set up on this computer')
        if action == 'check':
            return subprocess.run([*program, '--check'], cwd='/').returncode
        print(f'Remove the YubiKey connector: stop {CONNECTOR_SERVICE} and delete {", ".join(present)}. '
              'This deletes its signing key; a new setup must be enrolled again.', flush=True)
        if not confirm():
            return 1
        connector_undo(lib, config, unit)
        print('TEST passed: the connector is removed from this computer. On the approval host, as root, with the name '
              'you gave it:\n  python3 -I /usr/local/lib/trailcam-fw/adapt/approve_connector.py --remove NAME\n'
              'If Item 17 there uses another prefix, put it in place of trailcam in trailcam-fw.')
        return 0

    settings = dict(zip(CONNECTOR_CONFIG, values))
    for key, value in settings.items():
        rule, pattern = CONNECTOR_CONFIG[key]
        if not re.fullmatch(pattern, value):
            raise ValueError(f'{value} is not a valid {key} ({rule}); nothing was changed')
    if present:
        raise ValueError(f'already set up ({", ".join(present)}); run trailcam item17 connector remove first')
    source = connector_source()
    for tool in ('fido2-token', 'fido2-assert', 'openssl', 'systemctl'):
        if not os.access(f'/usr/bin/{tool}', os.X_OK):
            raise ValueError(f'/usr/bin/{tool} is missing (install fido2-tools and openssl); nothing was changed')
    print(f'Set up the YubiKey connector {settings["name"]} for {settings["origin"]}:\n'
          f'  {script}, from Item 17 release {RELEASE["revision"][:12]}\n'
          f'  {config}, its settings and a new signing key\n'
          f'  {unit}, a user service, enabled and started\n'
          'Undo: trailcam item17 connector remove', flush=True)
    if not confirm():
        return 1
    # Again: another setup may have finished during the question, and the undo below would delete it.
    if present := existing():
        raise ValueError(f'already set up during the question ({", ".join(present)}); this setup changed nothing')
    try:
        lib.mkdir(parents=True, mode=0o700)
        script.write_bytes(source)
        config.mkdir(parents=True, mode=0o700)
        (config / 'config.json').write_text(json.dumps({'v': 1, **settings}) + '\n')
        keygen = subprocess.run([*program, '--keygen'], cwd='/', stdout=subprocess.PIPE, text=True)
        if keygen.returncode:
            raise ValueError('the connector could not make its key; everything was taken back')
        enrolment, fingerprint = keygen.stdout.splitlines()
        unit.parent.mkdir(parents=True, exist_ok=True)
        unit.write_text(CONNECTOR_UNIT)
        if systemctl_user('daemon-reload') or systemctl_user('enable', '--now', CONNECTOR_SERVICE) \
                or systemctl_user('is-active', '--quiet', CONNECTOR_SERVICE):
            raise ValueError(f'TEST failed: {CONNECTOR_SERVICE} is not running; everything was taken back')
    except BaseException:
        connector_undo(lib, config, unit, failed_setup=True)
        raise
    print(f'''TEST passed: {CONNECTOR_SERVICE} runs. Now on the approval host, as root:
1. In /etc/trailcam/site.toml, under [approve], add this computer with its private IPv4 address in place of ADDRESS:
  operator_devices = {{ {settings["name"]} = "ADDRESS" }}
   If the list is already there, keep its entries and add this one after a comma. A malformed list shuts out every
   device. Then restart the approval page. Until the restart, the check is refused:
  systemctl restart trailcam-approve-web.service
2. Enrol this connector. Answer y only if it shows this {fingerprint}:
  python3 -I /usr/local/lib/trailcam-fw/adapt/approve_connector.py --enrol {enrolment}
If Item 17 there uses another prefix, put it in place of trailcam in /etc/trailcam, trailcam-approve-web and trailcam-fw.
Then, on this computer: trailcam item17 connector check''')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(connector(*sys.argv[2:]) if sys.argv[1] == 'connector' else launch(*sys.argv[1:]))
    except (OSError, ValueError, http.client.HTTPException) as exc:
        sys.exit(f'Item 17: {ascii(str(exc))}')
