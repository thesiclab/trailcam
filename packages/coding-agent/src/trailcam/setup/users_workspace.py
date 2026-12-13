"""Privileged Trailcam users and workspace bundle, with an offline simulation."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import grp
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import subprocess
import sys
import tempfile
from uuid import uuid4


TRAILCAM = 'trailcam'
AGENT = 'agent'
WORK = 'trailcam-work'
HOMES = {name: f'/home/{name}' for name in (TRAILCAM, AGENT)}
SHELLS = {TRAILCAM: '/usr/sbin/nologin', AGENT: '/bin/bash'}
WORKSPACE = '/home/trailcam/projects'
LINGER = '/var/lib/systemd/linger/agent'
UNDO = '/var/lib/trailcam/undo'
PREFIX = 'users-workspace-'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LC_ALL': 'C'}
ERRORS = (OSError, ValueError, subprocess.CalledProcessError)


class Host:
    def __init__(self, root):
        self.simulate = root is not None
        self.root = root.resolve(strict=True) if self.simulate else Path('/')
        if self.simulate and (self.root == Path('/') or not self.root.is_dir()):
            raise ValueError('--simulate needs a separate, existing directory')

    def path(self, name):
        result = self.root
        for part in Path(name).parts[1:]:
            result /= part
            if result.is_symlink():
                raise ValueError(f'refusing symlink: {result}')
        return result

    def lines(self, name):
        try:
            return self.path(name).read_text().splitlines()
        except FileNotFoundError:
            return []

    def put(self, name, data):
        self.path(name).write_text(data)

    def command(self, *args):
        if not self.simulate:
            subprocess.run(args, check=True, cwd='/', env=ENV)
        else:
            log = self.path('/.simulate/commands.log')
            log.parent.mkdir(exist_ok=True)
            with log.open('a') as stream:
                stream.write(shlex.join(args) + '\n')

    def user(self, name):
        if not self.simulate:
            try:
                return pwd.getpwnam(name)
            except KeyError:
                return None
        for fields in self.rows('/etc/passwd'):
            if fields[0] == name:
                return pwd.struct_passwd((*fields[:2], int(fields[2]), int(fields[3]), *fields[4:]))
        return None

    def group(self, name):
        if not self.simulate:
            try:
                return grp.getgrnam(name)
            except KeyError:
                return None
        for fields in self.rows('/etc/group'):
            if fields[0] == name:
                return grp.struct_group((*fields[:2], int(fields[2]), fields[3].split(',') if fields[3] else []))
        return None

    def gids(self, user):
        if not self.simulate:
            return os.getgrouplist(user.pw_name, user.pw_gid)
        return [user.pw_gid, *(int(row[2]) for row in self.rows('/etc/group')
                               if user.pw_name in row[3].split(','))]

    def rows(self, name):
        return [line.split(':') for line in self.lines(name) if line and not line.startswith('#')]

    def fake_row(self, path, name, fields):
        lines = [line for line in self.lines(path) if line.partition(':')[0] != name]
        if fields is not None:
            lines.append(':'.join(map(str, fields)))
        self.put(path, ''.join(line + '\n' for line in lines))

    def fake_group(self, name, system):
        self.fake_row('/etc/group', name, (name, 'x', self.fake_id('/etc/group', system), ''))

    def fake_id(self, path, system):
        used = {int(row[2]) for row in self.rows(path)}
        numbers = range(100, 1000) if system else range(1000, 60000)
        number = next((number for number in numbers if number not in used), None)
        if number is None:
            raise ValueError(f'no available simulated IDs in {path}')
        return number

    def add_group(self, name, system):
        self.command('groupadd', *(['--system'] if system else []), name)
        if self.simulate:
            self.fake_group(name, system)

    def add_user(self, name):
        system = name == TRAILCAM
        flags = ('--system',) if system else ()
        self.command('useradd', *flags, '--gid', name, '--no-user-group', '--no-create-home',
                     '--key', 'CREATE_MAIL_SPOOL=no', '--home-dir', HOMES[name],
                     '--shell', SHELLS[name], '--password', '!', name)
        if self.simulate:
            uid = self.fake_id('/etc/passwd', system)
            self.fake_row('/etc/passwd', name, (name, '!', uid, self.group(name).gr_gid, '', HOMES[name], SHELLS[name]))

    def join(self, name):
        self.command('usermod', '--append', '--groups', WORK, '--', name)
        if self.simulate:
            group = self.group(WORK)
            self.fake_row('/etc/group', WORK, (WORK, 'x', group.gr_gid, ','.join([*group.gr_mem, name])))

    def linger(self, enable):
        self.command('loginctl', 'enable-linger' if enable else 'disable-linger', AGENT)
        if self.simulate:
            p = self.path(LINGER)
            if enable:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.touch()
            else:
                p.unlink()

    def delete_user(self, name):
        self.command('userdel', name)
        if self.simulate:
            self.fake_row('/etc/passwd', name, None)
            for group, password, gid, members in self.rows('/etc/group'):
                names = members.split(',')
                if name in names:
                    names.remove(name)
                    self.fake_row('/etc/group', group, (group, password, gid, ','.join(names)))

    def delete_group(self, name):
        self.command('groupdel', name)
        if self.simulate:
            self.fake_row('/etc/group', name, None)

    def owners(self):
        path = self.path('/.simulate/owners.json')
        try:
            return json.loads(path.read_text())
        except FileNotFoundError:
            return {}

    @contextmanager
    def open_dir(self, name, create=False):
        # Pin each directory during descent: workspace members can rename projects,
        # but they cannot redirect a privileged chmod or ACL operation through a symlink.
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(self.root, flags)
        try:
            parts = Path(name).parts[1:]
            for i, part in enumerate(parts):
                if create and i == len(parts) - 1:
                    try:
                        os.mkdir(part, 0o700, dir_fd=fd)
                    except FileExistsError:
                        pass
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            yield fd
        finally:
            os.close(fd)

    def directory(self, name, owner, group, mode):
        uid, gid = self.user(owner).pw_uid, self.group(group).gr_gid
        if self.simulate:
            p = self.path(name)
            if name == WORKSPACE and not p.exists():
                self.path('/.simulate/acl.log').unlink(missing_ok=True)
            p.mkdir(mode=0o700, parents=True, exist_ok=True)
            owners = self.owners()
            owners[name] = [uid, gid]
            self.put('/.simulate/owners.json', json.dumps(owners))
            p.chmod(mode)
        else:
            with self.open_dir(name, create=True) as fd:
                os.fchown(fd, uid, gid)
                os.fchmod(fd, mode)

    def directory_ok(self, name, owner, group, mode):
        try:
            st = self.path(name).stat()
        except FileNotFoundError:
            return False
        ids = self.owners().get(name) if self.simulate else [st.st_uid, st.st_gid]
        user, group = self.user(owner), self.group(group)
        return (user is not None and group is not None and ids == [user.pw_uid, group.gr_gid]
                and stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == mode)

    def acl(self, default):
        return ('setfacl', *(['-d'] if default else []), '-m', f'g:{WORK}:rwX', WORKSPACE)

    def set_acl(self, default):
        args = self.acl(default)
        if self.simulate:
            self.command(*args)
            with self.path('/.simulate/acl.log').open('a') as stream:
                stream.write(shlex.join(args) + '\n')
        else:
            with self.open_dir(WORKSPACE) as fd:
                subprocess.run([*args[:-1], f'/proc/self/fd/{fd}'], check=True, cwd='/', env=ENV, pass_fds=(fd,))

    def acl_ok(self, default):
        if not self.path(WORKSPACE).is_dir():
            return False
        if self.simulate:
            return shlex.join(self.acl(default)) in self.lines('/.simulate/acl.log')
        result = subprocess.run(['getfacl', '-cn', '--', WORKSPACE], check=True, cwd='/', env=ENV,
                                capture_output=True, text=True)
        prefix = 'default:' if default else ''
        gid = self.group(WORK).gr_gid
        lines = set(result.stdout.splitlines())
        return {f'{prefix}group:{gid}:rwx', f'{prefix}mask::rwx'} <= lines

    def locked(self, user):
        if self.simulate:
            return user.pw_passwd.startswith(('!', '*'))
        return any(name == AGENT and rest.startswith(('!', '*'))
                   for name, _, rest in (line.partition(':') for line in self.lines('/etc/shadow')))

    def as_user(self, user, *args, pass_fds=()):
        return subprocess.run(args, user=user.pw_uid, group=user.pw_gid, extra_groups=self.gids(user),
                              cwd='/', env={**ENV, 'HOME': user.pw_dir}, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, pass_fds=pass_fds)

    def stop_agent(self, uid):
        if self.simulate:
            return
        result = subprocess.run(['loginctl', 'list-users', '--no-legend', '--no-pager'], check=True,
                                cwd='/', env=ENV, capture_output=True, text=True)
        if any(line.split()[0] == str(uid) for line in result.stdout.splitlines() if line.strip()):
            self.command('loginctl', 'terminate-user', AGENT)


class Bundle:
    def __init__(self, host, human):
        self.host = host
        self.human = human
        self.record = None
        self.journal = None

    def load(self, undo_id=None):
        directory = self.host.path(UNDO)
        records = list(directory.glob(f'{PREFIX}*.json'))
        if len(records) > 1:
            raise ValueError('multiple users/workspace undo records; resolve them before continuing')
        if not records:
            return
        self.journal, = records
        self.host.path(f'{UNDO}/{self.journal.name}')  # Reject symlinked records.
        st = self.journal.lstat()
        if not stat.S_ISREG(st.st_mode) or (not self.host.simulate and (st.st_uid != 0 or st.st_mode & 0o022)):
            raise ValueError(f'untrusted undo record: {self.journal}')
        self.record = json.loads(self.journal.read_text())
        if undo_id is not None and self.journal.name != f'{PREFIX}{undo_id}.json':
            raise ValueError('users/workspace undo ID not found')
        if self.record['human'] != self.human:
            raise ValueError(f"this bundle belongs to --human {self.record['human']}")

    def preflight(self):
        h = self.host
        human = h.user(self.human)
        if self.human in HOMES or human is None or human.pw_uid == 0 or human.pw_gid == 0:
            raise ValueError('--human must name an existing non-root user other than agent or trailcam')
        self.check_names()
        if self.record is None:
            for name in (*HOMES.values(), LINGER):
                if h.path(name).exists():
                    raise ValueError(f'red: {name} already exists and was not created by this bundle')
        elif [human.pw_uid, human.pw_gid] != self.record['human_ids']:
            raise ValueError('red: the human account or its primary group has changed')
        return human

    def check_names(self):
        h = self.host
        for kind, names, lookup, field in (
            ('users', HOMES, h.user, 'pw_uid'),
            ('groups', (TRAILCAM, WORK, AGENT), h.group, 'gr_gid'),
        ):
            owned = {} if self.record is None else self.record[kind]
            for name in names:
                entry = lookup(name)
                if entry is not None and getattr(entry, field) != owned.get(name):
                    raise ValueError(f'red: {kind[:-1]} {name!r} is taken; it was not created by this bundle')

    def save(self):
        # Publish atomically; never expose a partially written ownership record.
        with tempfile.NamedTemporaryFile(mode='w', dir=self.journal.parent, delete=False) as stream:
            temp = Path(stream.name)
            try:
                json.dump(self.record, stream)
                stream.flush()
                os.fsync(stream.fileno())
                temp.replace(self.journal)
            finally:
                temp.unlink(missing_ok=True)

    @contextmanager
    def lock(self, create=False):
        h = self.host
        p = h.path(UNDO)
        if not h.simulate:
            # Journal contents decide which system accounts root may delete.
            for directory in (*reversed(p.parents), p):
                if create:
                    directory.mkdir(mode=0o700, exist_ok=True)
                if not directory.exists():
                    continue
                st = directory.lstat()
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
                    raise ValueError(f'untrusted undo directory: {directory}')
        elif create:
            p.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not p.exists():
            yield
            return
        fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def create_group(self, name, system):
        h = self.host
        h.add_group(name, system)
        self.record['groups'][name] = h.group(name).gr_gid
        self.save()

    def create_user(self, name):
        h = self.host
        h.add_user(name)
        self.record['users'][name] = h.user(name).pw_uid
        self.save()

    def steps(self):
        h = self.host
        yield 'Create system group trailcam', lambda: not h.group(TRAILCAM), lambda: self.create_group(TRAILCAM, True)
        yield 'Create system user trailcam (no login)', lambda: not h.user(TRAILCAM), lambda: self.create_user(TRAILCAM)
        yield 'Create group trailcam-work', lambda: not h.group(WORK), lambda: self.create_group(WORK, False)
        yield 'Create private group agent', lambda: not h.group(AGENT), lambda: self.create_group(AGENT, False)
        yield 'Create normal user agent (locked password)', lambda: not h.user(AGENT), lambda: self.create_user(AGENT)
        yield from self.dir_step(HOMES[AGENT], AGENT, AGENT, 0o700)
        yield 'Enable linger for agent', lambda: not h.path(LINGER).is_file(), lambda: h.linger(True)
        for name in (self.human, AGENT):
            yield (f'Add {name} to trailcam-work', lambda name=name: name not in h.group(WORK).gr_mem,
                   lambda name=name: h.join(name))
        yield from self.dir_step(HOMES[TRAILCAM], TRAILCAM, WORK, 0o750)
        yield from self.dir_step(WORKSPACE, TRAILCAM, WORK, 0o2770)
        for default in (False, True):
            yield (f'Set {"default" if default else "access"} ACL g:trailcam-work:rwX on {WORKSPACE}',
                   lambda default=default: not h.acl_ok(default), lambda default=default: h.set_acl(default))

    def dir_step(self, name, owner, group, mode):
        h = self.host
        yield (f'Set up {name} ({owner}:{group}, {mode:04o})',
               lambda: not h.directory_ok(name, owner, group, mode), lambda: h.directory(name, owner, group, mode))

    def plan(self):
        with self.lock():
            self.load()
            self.preflight()
            for label, _, _ in self.steps():
                print(label)
        print(f'Undo: {UNDO}/{PREFIX}<id>.json (written before applying)')

    def apply(self):
        with self.lock():
            self.load()
            self.preflight()  # A taken name must not even create the undo directory.
        with self.lock(create=True):
            self.record = self.journal = None
            self.load()
            human = self.preflight()
            if self.record is None:
                self.journal = self.host.path(f'{UNDO}/{PREFIX}{uuid4().hex}.json')
                self.record = {'human': self.human, 'human_ids': [human.pw_uid, human.pw_gid],
                               'users': dict.fromkeys(HOMES), 'groups': dict.fromkeys((TRAILCAM, WORK, AGENT))}
                self.save()
            print(f'Undo: {self.journal}', flush=True)
            try:
                changed = False
                for label, needed, action in self.steps():
                    if needed():
                        print(label, flush=True)
                        action()
                        changed = True
                self.test(human)
                if not changed:
                    print('installed; nothing to do')
            except (*ERRORS, KeyboardInterrupt) as exc:
                print(f'Apply failed; running undo: {exc}', file=sys.stderr, flush=True)
                try:
                    self.restore()
                except ERRORS as undo_error:
                    raise ValueError(f'{exc}; undo failed: {undo_error}; see {self.journal}') from undo_error
                raise

    def test(self, human):
        h = self.host
        trailcam, agent = h.user(TRAILCAM), h.user(AGENT)
        program, work, private = h.group(TRAILCAM), h.group(WORK), h.group(AGENT)
        if any(entry is None for entry in (trailcam, agent, program, work, private)):
            print('TEST users and groups exist: FAIL', flush=True)
            raise ValueError('TEST failed: users and groups exist')
        bad = {human.pw_gid, 0, program.gr_gid, *(g.gr_gid for name in ('sudo', 'admin', 'docker', 'wheel')
                                                   if (g := h.group(name)) is not None)}
        agent_gids = h.gids(agent)
        checks = [
            ('trailcam system account and no-login shell', lambda: trailcam.pw_uid != 0 and
             trailcam.pw_gid == program.gr_gid and trailcam.pw_dir == HOMES[TRAILCAM] and
             trailcam.pw_shell == SHELLS[TRAILCAM] and human.pw_gid not in h.gids(trailcam)),
            ('agent account, private home and locked password', lambda: agent.pw_uid != 0 and
             agent.pw_gid == private.gr_gid and agent.pw_dir == HOMES[AGENT] and agent.pw_shell == SHELLS[AGENT] and
             h.locked(agent) and h.directory_ok(HOMES[AGENT], AGENT, AGENT, 0o700)),
            ('agent linger', lambda: h.path(LINGER).is_file()),
            ('human and agent in trailcam-work, agent not in privileged groups or human primary group',
             lambda: work.gr_gid in h.gids(human) and work.gr_gid in agent_gids and not bad.intersection(agent_gids)),
            ('trailcam home and setgid workspace ownership and mode', lambda:
             h.directory_ok(HOMES[TRAILCAM], TRAILCAM, WORK, 0o750) and
             h.directory_ok(WORKSPACE, TRAILCAM, WORK, 0o2770)),
            ('workspace access and default ACL', lambda: h.acl_ok(False) and h.acl_ok(True)),
        ]
        if not h.simulate:
            checks += [
                ('agent cannot use sudo -n true', lambda: h.as_user(agent, '/usr/bin/sudo', '-n', '--',
                                                                  '/usr/bin/true').returncode == 1),
                ('agent cannot read or traverse the human home', lambda:
                 h.as_user(agent, 'test', '-r', human.pw_dir).returncode == 1 and
                 h.as_user(agent, 'test', '-x', human.pw_dir).returncode == 1),
                ('agent writes a workspace file and the human edits it', lambda: self.test_write(agent, human)),
            ]
        for description, check in checks:
            try:
                ok = check()
            except ERRORS as exc:
                print(f'TEST {description}: FAIL ({exc})', flush=True)
                raise
            print(f'TEST {description}: {"ok" if ok else "FAIL"}', flush=True)
            if not ok:
                raise ValueError(f'TEST failed: {description}')

    def test_write(self, agent, human):
        # Exercise ACL inheritance with a restrictive umask. Pin the probe directory,
        # and never follow a link a workspace member could substitute for the test file.
        h = self.host
        name = f'.trailcam-test-{uuid4().hex}'
        with h.open_dir(WORKSPACE) as workspace:
            os.mkdir(name, 0o700, dir_fd=workspace)
            try:
                fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=workspace)
                try:
                    os.fchmod(fd, 0o2770)
                    program = '''
import os, sys
os.umask(0o077)
fd, create = map(int, sys.argv[1:])
flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_APPEND
if create:
    flags |= os.O_CREAT | os.O_EXCL
with os.fdopen(os.open('probe', flags, 0o666, dir_fd=fd), 'wb') as stream:
    stream.write(b'Trailcam workspace test\\n')
'''
                    return all(h.as_user(user, '/usr/bin/python3', '-ISB', '-c', program, str(fd), mode,
                                         pass_fds=(fd,)).returncode == 0
                               for user, mode in ((agent, '1'), (human, '0')))
                finally:
                    try:
                        os.unlink('probe', dir_fd=fd)
                    except FileNotFoundError:
                        pass
                    finally:
                        os.close(fd)
            finally:
                os.rmdir(name, dir_fd=workspace)

    def undo(self, undo_id):
        with self.lock():
            self.load(undo_id)
            if self.record is None:
                if undo_id is not None:
                    raise ValueError('users/workspace undo ID not found')
                print('No users/workspace undo record; nothing to do')
                return
            self.restore()

    def restore(self):
        h = self.host
        self.check_names()
        workspace, home = h.path(WORKSPACE), h.path(HOMES[TRAILCAM])
        if workspace.exists() and (not workspace.is_dir() or any(workspace.iterdir())):
            raise ValueError(f'{workspace} is not empty; move its contents before undo')
        if home.exists() and (not home.is_dir() or any(child != workspace for child in home.iterdir())):
            raise ValueError(f'{home} contains files outside the workspace; remove them before undo')
        if workspace.exists():
            print(f'Remove empty workspace {workspace}', flush=True)
            workspace.rmdir()
        if home.exists():
            home.rmdir()
        if h.simulate:
            h.path('/.simulate/acl.log').unlink(missing_ok=True)
        agent = h.user(AGENT)
        if agent is not None and h.path(LINGER).exists():
            print('Disable linger for agent', flush=True)
            h.linger(False)
            h.stop_agent(agent.pw_uid)
        source = h.path(HOMES[AGENT])
        if source.exists():
            date = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            backup = h.path(f'/var/backups/trailcam-agent-{date}-{uuid4().hex[:8]}')
            backup.parent.mkdir(parents=True, exist_ok=True)
            if h.simulate:
                source.rename(backup)
            else:
                h.command('mv', '-T', '--', str(source), str(backup))
                os.chown(backup, 0, 0, follow_symlinks=False)
            backup.chmod(0o700)
            print(f'Agent home backed up to {backup}', flush=True)
        if h.simulate:
            h.path('/.simulate/owners.json').unlink(missing_ok=True)
        for name in (AGENT, TRAILCAM):
            if self.record['users'][name] is not None and h.user(name):
                print(f'Remove user {name}', flush=True)
                h.delete_user(name)
        for name in (AGENT, WORK, TRAILCAM):
            if self.record['groups'][name] is not None and h.group(name):
                print(f'Remove group {name}', flush=True)
                h.delete_group(name)
        self.journal.unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('plan', 'apply', 'undo'))
    parser.add_argument('--human', required=True, help='the existing human login')
    parser.add_argument('--simulate', type=Path, metavar='ROOT', help='only modify the fake host under ROOT')
    parser.add_argument('--undo-id', metavar='ID', help='undo the specified record (defaults to the active record)')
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
        bundle = Bundle(Host(args.simulate), args.human)
        if args.action == 'undo':
            bundle.undo(args.undo_id)
        elif args.action == 'plan':
            bundle.plan()
        else:
            bundle.apply()
    except ERRORS as exc:
        print(f'Users/workspace: {exc}', file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == '__main__':
    sys.exit(main())
