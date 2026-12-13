"""Shared installation paths and file operations for the agent program."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
import tempfile


HOME = '/home/trailcam'
BUN_HOME = HOME + '/.bun'
BIN = BUN_HOME + '/bin'
BUN = BIN + '/bun'
# Not BIN/trailcam: that is Bun's own link, and `bun add -g` fails with EEXIST when a file sits there.
PROGRAM = BIN + '/trailcam-agent'
PACKAGE = '@thesiclab/trailcam'
PACKAGE_DIR = BUN_HOME + '/install/global/node_modules/' + PACKAGE
ENTRY = PACKAGE_DIR + '/dist/cli.js'
EXTENSION = PACKAGE_DIR + '/extensions/item17'
CONFIG = '/etc/trailcam/agent.json'
LIBEXEC = '/usr/local/libexec/trailcam'
FW = '/usr/local/lib/trailcam-fw'
OPERATOR_SHELL = FW + '/tools/item17-operator-shell'
INSTALL_ENV = {'HOME': HOME, 'BUN_INSTALL': BUN_HOME,
               'PATH': BIN + ':/usr/local/bin:/usr/bin:/bin'}
# Bun's package bin uses /usr/bin/env bun. Pin the interpreter so a session
# can use the installed program without finding Bun in the agent's own PATH.
PROGRAM_SHIM = f'#!/bin/sh\nexec {BUN} --config=/dev/null --no-env-file {ENTRY} "$@"\n'.encode()


def version_arg(version):
    if not re.fullmatch(r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-nightly\.[0-9]{8})?', version):
        raise ValueError('version must be X.Y.Z or X.Y.Z-nightly.YYYYMMDD')
    return version


def bun_add(version):
    return [BUN, 'add', '-g', f'{PACKAGE}@{version}']


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, encoding='utf-8') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise ValueError(f'untrusted configuration: {path}')
        config = json.load(stream)
    if not isinstance(config, dict) or config.get('v') != 1:
        raise ValueError(f'unsupported configuration: {path}')
    return config


def json_bytes(value):
    return (json.dumps(value, indent=2) + '\n').encode()


@contextmanager
def atomic_file(path, mode, owner=None, validate=None):
    """Set file metadata before publication; never edit a package-cache link in place."""
    path = Path(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.', delete=False) as stream:
        temp = Path(stream.name)
        try:
            yield stream
            stream.flush()
            if owner is not None:
                os.fchown(stream.fileno(), *owner)
            os.fchmod(stream.fileno(), mode)
            if validate is not None:
                validate(temp)
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)