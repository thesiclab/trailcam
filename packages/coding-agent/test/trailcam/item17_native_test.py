"""Standalone offline tests for the embedded launcher; no sudo, DNS or host services."""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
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

    def test_prepare_seals_nothing_and_never_invokes_sudo(self):
        source, binary = b'framework release', b'gateway'
        sha = lambda payload: hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as home, contextlib.ExitStack() as mocks:
            mocks.enter_context(patch.object(launcher, 'supported'))
            mocks.enter_context(patch.object(os, 'geteuid', return_value=1001))
            mocks.enter_context(patch.object(launcher.pwd, 'getpwuid', return_value=types.SimpleNamespace(pw_dir=home)))
            mocks.enter_context(patch.object(launcher, 'GATEWAY', ('agw', 'https://example.org/agentgateway', sha(binary), 9)))
            mocks.enter_context(patch.object(launcher, 'RELEASE', {'revision': 'test-release', 'sha256': sha(source)}, create=True))
            real_prepare = launcher.prepare
            def fetch(url, timeout):
                return Artifact(binary if url.endswith('agentgateway') else source)
            mocks.enter_context(patch.object(launcher, 'prepare', side_effect=lambda cache, item: real_prepare(cache, item, fetch)))
            sudo = mocks.enter_context(patch.object(launcher.subprocess, 'Popen'))
            self.assertEqual(launcher.launch('prepare'), 0)
            sudo.assert_not_called()
            self.assertEqual({p.read_bytes() for p in Path(home).rglob('*') if p.is_file()}, {source, binary})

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
            overrides.enter_context(patch.object(launcher.pwd, 'getpwnam', return_value=types.SimpleNamespace(pw_uid=1001)))
            overrides.enter_context(patch.object(os, 'chdir'))
            overrides.enter_context(patch.object(os, 'umask'))
            overrides.enter_context(patch.object(tempfile, 'TemporaryDirectory', side_effect=lambda **kw: temp_dir(dir=testroot)))
            overrides.enter_context(patch.object(launcher.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(len(data).to_bytes(8, 'big') + data))))
            overrides.enter_context(patch.object(launcher.sys, 'argv', ['', 'install', 'operator']))
            spawn = overrides.enter_context(patch.object(launcher.subprocess, 'run'))
            with self.assertRaisesRegex(SystemExit, 'digest mismatch'):
                exec(launcher.STAGE, {'fw': digest, 'agw': digest})
            spawn.assert_not_called()
            self.assertFalse(any(Path(testroot).iterdir()))

    def test_uninstall_needs_no_artifacts_or_network(self):
        with contextlib.ExitStack() as mocks:
            mocks.enter_context(patch.object(launcher, 'RELEASE', {'revision':'local', 'sha256':'digest'}, create=True))
            mocks.enter_context(patch.object(os, 'geteuid', return_value=1001))
            mocks.enter_context(patch('builtins.open', unittest.mock.mock_open()))
            mocks.enter_context(patch.object(os, 'isatty', return_value=True))
            cache = mocks.enter_context(patch.object(launcher, 'cache_dir'))
            fetch = mocks.enter_context(patch.object(launcher, 'prepare'))
            elevated = mocks.enter_context(patch.object(launcher, 'elevate', return_value=0))
            self.assertEqual(launcher.launch('uninstall', '--operator', 'agent'), 0)
            cache.assert_not_called()
            fetch.assert_not_called()
            elevated.assert_called_once_with('uninstall', 'local', 'digest', [], 'agent')

    def stage(self, argv, users, sudo_uid='1001'):
        """Run the privileged staging program with a fake account table; returns the commands it would run."""
        source, gateway = b'published archive', b'gateway'
        sha = lambda payload: hashlib.sha256(payload).hexdigest()
        def getpwnam(name):
            if name not in users:
                raise KeyError(name)
            return types.SimpleNamespace(pw_name=name, pw_uid=users[name])
        temp_dir = tempfile.TemporaryDirectory
        stdin = b''.join(len(b).to_bytes(8, 'big') + b for b in (source, gateway))
        with temp_dir() as testroot, contextlib.ExitStack() as mocks:
            mocks.enter_context(patch.dict(os.environ, SUDO_UID=sudo_uid))
            mocks.enter_context(patch.object(os, 'geteuid', return_value=0))
            mocks.enter_context(patch.object(os, 'umask'))
            mocks.enter_context(patch.object(os, 'chdir'))
            mocks.enter_context(patch.object(launcher.pwd, 'getpwnam', side_effect=getpwnam))
            mocks.enter_context(patch.object(launcher.pwd, 'getpwuid', side_effect=AssertionError('no uid lookup')))
            mocks.enter_context(patch.object(tempfile, 'TemporaryDirectory', side_effect=lambda **kw: temp_dir(dir=testroot)))
            mocks.enter_context(patch.object(launcher.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(stdin))))
            mocks.enter_context(patch.object(launcher.sys, 'argv', ['', *argv]))
            spawn = mocks.enter_context(patch.object(launcher.subprocess, 'run'))
            spawn.return_value.returncode = 0
            with self.assertRaises(SystemExit) as done:
                exec(launcher.STAGE, {'fw': sha(source), 'agw': sha(gateway), 'open': unittest.mock.mock_open()})
            return done.exception.code, [c.args[0] for c in spawn.call_args_list]

    def test_stage_installs_for_the_named_operator_not_the_sudo_caller(self):
        code, runs = self.stage(['install', 'agent'], {'alex': 1001, 'agent': 1002})
        self.assertEqual(code, 0)
        native = runs[-1]
        self.assertTrue(native[0].endswith('framework/tools/item17-native'))
        self.assertEqual(native[1:4], ['install', '--operator', 'agent'])

    def test_stage_refuses_root_or_unknown_operator_before_staging(self):
        for users, message in (({'root': 0}, 'must not be root'), ({}, 'no such operator')):
            with self.subTest(message=message):
                code, runs = self.stage(['install', 'root'], users)
                self.assertIn(message, code)
                self.assertEqual(runs, [])

    def test_unsupported_host_stops_before_cache_or_elevation(self):
        with patch.object(launcher.platform, 'machine', return_value='aarch64'), patch.object(launcher, 'prepare') as prepare:
            with self.assertRaisesRegex(ValueError, 'Linux x64'):
                launcher.launch('install')
            prepare.assert_not_called()


