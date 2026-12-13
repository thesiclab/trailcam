"""Offline bundle tests; account, linger and ACL changes stay in the fake root."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


src = Path(__file__).resolve().parents[2] / 'src/trailcam/setup/users_workspace.py'
spec = importlib.util.spec_from_file_location('users_workspace', src)
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)

PASSWD = 'root:x:0:0:root:/root:/bin/bash\nalex:x:1000:1000::/home/alex:/bin/bash\n'
GROUP = 'root:x:0:\nalex:x:1000:\nsudo:x:27:alex\nadmin:x:115:\ndocker:x:120:alex\n'
UNDO = 'var/lib/trailcam/undo'
WORKSPACE = 'home/trailcam/projects'
LINGER = 'var/lib/systemd/linger/agent'


class UsersWorkspace(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(temp)
        (self.root / 'etc').mkdir()
        (self.root / 'etc/passwd').write_text(PASSWD)
        (self.root / 'etc/group').write_text(GROUP)

    def cli(self, action, *args, human=True):
        return subprocess.run([sys.executable, '-B', str(src), action, '--simulate', str(self.root),
                               *(['--human', 'alex'] if human else []), *args],
                              capture_output=True, text=True, check=False)

    def rows(self, name):
        return {row[0]: row[1:] for line in (self.root / 'etc' / name).read_text().splitlines()
                if line and (row := line.split(':'))}

    def files(self):
        return {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def test_plan_orders_users_before_memberships_and_workspace_without_writes(self):
        before = self.files()
        output = self.assert_success(self.cli('plan'))
        labels = ['Create system group trailcam', 'Create system user trailcam', 'Create group trailcam-work',
                  'Create normal user agent', 'Enable linger for agent', 'Add alex to trailcam-work',
                  'Add agent to trailcam-work', 'Set up /home/trailcam (', 'Set up /home/trailcam/projects',
                  'Set access ACL', 'Set default ACL', '/var/lib/trailcam/undo/users-workspace-<id>.json']
        positions = [output.index(label) for label in labels]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(self.files(), before)
        self.assertFalse((self.root / 'var').exists())

    def test_apply_and_undo_preserve_human_accounts_and_back_up_the_agent_home(self):
        output = self.assert_success(self.cli('apply'))
        journal, = (self.root / UNDO).glob('users-workspace-*.json')
        self.assertEqual(output.splitlines()[0], f'Undo: {journal}')
        passwd, groups = self.rows('passwd'), self.rows('group')
        self.assertEqual(passwd['trailcam'][2], groups['trailcam'][1])
        self.assertGreater(int(passwd['trailcam'][1]), 0)
        self.assertLess(int(passwd['trailcam'][1]), 1000)
        self.assertEqual(passwd['trailcam'][-2:], ['/home/trailcam', '/usr/sbin/nologin'])
        self.assertGreaterEqual(int(passwd['agent'][1]), 1000)
        self.assertEqual(passwd['agent'][0], '!')
        self.assertEqual(passwd['agent'][2], groups['agent'][1])
        self.assertEqual(passwd['agent'][-2:], ['/home/agent', '/bin/bash'])
        self.assertEqual(passwd['alex'][2], groups['alex'][1])
        self.assertEqual(groups['alex'][2], '')
        self.assertEqual(groups['sudo'][2], 'alex')
        self.assertEqual(groups['admin'][2], '')
        self.assertEqual(groups['docker'][2], 'alex')
        self.assertEqual(set(groups['trailcam-work'][2].split(',')), {'alex', 'agent'})
        self.assertEqual(stat.S_IMODE((self.root / WORKSPACE).stat().st_mode), 0o2770)
        self.assertEqual(stat.S_IMODE((self.root / 'home/trailcam').stat().st_mode), 0o750)
        owners = json.loads((self.root / '.simulate/owners.json').read_text())
        self.assertEqual(owners['/' + WORKSPACE], [int(passwd['trailcam'][1]), int(groups['trailcam-work'][1])])
        self.assertEqual((self.root / '.simulate/acl.log').read_text().splitlines(), [
            f'setfacl -m g:trailcam-work:rwX /{WORKSPACE}', f'setfacl -d -m g:trailcam-work:rwX /{WORKSPACE}',
        ])
        self.assertTrue((self.root / LINGER).is_file())
        self.assertIn('loginctl enable-linger agent', (self.root / '.simulate/commands.log').read_text().splitlines())
        self.assertIn('workspace access and default ACL: ok', output)

        (self.root / 'home/agent/session').write_text('keep me')
        wrong_id = self.cli('undo', '--undo-id', 'not-the-active-record')
        self.assertIn('undo ID not found', wrong_id.stderr)
        self.assertTrue(journal.exists())
        output = self.assert_success(self.cli('undo', '--undo-id', journal.stem.removeprefix('users-workspace-')))
        backup, = (self.root / 'var/backups').glob('trailcam-agent-*')
        self.assertIn(str(backup), output)
        self.assertEqual((backup / 'session').read_text(), 'keep me')
        self.assertFalse((self.root / 'home/agent').exists())
        self.assertFalse((self.root / 'home/trailcam').exists())
        self.assertFalse((self.root / LINGER).exists())
        self.assertFalse(journal.exists())
        self.assertEqual((self.root / 'etc/passwd').read_text(), PASSWD)
        self.assertEqual((self.root / 'etc/group').read_text(), GROUP)

    def test_repeat_apply_is_a_noop_and_repairs_only_missing_linger(self):
        self.assert_success(self.cli('apply'))
        before = self.files()
        self.assertIn('installed; nothing to do', self.assert_success(self.cli('apply')))
        self.assertEqual(self.files(), before)
        (self.root / LINGER).unlink()
        output = self.assert_success(self.cli('apply'))
        self.assertIn('Enable linger for agent', output)
        log = self.root / '.simulate/commands.log'
        self.assertEqual(log.read_bytes(), before[Path('.simulate/commands.log')] + b'loginctl enable-linger agent\n')
        self.assertTrue((self.root / LINGER).is_file())

    def test_undo_refuses_before_mutation_when_workspace_contains_user_files(self):
        self.assert_success(self.cli('apply'))
        (self.root / WORKSPACE / 'repo').write_text('keep me')
        before = self.files()
        refused = self.cli('undo')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('not empty', refused.stderr)
        self.assertEqual(self.files(), before)

    def test_taken_user_names_refuse_before_any_change(self):
        passwd = self.root / 'etc/passwd'
        for name in ('agent', 'trailcam'):
            with self.subTest(name=name):
                passwd.write_text(PASSWD + f'{name}:x:1001:1000::/home/{name}:/bin/bash\n')
                before = self.files()
                refused = self.cli('apply')
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn(f"red: user '{name}' is taken", refused.stderr)
                self.assertEqual(self.files(), before)
                self.assertFalse((self.root / 'var').exists())

    def test_missing_human_is_an_argument_error(self):
        missing = self.cli('apply', human=False)
        self.assertEqual(missing.returncode, 2)
        self.assertIn('--human', missing.stderr)

    def test_real_mode_requires_root_and_confirmation(self):
        for uid, confirmation, message in ((1000, '1', 'requires root'), (0, '', 'requires ITEM17_CONFIRMED=1')):
            with self.subTest(uid=uid, confirmation=confirmation), patch.object(bundle.os, 'geteuid', return_value=uid), \
                    patch.dict(os.environ, {'ITEM17_CONFIRMED': confirmation}), \
                    contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(bundle.main(['apply', '--human', 'alex']), 1)
                self.assertIn(message, err.getvalue())

    def test_failed_install_check_undoes_accounts_linger_and_workspace(self):
        def bad_mode(host, name, owner, group, mode):
            directory(host, name, owner, group, 0o755 if name == '/' + WORKSPACE else mode)

        directory = bundle.Host.directory
        with patch.object(bundle.Host, 'directory', bad_mode), contextlib.redirect_stdout(io.StringIO()) as out, \
                contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(bundle.main(['apply', '--human', 'alex', '--simulate', str(self.root)]), 1)
        self.assertIn('setgid workspace ownership and mode: FAIL', out.getvalue())
        self.assertIn('running undo', err.getvalue())
        self.assertEqual((self.root / 'etc/passwd').read_text(), PASSWD)
        self.assertEqual((self.root / 'etc/group').read_text(), GROUP)
        self.assertFalse((self.root / WORKSPACE).exists())
        self.assertFalse((self.root / LINGER).exists())
        self.assertFalse(list((self.root / UNDO).glob('*.json')))


if __name__ == '__main__':
    unittest.main()
