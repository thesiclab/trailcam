"""Offline tests of the agent program bundle and both installed helpers."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from users_workspace_test import GROUP, PASSWD


SETUP = Path(__file__).resolve().parents[2] / 'src/trailcam/setup'
VERSION = '1.2.3-nightly.20261213'
ETC = 'etc/trailcam'
CONFIG = ETC + '/agent.json'
BUN = 'home/trailcam/.bun'
BIN = BUN + '/bin'
PACKAGE = BUN + '/install/global/node_modules/@thesiclab/trailcam'
EXTENSION = PACKAGE + '/extensions/item17'
LIBEXEC = 'usr/local/libexec/trailcam'
SUDOERS = 'etc/sudoers.d/trailcam'
UNDO = 'var/lib/trailcam/undo'


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


# Source helpers have isolated sibling imports; importing them must not change
# the module search path for unrelated tests in the same discovery run.
with patch.object(sys, 'path', [str(SETUP), *sys.path]):
    bundle = load('agent_program', SETUP / 'agent_program.py')
    session = load('agent_session', SETUP / 'libexec/agent-session')
    update = load('agent_update', SETUP / 'libexec/update')


class AgentProgramTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.root / 'etc').mkdir()
        (self.root / 'etc/passwd').write_text(PASSWD)
        (self.root / 'etc/group').write_text(GROUP)
        self.bun = self.root / 'human-bun'
        self.bun.write_bytes(b'copied Bun bytes')

    def t2(self):
        self.assert_success(subprocess.run([
            sys.executable, '-B', SETUP / 'users_workspace.py', 'apply', '--human', 'alex', '--simulate', self.root,
        ], capture_output=True, text=True))

    def args(self, action, *extra, version=VERSION):
        return [action, '--human', 'alex', '--version', version, '--bun', str(self.bun), *extra]

    def cli(self, action, *extra, version=VERSION):
        return subprocess.run([
            sys.executable, '-B', SETUP / 'agent_program.py', *self.args(action, *extra, version=version),
            '--simulate', self.root,
        ], capture_output=True, text=True)

    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def file_state(self):
        return {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def assert_metadata(self, name, ids, mode):
        owners = json.loads((self.root / '.simulate/owners.json').read_text())
        self.assertEqual(owners['/' + name], ids)
        self.assertEqual(stat.S_IMODE((self.root / name).stat().st_mode), mode)

    def test_plan_prints_order_without_touching_host(self):
        self.t2()
        before = self.file_state()
        output = self.assert_success(self.cli('plan')).splitlines()
        self.assertEqual(output, [
            'Install Bun for trailcam', f'Install @thesiclab/trailcam@{VERSION} as trailcam',
            f'Write /{CONFIG}', f'Write /{EXTENSION}/site.json', f'Install launcher helpers in /{LIBEXEC}',
            f'Validate and install /{SUDOERS}', f'Undo: /{UNDO}/agent-program-<id>.json (written before applying)',
        ])
        self.assertEqual(self.file_state(), before)

    def test_apply_reapply_and_undo_preserve_the_agent_home_and_existing_site(self):
        self.t2()
        (self.root / ETC).mkdir()
        unrelated = self.root / ETC / 'existing.json'
        unrelated.write_text('{}')
        agent_home = self.root / 'home/agent'
        session_file = agent_home / 'session.json'
        session_file.write_text('agent session')
        output = self.assert_success(self.cli('apply'))
        journal = Path(output.splitlines()[0].removeprefix('Undo: '))
        self.assertEqual(journal.parent, self.root / UNDO)
        self.assertEqual(json.loads(journal.read_text())['human'], 'alex')
        self.assertNotIn(': FAIL', output)
        self.assertEqual((self.root / BIN / 'bun').read_bytes(), self.bun.read_bytes())
        self.assertEqual(json.loads((self.root / PACKAGE / 'package.json').read_text())['version'], VERSION)
        self.assertTrue((self.root / EXTENSION / 'index.ts').is_file())
        self.assertTrue((self.root / BIN / 'trailcam-agent').is_file())
        config = json.loads((self.root / CONFIG).read_text())
        self.assertEqual({key: config[key] for key in config if key != 'site'}, {
            'v': 1, 'human': 'alex', 'agent': 'agent', 'workspace': '/home/trailcam/projects',
            'program': '/' + BIN + '/trailcam-agent', 'extension': '/' + EXTENSION,
            'operatorShell': '/usr/local/lib/trailcam-fw/tools/item17-operator-shell',
        })
        self.assertEqual(config['site'], json.loads((self.root / EXTENSION / 'site.json').read_text()))
        self.assertEqual(config['site']['approvalSocket'], '/run/trailcam-approve/approve.sock')
        self.assertEqual(config['site']['access']['file'], '/home/agent/.trailcam/agent/access.md')
        self.assert_metadata(CONFIG, [0, 0], 0o644)
        self.assert_metadata(SUDOERS, [0, 0], 0o440)
        host = bundle.Host(self.root)
        ids = [host.user('trailcam').pw_uid, host.group('trailcam').gr_gid]
        for name in (BUN, BIN, BIN + '/bun', BIN + '/trailcam-agent', EXTENSION):
            self.assert_metadata(name, ids, 0o755)
        self.assert_metadata(EXTENSION + '/site.json', ids, 0o644)
        for helper in ('agent-session', 'update', 'program_files.py'):
            self.assert_metadata(f'{LIBEXEC}/{helper}', [0, 0], 0o755)
        self.assertEqual((self.root / SUDOERS).read_text(),
                         f'alex ALL=(agent) NOPASSWD: /{LIBEXEC}/agent-session\n'
                         f'alex ALL=(trailcam) NOPASSWD: /{LIBEXEC}/update\n')
        log = self.root / '.simulate/commands.log'
        add = f'/{BIN}/bun add -g @thesiclab/trailcam@{VERSION}'
        self.assertIn(add, log.read_text())
        self.assertIn(f'visudo -cf /{SUDOERS}', log.read_text())
        self.assertIn('installed; nothing to do', self.assert_success(self.cli('apply')))
        self.assertEqual(log.read_text().count(add), 1)
        undo_id = journal.stem.removeprefix('agent-program-')
        self.assert_success(self.cli('undo', '--undo-id', undo_id))
        for name in (CONFIG, BUN, LIBEXEC, SUDOERS):
            self.assertFalse((self.root / name).exists(), name)
        self.assertFalse(journal.exists())
        self.assertEqual(unrelated.read_text(), '{}')
        self.assertEqual(session_file.read_text(), 'agent session')

    def test_undo_does_not_remove_a_preexisting_bun_tree(self):
        self.t2()
        host = bundle.Host(self.root)
        for name in (BUN, BIN):
            host.directory('/' + name, 'trailcam', 'trailcam', 0o755)
        existing = self.root / BIN / 'unrelated-tool'
        existing.write_text('keep')
        self.assert_success(self.cli('apply', version='1.2.3'))
        self.assert_success(self.cli('undo'))
        self.assertEqual(existing.read_text(), 'keep')
        self.assertFalse((self.root / BIN / 'bun').exists())
        self.assertFalse((self.root / BIN / 'trailcam-agent').exists())
        self.assertFalse((self.root / BUN / 'install').exists())
        self.assertFalse((self.root / ETC).exists())

    def test_missing_users_or_workspace_refuse_before_any_change(self):
        before = self.file_state()
        result = self.cli('apply')
        self.assertEqual(result.returncode, 1)
        self.assertIn('users/workspace bundle is required', result.stderr)
        self.assertEqual(self.file_state(), before)
        self.assertFalse((self.root / 'var').exists())
        self.t2()
        (self.root / 'home/trailcam/projects').rmdir()
        before = self.file_state()
        result = self.cli('apply')
        self.assertEqual(result.returncode, 1)
        self.assertIn('users/workspace bundle is required', result.stderr)
        self.assertEqual(self.file_state(), before)

    def test_reject_bad_versions_and_nonfile_bun_before_writes(self):
        self.t2()
        before = self.file_state()
        for version in ('1.2', 'latest', '1.2.3;rm', '1.2.3-nightly.2026121'):
            with self.subTest(version=version):
                result = self.cli('apply', version=version)
                self.assertEqual(result.returncode, 1)
                self.assertIn('version must be', result.stderr)
        result = self.cli('apply', '--bun', str(self.root))
        self.assertEqual(result.returncode, 1)
        self.assertIn('existing regular file', result.stderr)
        self.assertEqual(self.file_state(), before)

    def test_real_mode_requires_root_and_confirmation(self):
        for uid, confirmed, expected in ((1000, '1', 'requires root'), (0, '', 'requires ITEM17_CONFIRMED=1')):
            with self.subTest(uid=uid), patch.object(os, 'geteuid', return_value=uid), \
                    patch.dict(os.environ, {'ITEM17_CONFIRMED': confirmed}), contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(bundle.main(self.args('apply')), 1)
                self.assertIn(expected, err.getvalue())

    def test_failed_test_rolls_back_using_record_written_before_first_step(self):
        self.t2()
        original = bundle.Bundle.install_bun

        def check_journal_then_install(install):
            self.assertTrue(install.journal.is_file())
            self.assertFalse((self.root / BUN).exists())
            original(install)

        with patch.object(bundle.Bundle, 'install_bun', check_journal_then_install), \
                patch.object(bundle.Bundle, 'version_ok', return_value=False), \
                contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(bundle.main(self.args('apply', '--simulate', str(self.root))), 1)
        self.assertIn(f'TEST agent runs Trailcam {VERSION}: FAIL', out.getvalue())
        self.assertIn('running undo', err.getvalue())
        for name in (BUN, ETC, LIBEXEC, SUDOERS):
            self.assertFalse((self.root / name).exists(), name)
        self.assertEqual(list((self.root / UNDO).glob('agent-program-*.json')), [])
        self.assertTrue((self.root / 'home/agent').is_dir())


class LibexecTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.workspace = self.root / 'workspace'
        self.project = self.workspace / 'project'
        self.project.mkdir(parents=True)
        self.shell = self.root / 'operator-shell'
        self.shell.touch()
        self.program = self.root / 'bin' / 'trailcam'
        self.program.parent.mkdir()
        self.extension = self.root / 'extension'
        self.extension.mkdir()
        self.config = self.root / 'agent.json'
        self.site = {'approvalSocket': '/run/trailcam-approve/approve.sock'}
        self.config.write_text(json.dumps({'v': 1, 'workspace': str(self.workspace), 'operatorShell': str(self.shell),
                                           'program': str(self.program), 'extension': str(self.extension), 'site': self.site}))
        self.config.chmod(0o644)
        lookup = {'agent': SimpleNamespace(pw_uid=1001), 'trailcam': SimpleNamespace(pw_uid=101)}
        self.enterContext(patch.object(session.pwd, 'getpwnam', side_effect=lookup.__getitem__))
        # Emulate the root-owned config while remaining runnable by ordinary developers.
        fstat = os.fstat

        def root_fstat(fd):
            st = fstat(fd)
            return SimpleNamespace(st_uid=0, st_mode=st.st_mode)

        self.enterContext(patch.object(os, 'fstat', side_effect=root_fstat))
        self.err = self.enterContext(contextlib.redirect_stderr(io.StringIO()))

    def test_session_refuses_outside_and_symlink_escapes(self):
        outside = self.root / 'workspace-sibling'
        outside.mkdir()
        escape = self.workspace / 'escape'
        escape.symlink_to(outside, target_is_directory=True)
        execv = Mock()
        for folder in (outside, self.workspace / '..' / outside.name, escape):
            with self.subTest(folder=folder):
                self.assertEqual(session.main([str(folder)], config_path=self.config, uid=1001, execv=execv), 2)
        self.assertIn(f"Outside your agent's workspace ({self.workspace}). cd into it, or move the folder in first.",
                      self.err.getvalue())
        execv.assert_not_called()

    def test_session_execs_in_real_workspace_with_only_the_clean_environment(self):
        alias = self.root / 'alias'
        alias.symlink_to(self.project, target_is_directory=True)
        original_cwd = Path.cwd()
        original_umask = os.umask(0o077)

        def execv(shell, argv):
            self.assertEqual(shell, str(self.shell))
            self.assertEqual(argv, [str(self.shell), '--', str(self.program), '--trusted-extension', str(self.extension)])
            self.assertEqual(Path.cwd(), self.project)
            self.assertEqual(os.environ, {
                'HOME': '/home/agent', 'USER': 'agent', 'LOGNAME': 'agent', 'SHELL': '/bin/bash',
                'PATH': '/home/agent/.local/bin:/home/agent/.bun/bin:/usr/local/bin:/usr/bin:/bin',
                'XDG_RUNTIME_DIR': '/run/user/1001', 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/run/user/1001/bus',
                'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8',
            })
            self.assertEqual(os.umask(0o002), 0o002)

        try:
            with patch.dict(os.environ, {'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8', 'COLORTERM': 'bad\nvalue',
                                         'EXTRA': 'human environment'}, clear=True):
                called = Mock(side_effect=execv)
                self.assertEqual(session.main([str(alias)], config_path=self.config, uid=1001, execv=called), 0)
                self.assertEqual(called.call_count, 1)
        finally:
            os.chdir(original_cwd)
            os.umask(original_umask)

    def test_session_checks_user_config_permissions_and_operator_shell(self):
        execv = Mock()
        self.assertEqual(session.main([str(self.workspace)], config_path=self.config, uid=1000, execv=execv), 1)
        self.assertIn('must run as agent', self.err.getvalue())
        self.config.chmod(0o664)
        self.assertEqual(session.main([str(self.workspace)], config_path=self.config, uid=1001, execv=execv), 1)
        self.assertIn('untrusted configuration', self.err.getvalue())
        self.config.chmod(0o644)
        self.shell.unlink()
        self.assertEqual(session.main([str(self.workspace)], config_path=self.config, uid=1001, execv=execv), 3)
        self.assertIn('Item 17 is not installed; run: trailcam setup', self.err.getvalue())
        execv.assert_not_called()

    def test_update_refuses_wrong_user_and_invalid_version_before_bun(self):
        run = Mock()
        self.assertEqual(update.main([VERSION], config_path=self.config, uid=1001, run=run), 1)
        self.assertIn('must run as trailcam', self.err.getvalue())
        for version in ('1.2', 'latest', '1.2.3;rm'):
            with self.subTest(version=version):
                self.assertEqual(update.main([version], config_path=self.config, uid=101, run=run), 1)
        self.assertIn('version must be', self.err.getvalue())
        run.assert_not_called()

    def test_update_pins_bun_rewrites_site_and_prints_the_updated_program_version(self):
        site = self.extension / 'site.json'
        site.write_text('{"old": true}')
        run = Mock(side_effect=[None, SimpleNamespace(stdout=f'trailcam {VERSION}\n')])
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(update.main([VERSION], config_path=self.config, uid=101, run=run), 0, self.err.getvalue())
        self.assertEqual(out.getvalue(), f'trailcam {VERSION}\n')
        install, report = run.call_args_list
        self.assertEqual(install.args, (['/home/trailcam/.bun/bin/bun', 'add', '-g', f'@thesiclab/trailcam@{VERSION}'],))
        self.assertEqual(install.kwargs, {'cwd': '/home/trailcam', 'umask': 0o022, 'check': True, 'env': {
            'HOME': '/home/trailcam', 'BUN_INSTALL': '/home/trailcam/.bun',
            'PATH': '/home/trailcam/.bun/bin:/usr/local/bin:/usr/bin:/bin',
        }})
        self.assertEqual(report.args, ([str(self.program), '--version'],))
        self.assertEqual(json.loads(site.read_text()), self.site)
        self.assertEqual(stat.S_IMODE(site.stat().st_mode), 0o644)
        self.assertEqual(stat.S_IMODE(self.program.stat().st_mode), 0o755)

    def test_update_fails_if_the_program_still_reports_the_old_version(self):
        run = Mock(side_effect=[None, SimpleNamespace(stdout='trailcam 1.0.0\n')])
        self.assertEqual(update.main([VERSION], config_path=self.config, uid=101, run=run), 1)
        self.assertIn('installed program reported', self.err.getvalue())


if __name__ == '__main__':
    unittest.main()
