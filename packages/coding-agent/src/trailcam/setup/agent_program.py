"""Privileged Trailcam agent program bundle, with an offline simulation."""
import argparse
import errno
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python3 -I leaves the script dir off sys.path
from libexec import program_files as files  # noqa: E402
from users_workspace import AGENT, ENV, ERRORS, Host, TRAILCAM, UNDO, WORK, WORKSPACE  # noqa: E402
from users_workspace import Bundle as UsersWorkspace  # noqa: E402


PREFIX = 'agent-program-'
SOURCE = Path(__file__).resolve().parent / 'libexec'
SUDOERS = '/etc/sudoers.d/trailcam'
LIBEXEC_FILES = ('agent-session', 'update', 'program_files.py')
SITE = files.EXTENSION + '/site.json'
MANIFEST = files.PACKAGE_DIR + '/package.json'
INSTALL = files.BUN_HOME + '/install'
OWNED_FILES = (SUDOERS, *(f'{files.LIBEXEC}/{name}' for name in LIBEXEC_FILES), files.CONFIG)
CREATABLE_DIRS = ('/etc/sudoers.d', files.LIBEXEC, '/usr/local/libexec', '/etc/trailcam', files.BIN, files.BUN_HOME)


def config_for(human):
    return {
        'v': 1, 'human': human, 'agent': AGENT, 'workspace': WORKSPACE,
        'program': files.PROGRAM, 'extension': files.EXTENSION, 'operatorShell': files.OPERATOR_SHELL,
        'site': {
            'approvalOrigin': 'https://approve.trailcam.sh',
            'approvalSocket': '/run/trailcam-approve/approve.sock',
            'sasStatus': '/run/trailcam-credential-status/status.sock',
            'windowShortcut': 'ctrl+alt+w', 'cancelShortcut': 'ctrl+alt+x',
            'access': {
                'file': '/home/agent/.trailcam/agent/access.md',
                'tiers': '/etc/trailcam/approve/tiers.json',
                'window': '/var/lib/trailcam-approve/gate/window.json',
                'lockup': '/var/lib/trailcam-approve/gate/lockup.json',
                'doors': '/etc/trailcam/doors',
                'doorTool': files.FW + '/tools/item17-door',
            },
            'guard': ['/usr/bin/python3', '-ISB', files.FW + '/hooks/session_gate.py'],
        },
    }


