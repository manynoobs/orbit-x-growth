#!/usr/bin/python3
"""Registered reader profiles. The privileged entry point accepts no credentials."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys

REGISTRY = Path('/var/lib/x-reader/profiles.json')
SCRIPT = Path(__file__).resolve()


def canonical(handle):
    handle = str(handle).lstrip('@').lower()
    if not re.fullmatch(r'[a-z0-9_]{1,15}', handle) or handle == 'main_publisher':
        raise ValueError('Invalid reader identity')
    return handle


def linux_user(handle):
    handle = canonical(handle)
    return 'xreader' if handle == 'legacy_reader' else 'xr_' + hashlib.sha256(handle.encode()).hexdigest()[:16]


def validate(row):
    handle = canonical(row['handle'])
    if row.get('linuxUser') != linux_user(handle) or not isinstance(row.get('accountId'), str) or not row['accountId']:
        raise ValueError('Invalid reader mapping')
    if row.get('status') not in ('pending', 'verified', 'removed'):
        raise ValueError('Invalid reader status')
    if row['status'] == 'verified' and (row.get('actualHandle') != handle or not row.get('verifiedAt')):
        raise ValueError('Reader verification missing')
    return {key: row.get(key) for key in ('accountId', 'handle', 'linuxUser', 'status', 'actualHandle', 'verifiedAt')}


def profiles(path=None):
    path = Path(path or REGISTRY)
    if not path.exists():
        return []
    info = path.stat()
    if info.st_uid != 0 or info.st_mode & 0o022 or path.is_symlink():
        raise RuntimeError('Reader registry must be root owned')
    return [validate(row) for row in json.loads(path.read_text())]


def resolve_profile(handle, allow_pending=False):
    handle = canonical(handle)
    rows = profiles()
    row = next((r for r in rows if r['handle'] == handle), None)
    # Existing isolated reader remains usable before the registry's first sync.
    if row is None and handle == 'legacy_reader':
        return {'handle': handle, 'linuxUser': 'xreader', 'status': 'verified'}
    if not row or row['status'] == 'removed' or (not allow_pending and row['status'] != 'verified'):
        raise RuntimeError('Reader onboarding pending')
    return row


def assert_profile(handle, allow_pending=False):
    row = resolve_profile(handle, allow_pending)
    if pwd.getpwuid(os.geteuid()).pw_name != row['linuxUser']:
        raise RuntimeError('Reader profile mismatch')
    return row


def selected(account_id):
    row = next((r for r in profiles() if r['accountId'] == account_id), None)
    if not row or row['status'] == 'removed':
        raise RuntimeError('Reader is not registered')
    return row


def clean_env():
    return {'PATH': '/opt/x-login/bin:/usr/local/bin:/usr/sbin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}


def user_command(row, args, display=None):
    user = row['linuxUser']
    home = pwd.getpwnam(user).pw_dir
    return ['runuser', '-u', user, '--', 'env', '-i', 'HOME=' + home,
            'PATH=/opt/x-login/bin:/usr/local/bin:/usr/bin:/bin', 'LANG=C.UTF-8',
            'TWITTER_BROWSER=firefox', *(['DISPLAY=' + display] if display else []), *args]


def whoami(row):
    assert_profile(row['handle'], allow_pending=True)
    modern = Path.home() / '.config/mozilla/firefox'
    legacy = Path.home() / '.mozilla/firefox'
    if (modern / 'profiles.ini').is_file() and not legacy.exists():
        legacy.parent.mkdir(exist_ok=True)
        legacy.symlink_to('../.config/mozilla/firefox', target_is_directory=True)
    from collect_sources import Reader
    from twitter_cli.cli import _get_client
    with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
        client = _get_client({'rateLimit': {'maxRetries': 0, 'requestDelay': 0, 'maxCount': 20}}, quiet=True)
        reader = Reader(client, row['handle'], Path.home() / '.local/state/x-reader')
        reader.verify()
    return {'actualHandle': row['handle']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['sync', 'setup', 'open', 'verify', 'whoami'])
    parser.add_argument('account_id', nargs='?')
    parser.add_argument('--display', default=':1')
    args = parser.parse_args()
    if args.action == 'whoami':
        print(json.dumps(whoami(selected(args.account_id))))
        return
    if os.geteuid() != 0:
        raise RuntimeError('Profile helper requires root')
    if args.action == 'sync':
        rows = [validate(r) for r in json.load(sys.stdin)]
        if len({r['handle'] for r in rows}) != len(rows) or len({r['accountId'] for r in rows}) != len(rows):
            raise ValueError('Duplicate profile')
        REGISTRY.parent.mkdir(parents=True, exist_ok=True, mode=0o711)
        # Read-only workers can traverse to the public handle list under a private umask.
        REGISTRY.parent.chmod(0o711)
        temp = REGISTRY.with_suffix('.tmp')
        temp.write_text(json.dumps(rows))
        temp.chmod(0o644)
        temp.replace(REGISTRY)
        return
    row = selected(args.account_id)
    if args.action == 'setup':
        try:
            pwd.getpwnam(row['linuxUser'])
        except KeyError:
            subprocess.run(['useradd', '--create-home', '--shell', '/usr/sbin/nologin', row['linuxUser']], check=True, env=clean_env())
        return
    if args.action == 'open':
        if not re.fullmatch(r':\d+(\.\d+)?', args.display):
            raise ValueError('Invalid display')
        subprocess.Popen(user_command(row, ['firefox-esr', '--no-remote', '--new-window', 'https://x.com/i/flow/login'], args.display),
                         env=clean_env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        return
    result = subprocess.run(user_command(row, ['/opt/x-login/bin/python', '-B', str(SCRIPT), 'whoami', row['accountId']]),
                            env=clean_env(), capture_output=True, text=True, timeout=180, check=True)
    actual = json.loads(result.stdout)['actualHandle']
    if actual != row['handle']:
        raise RuntimeError('Reader identity mismatch')
    print(json.dumps({'actualHandle': actual}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Reader profile action failed.', file=sys.stderr)
        raise SystemExit(1)
