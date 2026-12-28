"""Standalone offline tests for the embedded launcher; no sudo, DNS or host services."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
import types
from unittest.mock import patch

src = Path(__file__).resolve().parents[2] / 'src/trailcam/item17-launch.py'
spec = importlib.util.spec_from_file_location('launcher', src)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class Artifact(io.BytesIO):
    def geturl(self):
        return 'https://example.org/native.tar'


class NativeLauncher(unittest.TestCase):
    def test_cached_release_can_be_used_offline_but_corruption_cannot(self):
        blob = b'published archive'
        item = ('source.tar', 'https://example.org/native.tar', hashlib.sha256(blob).hexdigest(), len(blob))
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            get = lambda *_args, **_kwargs: Artifact(blob)
            cached = launcher.prepare(cache, item, get)
            def offline(*args, **kwargs):
                self.fail('a verified cache must not access the network')
            self.assertEqual(launcher.prepare(cache, item, offline).read_bytes(), blob)
            cached.write_bytes(b'damaged')
            with self.assertRaisesRegex(ValueError, 'SHA-256'):
                launcher.prepare(cache, item, lambda *a, **k: Artifact(b'other archive'))
            self.assertEqual(cached.read_bytes(), b'damaged')
            self.assertEqual(list(cache.iterdir()), [cached])

    def test_symlinked_cache_directory_and_fifo_artifact_are_rejected(self):
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as target:
            cache = Path(home) / '.cache'
            cache.symlink_to(target, target_is_directory=True)
            with self.assertRaises(OSError):
                with launcher.cache_dir(home, '.cache', 'trailcam'):
                    self.fail('symlink accepted')
            self.assertFalse(any(Path(target).iterdir()))
            fifo = Path(home) / 'source.tar'
            os.mkfifo(fifo)
            with self.assertRaisesRegex(ValueError, 'regular release artifact'):
                launcher.open_artifact(fifo)

    def test_oversized_download_is_never_promoted(self):
        with tempfile.TemporaryDirectory() as tmp:
            item = ('source.tar', 'https://example.org/tar', hashlib.sha256(b'').hexdigest(), 8)
            with self.assertRaisesRegex(ValueError, 'size limit'):
                launcher.prepare(Path(tmp), item, lambda *a, **k: Artifact(b'0123456789'))
            self.assertFalse(any(Path(tmp).iterdir()))

    def test_changed_bytes_never_reach_the_elevated_archive_extractor(self):
        # Exercise the actual privileged staging program without sudo or a host write.
        data = b'unreviewed replacement'
        digest = hashlib.sha256(b'published archive').hexdigest()
        temp_dir = tempfile.TemporaryDirectory
        with temp_dir() as testroot, contextlib.ExitStack() as overrides:
            overrides.enter_context(patch.object(os, 'geteuid', return_value=0))
            overrides.enter_context(patch.dict(os.environ, SUDO_UID='1001'))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwuid', return_value=types.SimpleNamespace(pw_name='operator')))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwnam', return_value=types.SimpleNamespace(pw_uid=1001)))
            overrides.enter_context(patch.object(os, 'chdir'))
            overrides.enter_context(patch.object(os, 'umask'))
            overrides.enter_context(patch.object(tempfile, 'TemporaryDirectory', side_effect=lambda **kw: temp_dir(dir=testroot)))
            overrides.enter_context(patch.object(launcher.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(len(data).to_bytes(8, 'big') + data))))
            overrides.enter_context(patch.object(launcher.sys, 'argv', ['', 'wallet-setup', '1001']))
            overrides.enter_context(patch.object(Path, 'lstat', lambda path: types.SimpleNamespace(
                st_uid=0, st_mode=(0o100755 if path.name == 'item17-native' else 0o40755))))
            spawn = overrides.enter_context(patch.object(launcher.subprocess, 'run'))
            with self.assertRaisesRegex(SystemExit, 'digest mismatch'):
                exec(launcher.STAGE, {'fw': digest})
            spawn.assert_not_called()
            self.assertFalse(any(Path(testroot).iterdir()))

    def test_door_and_job_commands_stage_documents_for_the_installed_native_tool(self):
        temp_dir = tempfile.TemporaryDirectory
        with temp_dir() as testroot, contextlib.ExitStack() as overrides:
            overrides.enter_context(patch.object(os, 'geteuid', return_value=0))
            overrides.enter_context(patch.dict(os.environ, SUDO_UID='1001'))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwuid', return_value=types.SimpleNamespace(pw_name='operator')))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwnam', return_value=types.SimpleNamespace(pw_uid=1001)))
            overrides.enter_context(patch.object(os, 'chdir'))
            overrides.enter_context(patch.object(os, 'umask'))
            overrides.enter_context(patch.object(tempfile, 'TemporaryDirectory', side_effect=lambda **kw: temp_dir(dir=testroot)))
            overrides.enter_context(patch('builtins.open', unittest.mock.mock_open()))
            overrides.enter_context(patch.object(Path, 'lstat', lambda path: types.SimpleNamespace(
                st_uid=0, st_mode=(0o100755 if path.name == 'item17-native' else 0o40755))))
            cases = [
                ('door-add', ['door', 'add'], [], b'{"door":"example"}'),
                ('job-add', ['klass', 'add'], [], b'class = "example"'),
                ('door-remove', ['door', 'remove'], ['example'], None),
            ]
            for mode, verb, args, data in cases:
                with self.subTest(mode=mode):
                    blob = len(data).to_bytes(8, 'big') + data if data is not None else b''
                    def invoke(argv, **kwargs):
                        self.assertEqual(argv[0], '/usr/local/lib/trailcam-fw/tools/item17-native')
                        self.assertEqual(argv[1:3], verb)
                        self.assertEqual(argv[4:], ['--operator', 'operator'])
                        if data is None:
                            self.assertEqual(argv[3], 'example')
                        else:
                            self.assertTrue(Path(argv[3]).is_relative_to(testroot))
                            self.assertEqual(Path(argv[3]).read_bytes(), data)
                        return types.SimpleNamespace(returncode=7)
                    with (
                        patch.object(launcher.sys, 'argv', ['', mode, '1001', *args]),
                        patch.object(launcher.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(blob))),
                        patch.object(launcher.subprocess, 'run', side_effect=invoke) as spawn,
                        self.assertRaisesRegex(SystemExit, '^7$'),
                    ):
                        exec(launcher.STAGE, {})
                    spawn.assert_called_once()

    def test_uninstall_needs_no_artifacts_or_network(self):
        with contextlib.ExitStack() as mocks:
            mocks.enter_context(patch.object(launcher, 'RELEASE', {'revision':'local', 'sha256':'digest'}, create=True))
            mocks.enter_context(patch.object(os, 'geteuid', return_value=1001))
            mocks.enter_context(patch('builtins.open', unittest.mock.mock_open()))
            mocks.enter_context(patch.object(os, 'isatty', return_value=True))
            cache = mocks.enter_context(patch.object(launcher, 'cache_dir'))
            fetch = mocks.enter_context(patch.object(launcher, 'prepare'))
            elevated = mocks.enter_context(patch.object(launcher, 'elevate', return_value=0))
            self.assertEqual(launcher.launch('uninstall'), 0)
            cache.assert_not_called()
            fetch.assert_not_called()
            elevated.assert_called_once_with('uninstall', 'local', 'digest', [])

    def test_uid_change_stops_before_staging(self):
        with contextlib.ExitStack() as mocks:
            mocks.enter_context(patch.dict(os.environ, SUDO_UID='1001'))
            mocks.enter_context(patch.object(os, 'geteuid', return_value=0))
            mocks.enter_context(patch.object(os, 'umask'))
            mocks.enter_context(patch.object(os, 'chdir'))
            mocks.enter_context(patch.object(launcher.sys, 'argv', ['', 'wallet-setup', '1002']))
            stage = mocks.enter_context(patch.object(tempfile, 'TemporaryDirectory'))
            with self.assertRaisesRegex(SystemExit, 'invalid native install identity'):
                exec(launcher.STAGE, {})
            stage.assert_not_called()


# Stands in for the release's connector: the same options, exit codes and --keygen output.
CONNECTOR = b'''import json, pathlib, sys
_, option, folder, action = sys.argv
folder = pathlib.Path(folder)
name = json.loads((folder / 'config.json').read_text())['name']
if name == 'no-key': sys.exit(2)
if action == '--keygen':
    (folder / 'key.pem').write_text('key')
    print('trailcam-connector-v1', name, 'PUBLICKEY')
    print('fingerprint 0123 4567 89ab cdef')
elif action == '--check':
    sys.exit(0 if (folder / 'key.pem').exists() else 2)
'''


class Connector(unittest.TestCase):
    """trailcam item17 connector, with the download, the home folder and systemd faked."""

    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.home / '.config').mkdir()
        (self.home / '.config/other.conf').write_text('not ours')
        self.wants = self.home / '.config/systemd/user/default.target.wants/trailcam-connector.service'
        self.fails = ()
        self.running = False
        self.real_run = subprocess.run
        self.out = io.StringIO()
        mocks = self.enterContext(contextlib.ExitStack())
        for target, name, new in (
            (os, 'geteuid', lambda: 1001),
            (os, 'access', lambda *_: True),
            (launcher.pwd, 'getpwuid', lambda _uid: types.SimpleNamespace(pw_dir=str(self.home))),
            (launcher.subprocess, 'run', self.run_program),
        ):
            mocks.enter_context(patch.object(target, name, new))
        self.confirm = mocks.enter_context(patch.object(launcher, 'confirm', return_value=True))
        mocks.enter_context(contextlib.redirect_stdout(self.out))
        self.release(launcher.CONNECTOR_MEMBER, CONNECTOR)
        self.before = self.files()

    def release(self, member, data):
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w') as tar:
            info = tarfile.TarInfo(member)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        blob = archive.getvalue()
        opener = types.SimpleNamespace(open=lambda *_args, **_kwargs: Artifact(blob))
        self.enterContext(patch.object(launcher.urllib.request, 'build_opener', return_value=opener))
        pin = {'revision': 'a' * 40, 'sha256': hashlib.sha256(blob).hexdigest()}
        self.enterContext(patch.object(launcher, 'RELEASE', pin, create=True))

    def run_program(self, argv, **kwargs):
        if argv[:2] != ['/usr/bin/systemctl', '--user']:
            self.assertEqual(argv[0], '/usr/bin/python3')
            return self.real_run(argv, **kwargs)
        action = argv[2]
        if action in self.fails:
            return types.SimpleNamespace(returncode=1)
        if action == 'enable':
            self.wants.parent.mkdir()
            self.wants.symlink_to(self.wants.parent.parent / self.wants.name)
            self.running = 'is-active' not in self.fails
        elif action == 'disable':
            self.wants.unlink(missing_ok=True)
            self.running = False
        return types.SimpleNamespace(returncode=0 if action != 'is-active' or self.running else 3)

    def files(self):
        return sorted(str(p.relative_to(self.home)) for p in self.home.rglob('*'))

    def setup_connector(self, name='laptop', *address):
        return launcher.connector('setup', 'https://approve.example.org', name, *address)

    def test_setup_check_and_removal(self):
        self.assertEqual(self.setup_connector('laptop', '192.0.2.7'), 0)
        self.assertTrue(self.running)
        config = self.home / '.config/trailcam-connector'
        self.assertEqual(config.stat().st_mode & 0o777, 0o700)
        self.assertEqual(json.loads((config / 'config.json').read_text()),
                         {'v': 1, 'origin': 'https://approve.example.org', 'name': 'laptop', 'address': '192.0.2.7'})
        self.assertEqual((self.home / '.local/lib/trailcam-connector/trailcam_connector.py').read_bytes(), CONNECTOR)
        shown = self.out.getvalue()
        self.assertIn('approve_connector.py --enrol trailcam-connector-v1 laptop PUBLICKEY\n', shown)
        self.assertIn('fingerprint 0123 4567 89ab cdef', shown)
        self.assertIn('systemctl restart trailcam-approve-web.service', shown)
        self.assertIn('operator_devices = { laptop = "ADDRESS" }\n', shown)
        self.assertEqual(launcher.connector('check'), 0)
        self.assertEqual(launcher.connector('remove'), 0)
        self.assertFalse(self.running)
        self.assertEqual(self.files(), self.before)
        with self.assertRaisesRegex(ValueError, 'not set up'):
            launcher.connector('check')

    def test_a_second_setup_changes_nothing(self):
        self.setup_connector()
        first = self.files()
        config = (self.home / '.config/trailcam-connector/config.json').read_bytes()
        with self.assertRaisesRegex(ValueError, 'already set up'):
            self.setup_connector('other')
        self.assertEqual(self.files(), first)
        self.assertEqual((self.home / '.config/trailcam-connector/config.json').read_bytes(), config)
        self.assertTrue(self.running)

    def test_a_setup_finished_during_the_question_is_left_alone(self):
        def finish_another_setup():
            self.confirm.side_effect = None
            self.setup_connector('other')
            self.installed = self.files()
            return True

        self.confirm.side_effect = finish_another_setup
        with self.assertRaisesRegex(ValueError, 'already set up'):
            self.setup_connector()
        self.assertEqual(self.files(), self.installed)
        self.assertTrue(self.running)
        self.assertEqual(launcher.connector('check'), 0)
        config = json.loads((self.home / '.config/trailcam-connector/config.json').read_text())
        self.assertEqual(config['name'], 'other')

    def test_a_folder_made_during_the_question_is_left_alone(self):
        for folder in ('.local/lib/trailcam-connector', '.config/trailcam-connector'):
            with self.subTest(folder=folder):
                mine = self.home / folder / 'mine.txt'

                def make_folder():
                    mine.parent.mkdir(parents=True)
                    mine.write_text('not ours')
                    return True

                self.confirm.side_effect = make_folder
                with self.assertRaisesRegex(ValueError, 'already set up'):
                    self.setup_connector()
                self.assertEqual(mine.read_text(), 'not ours')
                mine.unlink()
                mine.parent.rmdir()

    def test_a_failed_step_is_undone_completely(self):
        cases = [('no-key', ()), ('laptop', ('enable',)), ('laptop', ('is-active',)),
                 ('laptop', ('daemon-reload', 'enable', 'disable')), ('laptop', ('is-active', 'disable'))]
        for name, self.fails in cases:
            with self.subTest(name=name, fails=self.fails):
                with self.assertRaisesRegex(ValueError, 'everything was taken back'):
                    self.setup_connector(name)
                self.assertEqual(self.files(), self.before)
                self.assertFalse(self.running)

    def test_a_failed_setup_that_cannot_stop_the_service_says_so(self):
        self.running = True
        self.fails = ('enable', 'disable')
        with self.assertRaisesRegex(ValueError, 'could not stop'):
            self.setup_connector()

    def test_values_the_connector_refuses_stop_before_the_download(self):
        self.enterContext(patch.object(launcher, 'prepare', side_effect=AssertionError('downloaded')))
        for values in (('https://approve.example.org', 'laptop', '999.1.1.1'),
                       ('https://approve.example.org', 'laptop', '192.0.2'),
                       ('https://approve.example.org', 'Laptop'),
                       ('https://approve..example.org', 'laptop'),
                       ('http://approve.example.org', 'laptop')):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError, 'is not a valid'):
                launcher.connector('setup', *values)
        self.assertEqual(self.files(), self.before)

    def test_a_release_without_the_connector_is_named_and_changes_nothing(self):
        self.release('framework/README.md', b'older release')
        with self.assertRaisesRegex(ValueError, 'aaaaaaaaaaaa.* has no YubiKey connector'):
            self.setup_connector()
        self.confirm.assert_not_called()
        self.assertEqual(self.files(), self.before)

    def test_no_or_a_service_that_cannot_be_stopped_deletes_nothing(self):
        self.confirm.return_value = False
        self.assertEqual(self.setup_connector(), 1)
        self.assertEqual(self.files(), self.before)
        self.confirm.return_value = True
        self.setup_connector()
        installed = self.files()
        self.confirm.return_value = False
        self.assertEqual(launcher.connector('remove'), 1)
        self.confirm.return_value = True
        self.fails = ('disable',)
        with self.assertRaisesRegex(ValueError, 'could not stop'):
            launcher.connector('remove')
        self.assertEqual(self.files(), installed)
        self.assertTrue(self.running)


class Confirm(unittest.TestCase):
    def test_the_question_works_on_a_real_terminal(self):
        for typed, expected in ((b'y\n', True), (b'\n', False), (b'no\n', False)):
            with self.subTest(typed=typed):
                ours, terminal = os.openpty()
                real_open = open
                # Not as our controlling terminal: closing it would then hang up this process.
                no_ctty = lambda path, flags: os.open(path, flags | os.O_NOCTTY)
                try:
                    os.write(ours, typed)
                    with (
                        patch('builtins.open', lambda _path, *args, **kw: real_open(
                            os.ttyname(terminal), *args, opener=no_ctty, **kw)),
                        contextlib.redirect_stdout(io.StringIO()),
                    ):
                        self.assertIs(launcher.confirm(), expected)
                finally:
                    os.close(ours)
                    os.close(terminal)


if __name__ == '__main__':
    unittest.main()
