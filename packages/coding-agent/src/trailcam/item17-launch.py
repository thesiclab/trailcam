"""User-side launcher, embedded in the Trailcam CLI; never execute Trailcam as root."""
from contextlib import contextmanager, ExitStack
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request


GATEWAY = ('agentgateway-linux-amd64',
           'https://github.com/agentgateway/agentgateway/releases/download/v1.7.0/agentgateway-linux-amd64',
           '1b2fc01a2de29ca113bbb6258b5cae7b1eb3c724071c09d687a449132f2f42f8', 128 << 20)


def supported():
    if (sys.platform != 'linux' or platform.machine() != 'x86_64' or
            not Path('/run/systemd/system').is_dir() or Path('/proc/1/comm').read_text().strip() != 'systemd'):
        raise ValueError('requires Linux x64 with systemd running as PID 1; Trailcam can run without Item 17')
    if tuple(map(int, platform.release().split('.')[:2])) < (6, 5) or not Path('/sys/fs/cgroup/cgroup.controllers').exists():
        raise ValueError('requires Linux kernel 6.5+ and cgroup v2')
    version = subprocess.check_output(['/usr/bin/systemctl', '--version'], text=True).split()[1]
    if int(version) < 255:
        raise ValueError('requires systemd 255 or later')
    for name in ('nft', 'systemd-creds', 'systemd-sysusers', 'setpriv', 'runuser'):
        if not shutil.which(name, path='/usr/sbin:/usr/bin:/sbin:/bin'):
            raise ValueError(f'required system tool is missing: {name}')
    if sys.version_info < (3, 11) or subprocess.run(
            ['/usr/bin/python3', '-IB', '-c', 'import cryptography, jwt, tomllib'],
            cwd='/', stderr=subprocess.DEVNULL).returncode:
        raise ValueError('requires system Python 3.11+ with cryptography and PyJWT')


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
mode, operator = sys.argv[1:]
if mode not in ('install', 'uninstall') or os.geteuid() != 0:
    sys.exit('invalid native install identity')
try:
    if not pwd.getpwnam(operator).pw_uid:
        sys.exit('the operator must not be root')
except KeyError:
    sys.exit(f'no such operator: {operator}')
