"""User-side launcher, embedded in the Trailcam CLI; never execute Trailcam as root."""
from contextlib import contextmanager, ExitStack
import hashlib
import http.client
import os
from pathlib import Path
import platform
import pwd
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
mode, expected_uid, *args = sys.argv[1:]
uid = int(os.environ.get('SUDO_UID', '0'))
if mode not in ('install', 'uninstall', 'door-add', 'door-remove', 'job-add', 'wallet-setup') or os.geteuid() != 0 or not uid or uid != int(expected_uid):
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
if mode != 'install':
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
        if mode == 'install':
            artifacts.append(('gateway', agw, 128 << 20))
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
    if mode == 'wallet-setup':
        addon = base / 'framework/addons/wallet'
        sys.exit(run(addon, 'install.sh', ['install']))
    (base / 'gateway').chmod(0o700)
    sys.exit(run(base / 'framework', native, ['install', '--gateway', str(base / 'gateway')]))
'''


def launch(mode, value=None):
    if mode in ('prepare', 'install'):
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
        if mode in ('prepare', 'install', 'wallet-setup'):
            cache = opened.enter_context(cache_dir(user.pw_dir, '.cache', 'trailcam', 'item17', revision))
            paths.append(prepare(cache, source))
        if mode in ('prepare', 'install'):
            cache = opened.enter_context(cache_dir(user.pw_dir, '.cache', 'trailcam', 'item17', 'agentgateway-v1.7.0'))
            paths.append(prepare(cache, GATEWAY))
        if mode in ('door-add', 'job-add'):
            document = opened.enter_context(open_artifact(Path(value)))
            if not 0 < os.fstat(document.fileno()).st_size <= 1 << 20:
                raise ValueError('door and job files must be nonempty and at most 1 MiB')
            return elevate(mode, revision, digest, (), document=document)
        if mode == 'prepare':
            print('Verified Item 17. No system changes. To install: trailcam item17 install')
            return 0
        if mode == 'door-remove':
            return elevate(mode, revision, digest, paths, value)
        return elevate(mode, revision, digest, paths)


def elevate(mode, revision, digest, paths, *args, document=None):
    if mode == 'install':
        print(f'Item 17 install (release {revision}, SHA-256 {digest}).', flush=True)
        print('Install adds dedicated service users, mint, gate, isolated agentgateway and the status reader. '
              'No upstreams or keys are enrolled.', flush=True)
    elif mode == 'uninstall':
        print('Uninstall reverses this native installation only; remove its classes and seals first.', flush=True)
    print('Review the plan before answering y/N.', flush=True)
    program = f'fw, agw = {digest!r}, {GATEWAY[2]!r}\n' + STAGE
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


if __name__ == '__main__':
    try:
        sys.exit(launch(*sys.argv[1:]))
    except (OSError, ValueError, http.client.HTTPException) as exc:
        sys.exit(f'Item 17: {ascii(str(exc))}')