class DoorCommands(unittest.TestCase):
    def test_door_file_is_read_as_the_user_and_streamed(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp, 'open-webui.json')
            f.write_bytes(b'{"door": "open-webui"}')
            self.assertEqual(launcher.door_args(['door', 'add', str(f)]), (['door', 'add', '-'], b'{"door": "open-webui"}'))
            fifo = Path(tmp, 'fifo')
            os.mkfifo(fifo)
            with self.assertRaisesRegex(ValueError, 'regular'):
                launcher.door_args(['door', 'add', str(fifo)])
            f.write_bytes(b'x' * 65537)
            with self.assertRaisesRegex(ValueError, '64 KiB'):
                launcher.door_args(['door', 'add', str(f)])

    def test_only_the_door_commands_reach_root(self):
        ok = [['door', 'remove', 'open-webui'], ['door', 'doctor'],
              ['seal', 'api', '--for', 'api.example.com', '--test', '/v1/me'],
              ['seal', 'api', '--for', 'api.example.com', '--test', '/v1/me', '--header', 'X-Api-Key']]
        for args in ok:
            self.assertEqual(launcher.door_args(args), (args, None))
        for args in (['door', 'remove', '../x'], ['door', 'install'], ['seal', 'api', '--for', 'h', '--test', '/x y'],
                     ['seal', 'api', '--for', 'h', '--test', '/x', '--simulate', 'y'], ['door', 'doctor', '--root']):
            with self.assertRaisesRegex(ValueError, 'usage'):
                launcher.door_args(args)

    def test_door_refuses_root_and_runs_the_installed_tool_through_sudo(self):
        with patch.object(os, 'geteuid', return_value=0), patch.object(launcher.subprocess, 'Popen') as sudo:
            with self.assertRaisesRegex(ValueError, 'your own user'):
                launcher.door(['door', 'doctor'])
            sudo.assert_not_called()
        compile(launcher.DOOR_STAGE, 'door-stage', 'exec')
        self.assertIn("'/usr/local/lib/trailcam-fw'", launcher.DOOR_STAGE)


