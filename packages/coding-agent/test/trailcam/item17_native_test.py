"""Standalone offline tests for the embedded launcher; no sudo, DNS or host services."""
import contextlib
import hashlib
import importlib.util
import io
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
            overrides.enter_context(patch.dict(os.environ, SUDO_UID='1001'))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwuid', return_value=types.SimpleNamespace(pw_name='operator')))
            overrides.enter_context(patch.object(launcher.pwd, 'getpwnam', return_value=types.SimpleNamespace(pw_uid=1001)))
            overrides.enter_context(patch.object(os, 'chdir'))
            overrides.enter_context(patch.object(os, 'umask'))
            overrides.enter_context(patch.object(tempfile, 'TemporaryDirectory', side_effect=lambda **kw: temp_dir(dir=testroot)))
            overrides.enter_context(patch.object(launcher.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(len(data).to_bytes(8, 'big') + data))))
            overrides.enter_context(patch.object(launcher.sys, 'argv', ['', 'install', '1001']))
            spawn = overrides.enter_context(patch.object(launcher.subprocess, 'run'))
            with self.assertRaisesRegex(SystemExit, 'digest mismatch'):
                exec(launcher.STAGE, {'fw': digest, 'agw': digest})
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
            mocks.enter_context(patch.object(launcher.sys, 'argv', ['', 'install', '1002']))
            stage = mocks.enter_context(patch.object(tempfile, 'TemporaryDirectory'))
            with self.assertRaisesRegex(SystemExit, 'invalid native install identity'):
                exec(launcher.STAGE, {})
            stage.assert_not_called()

    def test_unsupported_host_stops_before_cache_or_elevation(self):
        with patch.object(launcher.platform, 'machine', return_value='aarch64'), patch.object(launcher, 'prepare') as prepare:
            with self.assertRaisesRegex(ValueError, 'Linux x64'):
                launcher.launch('install')
            prepare.assert_not_called()


if __name__ == '__main__':
    unittest.main()