class Bundle:
    def __init__(self, host, human, version, bun):
        self.host = host
        self.human = human
        self.version = version
        self.bun = bun
        self.lock = UsersWorkspace(host, human).lock
        self.record = self.journal = None

    def load(self, undo_id=None):
        self.record = self.journal = None
        records = list(self.host.path(UNDO).glob(f'{PREFIX}*.json'))
        if len(records) > 1:
            raise ValueError('multiple agent program undo records; resolve them before continuing')
        if not records:
            if undo_id is not None:
                raise ValueError('agent program undo ID not found')
            return
        self.journal, = records
        if undo_id is not None and self.journal.name != f'{PREFIX}{undo_id}.json':
            raise ValueError('agent program undo ID not found')
        path = self.host.path(f'{UNDO}/{self.journal.name}')
        if not self.file_ok(f'{UNDO}/{path.name}', 'root', 0o600):
            raise ValueError(f'untrusted undo record: {path}')
        self.record = json.loads(path.read_text())
        if self.record['human'] != self.human:
            raise ValueError(f"this bundle belongs to --human {self.record['human']}")

    def preflight(self):
        h = self.host
        human = h.user(self.human)
        if self.human in (TRAILCAM, AGENT) or human is None or human.pw_uid == 0 or human.pw_gid == 0:
            raise ValueError('--human must name an existing non-root user other than agent or trailcam')
        trailcam, agent, program = h.user(TRAILCAM), h.user(AGENT), h.group(TRAILCAM)
        if (not trailcam or not agent or not program or not h.group(WORK) or
                not h.directory_ok(files.HOME, TRAILCAM, WORK, 0o750) or
                not h.directory_ok(WORKSPACE, TRAILCAM, WORK, 0o2770)):
            raise ValueError('users/workspace bundle is required (trailcam, agent, trailcam-work and workspace)')
        if trailcam.pw_uid == 0 or agent.pw_uid == 0 or trailcam.pw_gid != program.gr_gid:
            raise ValueError('unexpected trailcam or agent account IDs')
        for name in (files.BUN_HOME, files.BIN):
            if h.path(name).exists() and not h.directory_ok(name, TRAILCAM, TRAILCAM, 0o755):
                raise ValueError(f'untrusted installation directory: {name}')
        self.check_system_dirs()
        if self.record is None:
            for name in (*OWNED_FILES, files.BUN, files.PROGRAM, INSTALL):
                if h.path(name).exists():
                    raise ValueError(f'{name} already exists and was not created by this bundle')

    def check_system_dirs(self):
        h = self.host
        root_dirs = dict.fromkeys(str(parent) for name in OWNED_FILES for parent in Path(name).parents)
        for name in root_dirs:
            path = h.path(name)
            if path.exists():
                st = path.stat()
                if not stat.S_ISDIR(st.st_mode) or st.st_mode & 0o022 or (not h.simulate and st.st_uid != 0):
                    raise ValueError(f'untrusted system directory: {name}')

    def file_ok(self, name, owner, mode):
        h = self.host
        try:
            st = h.path(name).lstat()
        except FileNotFoundError:
            return False
        ids = h.owners().get(name) if h.simulate else [st.st_uid, st.st_gid]
        return (ids == [h.user(owner).pw_uid, h.group(owner).gr_gid] and stat.S_ISREG(st.st_mode)
                and stat.S_IMODE(st.st_mode) == mode)

    def metadata(self, name, owner):
        h = self.host
        h.command('chown', f'{owner}:{owner}', name)
        owners = h.owners()
        owners[name] = [h.user(owner).pw_uid, h.group(owner).gr_gid]
        h.put('/.simulate/owners.json', json.dumps(owners))

    def directory(self, name, owner):
        h = self.host
        h.directory(name, owner, owner, 0o755)
        if h.simulate:
            h.command('chown', f'{owner}:{owner}', name)

    def write(self, name, owner, mode, write, validate=None):
        h = self.host
        ids = None if h.simulate else (h.user(owner).pw_uid, h.group(owner).gr_gid)
        with files.atomic_file(h.path(name), mode, owner=ids, validate=validate) as stream:
            write(stream)
        if h.simulate:
            self.metadata(name, owner)

    def as_user(self, user, *args, cwd='/', env=ENV, umask=0o022, **kwargs):
        h = self.host
        command = ['runuser', '-u', user, '--', '/usr/bin/env', '-i',
                   *(f'{key}={value}' for key, value in env.items()), *args]
        if h.simulate:
            h.command(*command)
            return None
        return subprocess.run(command, cwd=cwd, env=ENV, umask=umask, **kwargs)

    def install_bun(self):
        for name in (files.BUN_HOME, files.BIN):
            if not self.host.path(name).is_dir():
                self.directory(name, TRAILCAM)
        fd = os.open(self.bun, os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise ValueError('--bun must name an existing regular file')
            self.write_trailcam_file(files.BUN, 0o755, source=source)

    def install_trailcam(self):
        h = self.host
        self.as_user(TRAILCAM, *files.bun_add(self.version), cwd=files.HOME, env=files.INSTALL_ENV, check=True)
        if h.simulate:
            for name in (INSTALL, INSTALL + '/global', INSTALL + '/global/node_modules',
                         str(Path(files.PACKAGE_DIR).parent), files.PACKAGE_DIR,
                         files.PACKAGE_DIR + '/extensions', files.EXTENSION,
                         files.PACKAGE_DIR + '/dist'):
                self.directory(name, TRAILCAM)
            for name, data in (
                (MANIFEST, files.json_bytes({'version': self.version})),
                (files.EXTENSION + '/index.ts', b'export default function () {}\n'),
                (files.ENTRY, b'// simulated bundle\n'),
            ):
                self.write(name, TRAILCAM, 0o644, lambda stream: stream.write(data))
        self.write_trailcam_file(files.PROGRAM, 0o755, data=files.PROGRAM_SHIM)

    def write_trailcam_file(self, name, mode, *, data=None, source=None):
        h = self.host
        if h.simulate:
            write = (lambda stream: stream.write(data)) if source is None else (
                lambda stream: shutil.copyfileobj(source, stream))
            self.write(name, TRAILCAM, mode, write)
        # Bun owns this tree. Do not resolve or write its entries with root privileges.
        script = (SOURCE / 'program_files.py').read_text() + '''
import shutil, sys
with atomic_file(sys.argv[1], int(sys.argv[2], 8)) as stream:
    shutil.copyfileobj(sys.stdin.buffer, stream)
'''
        self.as_user(TRAILCAM, '/usr/bin/python3', '-I', '-c', script, name, f'{mode:o}',
                     input=data, stdin=source, check=True, cwd=files.HOME, env=files.INSTALL_ENV)

    def install_config(self):
        if not self.host.path('/etc/trailcam').is_dir():
            self.directory('/etc/trailcam', 'root')
        self.write(files.CONFIG, 'root', 0o644, lambda stream: stream.write(files.json_bytes(config_for(self.human))))

    def install_site(self):
        config = json.loads(self.host.path(files.CONFIG).read_text())
        self.write_trailcam_file(SITE, 0o644, data=files.json_bytes(config['site']))

    def install_helpers(self):
        for name in ('/usr/local/libexec', files.LIBEXEC):
            if not self.host.path(name).is_dir():
                self.directory(name, 'root')
        for name in LIBEXEC_FILES:
            self.write(f'{files.LIBEXEC}/{name}', 'root', 0o755,
                       lambda stream: stream.write((SOURCE / name).read_bytes()))

    def sudo_rules(self):
        return ((AGENT, f'{files.LIBEXEC}/agent-session'), (TRAILCAM, f'{files.LIBEXEC}/update'))

    def sudoers(self):
        return ''.join(f'{self.human} ALL=({user}) NOPASSWD: {command}\n' for user, command in self.sudo_rules())

    def install_sudoers(self):
        h = self.host
        if not h.path('/etc/sudoers.d').is_dir():
            self.directory('/etc/sudoers.d', 'root')
        self.write(SUDOERS, 'root', 0o440, lambda stream: stream.write(self.sudoers().encode()),
                   validate=lambda temp: h.command('visudo', '-cf', SUDOERS if h.simulate else str(temp)))

    def steps(self):
        return (
            ('Install Bun for trailcam', self.install_bun),
            (f'Install {files.PACKAGE}@{self.version} as trailcam', self.install_trailcam),
            (f'Write {files.CONFIG}', self.install_config),
            (f'Write {SITE}', self.install_site),
            (f'Install launcher helpers in {files.LIBEXEC}', self.install_helpers),
            (f'Validate and install {SUDOERS}', self.install_sudoers),
        )

    def plan(self):
        with self.lock():
            self.load()
            self.preflight()
            for label, _ in self.steps():
                print(label)
        print(f'Undo: {UNDO}/{PREFIX}<id>.json (written before applying)')

    def apply(self):
        h = self.host
        with self.lock():
            self.load()
            self.preflight()
        with self.lock(create=True):
            self.load()
            self.preflight()
            if self.record is None:
                self.journal = h.path(f'{UNDO}/{PREFIX}{uuid4().hex}.json')
                self.record = {'human': self.human, 'complete': False,
                               'dirs': [name for name in CREATABLE_DIRS if not h.path(name).exists()]}
                self.save()
            print(f'Undo: {self.journal}', flush=True)
            try:
                changed = not self.record['complete'] or self.installed_version() != self.version
                if changed:
                    for label, action in self.steps():
                        print(label, flush=True)
                        action()
                self.test()
                if changed:
                    self.record['complete'] = True
                    self.save()
                else:
                    print('installed; nothing to do')
            except (*ERRORS, KeyboardInterrupt) as exc:
                print(f'Apply failed; running undo: {exc}', file=sys.stderr, flush=True)
                try:
                    self.restore()
                except ERRORS as undo_error:
                    raise ValueError(f'{exc}; undo failed: {undo_error}; see {self.journal}') from undo_error
                raise

    def save(self):
        self.write(f'{UNDO}/{self.journal.name}', 'root', 0o600, self.save_record)

    def save_record(self, stream):
        stream.write(files.json_bytes(self.record))
        stream.flush()
        os.fsync(stream.fileno())

    def agent_can_write(self, name):
        h = self.host
        result = self.as_user(AGENT, '/usr/bin/test', '-w', name)
        if not h.simulate:
            return result.returncode != 1
        path = h.path(name)
        if not path.exists():
            raise ValueError(f'missing test path: {name}')
        agent = h.user(AGENT)
        uid, gid = h.owners()[name]
        shift = 6 if uid == agent.pw_uid else 3 if gid in h.gids(agent) else 0
        return bool(path.stat().st_mode & (0o002 << shift))

    def installed_version(self):
        if self.host.simulate:
            manifest = self.host.path(MANIFEST)
            return json.loads(manifest.read_text())['version'] if manifest.is_file() else None
        result = self.as_user(AGENT, files.PROGRAM, '--version',
                              env={**ENV, 'HOME': '/home/agent', 'USER': AGENT, 'LOGNAME': AGENT},
                              capture_output=True, text=True)
        output = result.stdout.strip()
        return output.removeprefix('trailcam ') if result.returncode == 0 and output.startswith('trailcam ') else None

    def version_ok(self):
        if self.host.simulate:
            self.as_user(AGENT, files.PROGRAM, '--version')
        return self.installed_version() == self.version

    def sudo_ok(self):
        if not self.file_ok(SUDOERS, 'root', 0o440) or self.host.path(SUDOERS).read_text() != self.sudoers():
            return False
        args = ('sudo', '-l', '-U', self.human)
        if self.host.simulate:
            self.host.command(*args)
            return True
        result = subprocess.run(args, env=ENV, cwd='/', capture_output=True, text=True)
        # A laptop operator may already have ordinary admin sudo. Compare the
        # effective Trailcam-specific entries, not unrelated system grants.
        _, _, commands = result.stdout.partition('may run the following commands')
        relevant = [line.strip() for line in commands.splitlines()
                    if files.LIBEXEC in line or re.match(r'\s*\((?:agent|trailcam)\b', line)]
        return result.returncode == 0 and sorted(relevant) == sorted(
            f'({user}) NOPASSWD: {command}' for user, command in self.sudo_rules())

    def agent_has_no_sudo(self):
        result = self.as_user(AGENT, '/usr/bin/sudo', '-n', '/usr/bin/true', capture_output=True)
        return self.host.simulate or result.returncode == 1

    def outside_refused(self):
        result = self.as_user(AGENT, f'{files.LIBEXEC}/agent-session', '/tmp', capture_output=True, text=True)
        return self.host.simulate or (result.returncode == 2 and "Outside your agent's workspace" in result.stderr)

    def test(self):
        h = self.host
        checks = (
            ('agent cannot write the program, extension directory or site.json', lambda:
             self.file_ok(files.PROGRAM, TRAILCAM, 0o755) and all(
                 not self.agent_can_write(name) for name in (files.BUN_HOME, files.BIN, files.PROGRAM,
                                                            files.EXTENSION, SITE))),
            (f'agent runs Trailcam {self.version}', self.version_ok),
            ('human has exactly the two Trailcam sudo rules', self.sudo_ok),
            ('agent cannot use sudo -n true', self.agent_has_no_sudo),
            ('agent-session refuses /tmp', self.outside_refused),
            ('agent.json and libexec are protected', lambda: self.file_ok(files.CONFIG, 'root', 0o644) and
             all(self.file_ok(f'{files.LIBEXEC}/{name}', 'root', 0o755) for name in LIBEXEC_FILES)),
            ('site.json matches agent.json', lambda: self.file_ok(SITE, TRAILCAM, 0o644) and
             json.loads(h.path(SITE).read_text()) == json.loads(h.path(files.CONFIG).read_text())['site']),
        )
        for label, check in checks:
            try:
                ok = check()
            except ERRORS as exc:
                print(f'TEST {label}: FAIL ({exc})', flush=True)
                raise
            print(f'TEST {label}: {"ok" if ok else "FAIL"}', flush=True)
            if not ok:
                raise ValueError(f'TEST failed: {label}')

    def undo(self, undo_id):
        with self.lock():
            self.load(undo_id)
            if self.record is None:
                print('No agent program undo record; nothing to do')
                return
            self.restore()

    def restore(self):
        h = self.host
        self.check_system_dirs()
        dirs = self.record['dirs']
        removed = []
        for name in OWNED_FILES:
            path = h.path(name)
            if path.exists():
                print(f'Remove {name}', flush=True)
                path.unlink()
            removed.append(name)
        for name in CREATABLE_DIRS[:-2]:
            if name in dirs:
                try:
                    h.path(name).rmdir()
                    removed.append(name)
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    if exc.errno != errno.ENOTEMPTY:
                        raise
        if files.BUN_HOME in dirs:
            trees = (files.BUN_HOME,)
        else:
            # A pre-existing .bun (or bin) is not ours. Remove only our additions.
            for name in (files.PROGRAM, files.BUN, files.BIN + '/trailcam'):
                path = h.path(files.BIN).joinpath(Path(name).name)
                if path.exists() or path.is_symlink():
                    print(f'Remove {name}', flush=True)
                    path.unlink()
                removed.append(name)
            trees = (INSTALL,)
            if files.BIN in dirs:
                try:
                    h.path(files.BIN).rmdir()
                    removed.append(files.BIN)
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    if exc.errno != errno.ENOTEMPTY:
                        raise
        for name in trees:
            path = h.path(name)
            if path.exists():
                print(f'Remove {name}', flush=True)
                shutil.rmtree(path)
            removed.append(name)
        self.journal.unlink()
        if h.simulate:
            removed.append(f'{UNDO}/{self.journal.name}')
            owners = {name: ids for name, ids in h.owners().items()
                      if not any(name == path or name.startswith(path + '/') for path in removed)}
            h.put('/.simulate/owners.json', json.dumps(owners))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('plan', 'apply', 'undo'))
    parser.add_argument('--human', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--bun', required=True, type=Path)
    parser.add_argument('--simulate', type=Path, metavar='ROOT')
    parser.add_argument('--undo-id', metavar='ID')
    args = parser.parse_args(argv)
    if args.undo_id is not None and args.action != 'undo':
        parser.error('--undo-id is only for undo')
    try:
        if args.simulate is None:
            if os.geteuid() != 0:
                raise ValueError('real mode requires root')
            if os.environ.get('ITEM17_CONFIRMED') != '1':
                raise ValueError('real mode requires ITEM17_CONFIRMED=1')
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*\$?', args.human):
            raise ValueError('invalid --human login name')
        files.version_arg(args.version)
        if not args.bun.is_file():
            raise ValueError('--bun must name an existing regular file')
        bundle = Bundle(Host(args.simulate), args.human, args.version, args.bun)
        if args.action == 'undo':
            bundle.undo(args.undo_id)
        elif args.action == 'plan':
            bundle.plan()
        else:
            bundle.apply()
    except ERRORS as exc:
        print(f'Agent program: {exc}', file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == '__main__':
    sys.exit(main())