class Connector(unittest.TestCase):
    """trailcam item17 connector: the pinned release's connector as a user service; no sudo."""

    def setUp(self):
        import tarfile
        self.home = self.enterContext(tempfile.TemporaryDirectory())
        self.paths = launcher.connector_paths(self.home)
        self.ran = []
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w') as tar:
            data = b'#!/usr/bin/python3 -I\nprint("connector")\n'
            info = tarfile.TarInfo(launcher.CONNECTOR_MEMBER)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        cached = Path(self.home, 'release.tar')
        cached.write_bytes(archive.getvalue())
        mocks = self.enterContext(contextlib.ExitStack())
        mocks.enter_context(patch.object(os, 'geteuid', return_value=1001))
        mocks.enter_context(patch.object(launcher.pwd, 'getpwuid', return_value=types.SimpleNamespace(pw_dir=self.home)))
        mocks.enter_context(patch.object(launcher, 'RELEASE', {'revision': 'r' * 40, 'sha256': 'x'}, create=True))
        mocks.enter_context(patch.object(launcher, 'prepare', return_value=cached))
        mocks.enter_context(patch.object(launcher.os, 'access', return_value=True))
        self.confirm = mocks.enter_context(patch.object(launcher, 'confirm', return_value=True))
        self.status = 0
        mocks.enter_context(patch.object(launcher.subprocess, 'run', side_effect=self.run_cmd))
        mocks.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def run_cmd(self, argv, **_kw):
        self.ran.append(argv)
        return types.SimpleNamespace(returncode=self.status if 'is-active' in argv else 0)

    def test_setup_installs_the_release_connector_as_a_user_service_and_remove_undoes_it(self):
        self.assertEqual(launcher.connector(['setup', 'https://approve.example.org', 'laptop', '100.64.0.1']), 0)
        self.assertEqual(self.paths['script'].read_bytes(), b'#!/usr/bin/python3 -I\nprint("connector")\n')
        self.assertEqual(json.loads((self.paths['config'] / 'config.json').read_text()),
                         {'v': 1, 'origin': 'https://approve.example.org', 'name': 'laptop', 'address': '100.64.0.1'})
        self.assertIn('%h/.local/lib/trailcam-connector/trailcam_connector.py', self.paths['unit'].read_text())
        self.assertIn(['/usr/bin/python3', '-I', str(self.paths['script']), '--keygen'], self.ran)
        self.assertIn(['/usr/bin/systemctl', '--user', 'enable', '--now', 'trailcam-connector.service'], self.ran)
        self.assertFalse(any('sudo' in a for argv in self.ran for a in argv))
        with self.assertRaisesRegex(ValueError, 'already set up'):
            launcher.connector(['setup', 'https://approve.example.org', 'laptop'])
        self.assertEqual(launcher.connector(['remove']), 0)
        self.assertFalse(any(os.path.lexists(p) for p in self.paths.values()))

    def test_a_failed_test_takes_everything_back(self):
        self.status = 3
        with self.assertRaisesRegex(ValueError, 'not running'):
            launcher.connector(['setup', 'https://approve.example.org', 'laptop'])
        self.assertFalse(any(os.path.lexists(p) for p in self.paths.values()))

    def test_bad_arguments_root_and_a_no_answer_change_nothing(self):
        for args in (['setup', 'http://approve.example.org', 'laptop'], ['setup', 'https://approve.example.org', 'Laptop'],
                     ['setup', 'https://approve.example.org', 'laptop', 'not-an-ip'], ['enable']):
            with self.subTest(args=args), self.assertRaisesRegex(ValueError, 'usage'):
                launcher.connector(args)
        self.confirm.return_value = False
        self.assertEqual(launcher.connector(['setup', 'https://approve.example.org', 'laptop']), 1)
        with patch.object(os, 'geteuid', return_value=0), self.assertRaisesRegex(ValueError, 'not as root'):
            launcher.connector(['remove'])
        self.assertFalse(any(os.path.lexists(p) for p in self.paths.values()))
        self.assertEqual(self.ran, [])


if __name__ == '__main__':
    unittest.main()