env = {'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'HOME':'/root', 'LC_ALL':'C'}
def framework(base, args):
    with open('/dev/tty', 'r+b', buffering=0) as tty:
        return subprocess.run([str(base / 'tools/item17-native'), mode, '--operator', operator, *args],
                              cwd=base, stdin=tty, stdout=tty, stderr=tty, env=env, umask=0o022).returncode
if mode == 'uninstall':
    base = Path('/usr/local/lib/trailcam-fw')
    entry = base / 'tools/item17-native'
    for path in (*reversed(entry.parents), entry):
        st = path.lstat()
        if st.st_uid != 0 or st.st_mode & 0o022 or not (stat.S_ISREG(st.st_mode) if path == entry else stat.S_ISDIR(st.st_mode)):
            sys.exit('untrusted installed native entry; use the recorded root undo instead')
    sys.exit(framework(base, []))
with tempfile.TemporaryDirectory(prefix='trailcam-item17-', dir='/var/lib') as temp:
    base = Path(temp)
    for name, digest, limit in [('source.tar', fw, 32 << 20), ('gateway', agw, 128 << 20)]:
        size = int.from_bytes(sys.stdin.buffer.read(8), 'big')
        if not 0 < size <= limit:
            sys.exit('invalid artifact size')
        h = hashlib.sha256()
        with (base / name).open('xb') as dst:
            while size:
                block = sys.stdin.buffer.read(min(size, 1 << 20))
                if not block: sys.exit('truncated artifact')
                h.update(block); dst.write(block); size -= len(block)
        if h.hexdigest() != digest:
            sys.exit('staged release digest mismatch; nothing installed')
    if sys.stdin.buffer.read(1): sys.exit('unexpected trailing data')
    subprocess.run(['/usr/bin/tar', '--no-same-owner', '--no-same-permissions', '-xf', str(base / 'source.tar'), '-C', temp], check=True, env=env, umask=0o022)
    (base / 'gateway').chmod(0o700)
    sys.exit(framework(base / 'framework', ['--gateway', str(base / 'gateway')]))
'''


def launch(mode, *args):
    if mode not in ('prepare', 'install', 'uninstall') or not (
            args == () or (mode != 'prepare' and len(args) == 2 and args[0] == '--operator')):
        raise ValueError('usage: trailcam item17 prepare|install|uninstall [--operator USER]')
    if mode != 'uninstall':
        supported()
    if os.geteuid() == 0:
        raise ValueError('run as your own user, not as root')
    user = pwd.getpwuid(os.getuid())
    # RELEASE is embedded from Trailcam's package, never read from argv or cwd.
    revision, digest = RELEASE['revision'], RELEASE['sha256']
    source = ('item17-native.tar', f'https://github.com/thesiclab/item17/releases/download/native-{revision}/item17-native.tar', digest, 32 << 20)
    if mode != 'prepare':
        with open('/dev/tty', 'rb', buffering=0) as tty:
            if not os.isatty(tty.fileno()):
                raise ValueError('a controlling terminal is required')
    with ExitStack() as opened:
        paths = []
        if mode != 'uninstall':
            for key, item in ((revision, source), ('agentgateway-v1.7.0', GATEWAY)):
                cache = opened.enter_context(cache_dir(user.pw_dir, '.cache', 'trailcam', 'item17', key))
                paths.append(prepare(cache, item))
        if mode == 'prepare':
            print('Verified Item 17. No system changes. To install: trailcam item17 install')
            return 0
        # The operator the pipe serves: named by setup (--operator agent), otherwise the invoking user.
        return elevate(mode, revision, digest, paths, args[1] if args else user.pw_name)


def elevate(mode, revision, digest, paths, operator):
    print(f'Item 17 install (release {revision}, SHA-256 {digest}).' if mode == 'install' else
          'Item 17 uninstall (using the installed, root-owned tool).', flush=True)
    print('Install adds dedicated service users, mint, gate, isolated agentgateway and the status reader. '
          'No upstreams or keys are enrolled.' if mode == 'install' else
          'Uninstall reverses this native installation only; remove its classes and seals first.', flush=True)
    print('The reviewed root installer will show paths and units, ask y/N, save undo, then run TEST.', flush=True)
    program = f'fw, agw = {digest!r}, {GATEWAY[2]!r}\n' + STAGE
    cmd = ['/usr/bin/sudo', '--', '/usr/bin/python3', '-ISB', '-c', program, mode, operator]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, cwd='/') as proc:
        try:
            with proc.stdin as stream:
                for path in paths:
                    with open_artifact(path) as src:
                        stream.write(os.fstat(src.fileno()).st_size.to_bytes(8, 'big'))
                        shutil.copyfileobj(src, stream, 1 << 20)
        except BrokenPipeError:
            pass  # Return the real sudo / installer failure below.
        return proc.wait()


# Doors (the framework's docs/doors.md): the installed root-owned tool runs door add|remove|doctor and seal, which
# build every door the same way (mint -> gate -> agentgateway). A door file is read here, as the user, and streamed to
# root on stdin; the key is read by root at a hidden prompt on the terminal, never here.
DOOR_STAGE = '''
import os, stat, subprocess, sys
from pathlib import Path
os.umask(0o077)
os.chdir('/')
args = sys.argv[1:]
if os.geteuid() != 0:
    sys.exit('invalid door identity')
base = Path('/usr/local/lib/trailcam-fw')
entry = base / 'tools/item17-native'
for path in (*reversed(entry.parents), entry):
    st = path.lstat()
    if st.st_uid != 0 or st.st_mode & 0o022 or not (stat.S_ISREG(st.st_mode) if path == entry else stat.S_ISDIR(st.st_mode)):
        sys.exit('untrusted installed native entry; is Item 17 installed? (trailcam item17 install)')
env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LC_ALL': 'C'}
with open('/dev/tty', 'r+b', buffering=0) as tty:
    if args[:3] == ['door', 'add', '-']:
        data = sys.stdin.buffer.read(65537)
        if len(data) > 65536:
            sys.exit('door file over 64 KiB')
        run = subprocess.run([str(entry), *args], cwd=base, input=data, stdout=tty, stderr=tty, env=env, umask=0o022)
    else:
        run = subprocess.run([str(entry), *args], cwd=base, stdin=tty, stdout=tty, stderr=tty, env=env, umask=0o022)
sys.exit(run.returncode)
'''

DOOR_USAGE = ('usage: trailcam door add FILE | door remove NAME | door doctor\n'
              '       trailcam seal NAME --for HOST --test /READ/PATH [--header NAME]')
NAME = re.compile(r'^[a-z][a-z0-9-]{0,30}$')


def door_args(args):
    """The root tool's arguments for `trailcam door ...` / `trailcam seal ...`, and the door file's bytes for add."""
    if args[:2] == ['door', 'add'] and len(args) == 3:
        with open_artifact(args[2]) as src:
            data = src.read(65537)
        if len(data) > 65536:
            raise ValueError('door file over 64 KiB')
        return ['door', 'add', '-'], data
    if args[:2] == ['door', 'remove'] and len(args) == 3 and NAME.fullmatch(args[2]):
        return args, None
    if args == ['door', 'doctor']:
        return args, None
    if args[:1] == ['seal'] and len(args) in (6, 8) and NAME.fullmatch(args[1]) and args[2] == '--for' \
            and args[4] == '--test' and (len(args) == 6 or args[6] == '--header') \
            and all(re.fullmatch(r'[A-Za-z0-9._:/?=&%-]{1,256}', a) for a in args[3:]):
        return args, None
    raise ValueError(DOOR_USAGE)


def door(args):
    root_args, data = door_args(list(args))
    if os.geteuid() == 0:
        raise ValueError('run as your own user, not as root')
    with open('/dev/tty', 'rb', buffering=0) as tty:
        if not os.isatty(tty.fileno()):
            raise ValueError('a controlling terminal is required')
    cmd = ['/usr/bin/sudo', '--', '/usr/bin/python3', '-ISB', '-c', DOOR_STAGE, *root_args]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE if data is not None else None, cwd='/') as proc:
        if data is not None:
            try:
                with proc.stdin as stream:
                    stream.write(data)
            except BrokenPipeError:
                pass  # Return the real sudo / tool failure below.
        return proc.wait()


# The YubiKey connector (the framework's docs/approve.md, The YubiKey connector): on the computer the desk key is
# plugged into, a user service signs the approval host's desk touches. No sudo: it is this user's own files and unit.
CONNECTOR_MEMBER = 'framework/connector/trailcam_connector.py'
CONNECTOR_USAGE = ('usage: trailcam item17 connector setup https://RP_ID NAME [ADDRESS] | connector check | '
                   'connector remove')
CONNECTOR_UNIT = '''[Unit]
Description=Trailcam YubiKey connector (Item 17 desk touch with the key on this computer)

[Service]
ExecStart=/usr/bin/python3 -I %h/.local/lib/trailcam-connector/trailcam_connector.py
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
'''


def connector_paths(home):
    home = Path(home)
    return {'script': home / '.local/lib/trailcam-connector/trailcam_connector.py',
            'config': home / '.config/trailcam-connector',
            'unit': home / '.config/systemd/user/trailcam-connector.service'}


def connector_source(home):
    """The connector from the pinned, verified framework release (the same bytes the approval host installs)."""
    import tarfile
    revision, digest = RELEASE['revision'], RELEASE['sha256']
    item = ('item17-native.tar', f'https://github.com/thesiclab/item17/releases/download/native-{revision}/item17-native.tar',
            digest, 32 << 20)
    with cache_dir(home, '.cache', 'trailcam', 'item17', revision) as cache:
        with open_artifact(prepare(cache, item)) as src, tarfile.open(fileobj=src, mode='r:') as tar:
            try:
                member = tar.getmember(CONNECTOR_MEMBER)
            except KeyError:
                raise ValueError('this Trailcam release pins an Item 17 without the YubiKey connector') from None
            if not member.isfile() or member.size > 1 << 20:
                raise ValueError('unexpected connector in the release archive')
            return tar.extractfile(member).read()


def systemctl_user(*args):
    return subprocess.run(['/usr/bin/systemctl', '--user', *args], cwd='/').returncode


def confirm():
    with open('/dev/tty', 'r+') as tty:
        tty.write('Go ahead? [y/N] ')
        tty.flush()
        if tty.readline().strip() != 'y':
            print('Stopped. Nothing was changed.')
            return False
    return True


def connector_remove(paths, ask=True):
    print(f'Remove the YubiKey connector: stop trailcam-connector.service, delete {paths["unit"]}, '
          f'{paths["script"].parent} and {paths["config"]} (its key; enrol again after a new setup).', flush=True)
    if ask and not confirm():
        return 1
    if paths['unit'].exists():
        systemctl_user('disable', '--now', 'trailcam-connector.service')
        paths['unit'].unlink()
        systemctl_user('daemon-reload')
    shutil.rmtree(paths['script'].parent, ignore_errors=True)
    shutil.rmtree(paths['config'], ignore_errors=True)
    left = [str(p) for p in paths.values() if os.path.lexists(p)]
    if left:
        raise ValueError(f'TEST failed: still present: {", ".join(left)}')
    print('TEST passed: the connector is removed. On the approval host: approve_connector.py --remove NAME')
    return 0


def connector(args):
    if os.geteuid() == 0:
        raise ValueError('run as your own user, not as root')
    home = pwd.getpwuid(os.getuid()).pw_dir
    paths = connector_paths(home)
    if args == ['remove']:
        return connector_remove(paths)
    if args == ['check']:
        return subprocess.run(['/usr/bin/python3', '-I', str(paths['script']), '--check'], cwd='/').returncode
    if not (args[:1] == ['setup'] and len(args) in (3, 4)
            and re.fullmatch(r'https://[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?', args[1]) and '.' in args[1][8:]
            and re.fullmatch(r'[a-z0-9][a-z0-9-]{0,31}', args[2])
            and (len(args) == 3 or re.fullmatch(r'(?:\d{1,3}\.){3}\d{1,3}', args[3]))):
        raise ValueError(CONNECTOR_USAGE)
    for tool in ('/usr/bin/fido2-token', '/usr/bin/fido2-assert', '/usr/bin/openssl', '/usr/bin/systemctl'):
        if not os.access(tool, os.X_OK):
            raise ValueError(f'required tool is missing: {tool} (fido2-tools, openssl, systemd)')
    present = [str(p) for p in paths.values() if os.path.lexists(p)]
    if present:
        raise ValueError(f'already set up ({", ".join(present)}); trailcam item17 connector remove first')
    source = connector_source(home)
    config = {'v': 1, 'origin': args[1], 'name': args[2], **({'address': args[3]} if len(args) == 4 else {})}
    print(f'Set up the YubiKey connector "{args[2]}" for {args[1]}:', flush=True)
    print(f'  {paths["script"]} (from the pinned Item 17 release {RELEASE["revision"][:12]})')
    print(f'  {paths["config"]}/config.json and a new key.pem (0600), the connector\'s own signing key')
    print(f'  {paths["unit"]}, enabled and started (a systemd user service)')
    print('  Undo: trailcam item17 connector remove', flush=True)
    if not confirm():
        return 1
    try:
        paths['script'].parent.mkdir(parents=True, mode=0o700)
        paths['script'].write_bytes(source)
        paths['config'].mkdir(parents=True, mode=0o700)
        (paths['config'] / 'config.json').write_text(json.dumps(config) + '\n')
        if subprocess.run(['/usr/bin/python3', '-I', str(paths['script']), '--keygen'], cwd='/').returncode:
            raise ValueError('the connector could not make its key')
        paths['unit'].parent.mkdir(parents=True, exist_ok=True)
        paths['unit'].write_text(CONNECTOR_UNIT)
        if systemctl_user('daemon-reload') or systemctl_user('enable', '--now', 'trailcam-connector.service') \
                or systemctl_user('is-active', '--quiet', 'trailcam-connector.service'):
            raise ValueError('TEST failed: trailcam-connector.service is not running')
    except BaseException:
        connector_remove(paths, ask=False)
        raise
    print('TEST passed: trailcam-connector.service runs. On the approval host, as root, enrol the line above after '
          'comparing the fingerprint:\n  python3 -I /usr/local/lib/trailcam-fw/adapt/approve_connector.py --enrol '
          '<the line>\nThen add this computer to [approve] operator_devices and run: trailcam item17 connector check')
    return 0


if __name__ == '__main__':
    try:
        if sys.argv[1:2] in (['door'], ['seal']):
            sys.exit(door(sys.argv[1:]))
        if sys.argv[1:2] == ['connector']:
            sys.exit(connector(sys.argv[2:]))
        sys.exit(launch(*sys.argv[1:]))
    except (OSError, ValueError, http.client.HTTPException) as exc:
        sys.exit(f'Item 17: {ascii(str(exc))}')
