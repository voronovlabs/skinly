#!/usr/bin/env python3
"""Interactive backend-only secret provisioning. Never accepts a key argument."""
import argparse
import getpass
import os
from pathlib import Path
import re
import sys
import tempfile
import warnings

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--file', default='.env.openai')
    args = parser.parse_args()
    if not sys.stdin.isatty():
        raise SystemExit('Interactive terminal required; no key was read.')
    destination = Path(args.file).absolute()
    if destination.is_symlink():
        raise SystemExit('Refusing a symlink destination.')
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        key = getpass.getpass('OpenAI API key (hidden): ')
    if not re.fullmatch(r'sk-[A-Za-z0-9_-]{20,}', key):
        raise SystemExit('Invalid key format; file unchanged.')
    fd, temporary = tempfile.mkstemp(prefix='.openai-key-', dir=destination.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as out:
            out.write('OPENAI_API_KEY=' + key + '\n')
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, destination)
    finally:
        key = ''
        if os.path.exists(temporary): os.unlink(temporary)
    print('Backend secret file updated (0600). No services restarted.')

if __name__ == '__main__':
    main()
