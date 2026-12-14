"""Native executable transport; platform credentials stay in the runner process.

Legacy: runner.py [--live] (dedicated X_WRITER_SESSION).
Browser profile: runner.py --os-user xwriter_archived_account --handle archived_account
  --workflow-id WORKFLOW --account-id ACCOUNT [--live].
Without --live, only identity verification runs. Each native profile belongs to
its own OS user; no session export or browser-profile copying is performed.
"""
import argparse
import json
import os
import re
import pwd
import subprocess
import sys
import time
import urllib.request
import urllib.error


from writer_profiles import LEGACY_USERS, canonical, linux_user
NATIVE_PATH = '/opt/x-login/bin:/usr/local/bin:/usr/bin:/bin'


class CliFailure(RuntimeError):
    def __init__(self, reason):
        super().__init__('CLI operation stopped; '+reason)
        self.reason = reason


def _failure_reason(text):
    # Inspect in memory only; never return or log provider/session material.
    if re.search(r'\b(401|403)\b|unauthori[sz]ed|not authenticated|log[ -]?in required|session expired|invalid (?:token|session)|authentication', text, re.I):
        return 'authentication-required'
    if re.search(r'suspend|account.{0,30}(?:locked|restricted)|challenge|captcha', text, re.I):
        return 'account-restricted'
    return 'transient'


class Cli:
    def __init__(self, environment=None, execute=subprocess.run, *, os_user=None, handle='main_publisher'):
        try:
            handle = canonical(handle)
        except ValueError:
            raise RuntimeError('Writer profile mismatch') from None
        if os_user and linux_user(handle) != os_user:
            raise RuntimeError('Writer profile mismatch')
        self.handle = handle
        self.execute = execute
        self.last_read = None
        self.prefix = ['twitter']
        if os_user:
            account = pwd.getpwnam(os_user)
            # env -i also clears any environment retained by sudo/runuser policy.
            self.prefix = ['env', '-i', 'HOME='+account.pw_dir, 'USER='+os_user,
                           'LOGNAME='+os_user, 'PATH='+NATIVE_PATH, 'LANG=C.UTF-8',
                           'TWITTER_BROWSER=firefox', 'twitter']
            if pwd.getpwuid(os.geteuid()).pw_name != os_user:
                self.prefix = ['sudo', '-n', 'runuser', '-u', os_user, '--'] + self.prefix
            self.environment = {'PATH': NATIVE_PATH, 'LANG': 'C.UTF-8'}
            return
        environment = dict(os.environ if environment is None else environment)
        try:
            session = json.loads(environment.pop('X_WRITER_SESSION'))
            if set(session) != {'auth_token', 'ct0'} or not all(isinstance(v, str) and v.strip() for v in session.values()):
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise RuntimeError('Dedicated X_WRITER_SESSION is required') from None
        self.environment = {key: environment[key] for key in ('PATH','HOME','LANG','LC_ALL','SYSTEMROOT','TMPDIR') if key in environment} | {'TWITTER_AUTH_TOKEN': session['auth_token'], 'TWITTER_CT0': session['ct0']}

    def command(self, *args):
        if args[0] in ('search','tweet'):
            if self.last_read is not None:
                time.sleep(max(0,40-(time.monotonic()-self.last_read)))
            self.last_read=time.monotonic()
        try:
            result = self.execute([*self.prefix, *args, '--json'], env=self.environment, capture_output=True, text=True, timeout=45)
        except (subprocess.SubprocessError, OSError):
            raise CliFailure('transient') from None
        try:
            value = json.loads(result.stdout)
        except ValueError:
            raise CliFailure(_failure_reason(result.stdout+' '+result.stderr)) from None
        if result.returncode or isinstance(value, dict) and value.get('ok') is False:
            raise CliFailure(_failure_reason(result.stdout+' '+result.stderr))
        return value.get('data', value) if isinstance(value, dict) else value

    def whoami(self):
        value = self.command('whoami')
        user = value.get('user', {})
        return {'id': user.get('id'), 'username': user.get('username') or user.get('screenName')}

    def thread(self, root_id):
        if not re.fullmatch(r'\d+', root_id):
            raise RuntimeError('Invalid native post ID')
        search = self.command('search', f'conversation_id:{root_id} filter:replies', '--to', self.handle, '--type', 'latest', '--max', '100')
        detail = self.command('tweet', root_id, '--max', '100')
        if not isinstance(search, list) or not isinstance(detail, list):
            raise RuntimeError('Unsupported CLI output')
        return {'rootId': root_id, 'search': search, 'detail': detail}

    def reply(self, task):
        if not re.fullmatch(r'\d+', task['inboundId']) or time.time()*1000 >= task['expiresAt']:
            raise RuntimeError('Reply reservation expired')
        value = self.command('reply', task['inboundId'], task['text'])
        if value.get('action') != 'reply' or value.get('replyTo') != task['inboundId'] or not re.fullmatch(r'\d+', str(value.get('id', ''))):
            raise RuntimeError('Unknown reply outcome')
        return value['id']


def _identity(user, expected, handle=None):
    if (not isinstance(user, dict) or not isinstance(expected, dict)
            or not re.fullmatch(r'[0-9]+', str(user.get('id', '')))
            or user.get('id') != expected.get('id')
            or not isinstance(user.get('username'), str)
            or user['username'].lower() != expected.get('username', '').lower()
            or handle and user['username'].lower() != handle):
        raise CliFailure('identity-mismatch')


def run_profile(api, *, os_user, handle, live=False, environment=None, execute=subprocess.run):
    """Run one scoped workflow. Caller binds api(action, body) to workflow/account."""
    return run(api, Cli(environment, execute, os_user=os_user, handle=handle), live)


def _run(api, cli, live=False):
    prepared = api('prepare', {})
    user = cli.whoami()
    _identity(user, prepared['expected'], getattr(cli, 'handle', None))
    api('verified', {'generation': prepared['generation'], 'user': user})
    if not live or prepared.get('active') is False:
        return
    cycle = api('cycle', {})
    _identity(user, cycle['expected'], getattr(cli, 'handle', None))
    context = {'generation': cycle['generation'], 'boundary': cycle['boundary']}
    threads = [cli.thread(root) for root in cycle['rootIds']]
    response = api('ingest', context | {'user': user, 'threads': threads})
    task = response.get('task')
    if not task:
        return
    _identity(cli.whoami(), cycle['expected'], getattr(cli, 'handle', None))
    api('authorize', context | {'id': task['id'], 'lease': task['lease']})
    receipt = {'id': task['id'], 'lease': task['lease']}
    try:
        receipt['publishedId'] = cli.reply(task)
    finally:
        # Failed/missing receipt is unknown in D1, never automatically retried.
        api('receipt', receipt)


def run(api, cli, live=False):
    generation = None
    def tracked(action, body):
        nonlocal generation
        response = api(action, body)
        if action == 'prepare':
            generation = response['generation']
        return response
    try:
        _run(tracked, cli, live)
    except Exception as error:
        # A platform conflict means pause, stale generation, expired reservation or
        # cooldown. Keep that control state; it is not a provider outage.
        if generation and not (isinstance(error, urllib.error.HTTPError) and error.code == 409):
            try:
                reason = getattr(error, 'reason', 'transient')
                if reason not in ('identity-mismatch', 'account-restricted', 'authentication-required'):
                    reason = 'transient'
                api('failed', {'generation': generation, 'reason': reason})
            except Exception:
                pass
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true')
    parser.add_argument('--os-user')
    parser.add_argument('--handle')
    parser.add_argument('--workflow-id', default=os.environ.get('COMMENT_WORKFLOW_ID', 'x-comments'))
    parser.add_argument('--account-id', default=os.environ.get('COMMENT_ACCOUNT_ID'))
    args = parser.parse_args()
    handle = args.handle or next((h for h, u in LEGACY_USERS.items() if u == args.os_user), None)
    if args.os_user and not handle:
        parser.error('--handle is required for a new writer profile')
    handle = handle or 'main_publisher'
    base = os.environ.get('PLATFORM_URL', '').rstrip('/')
    token = os.environ.get('RUNNER_TOKEN', '')
    if not base.startswith('https://') or not token:
        raise RuntimeError('Platform URL and trusted runner credential are required')
    def api(action, body):
        payload = {'workflowId': args.workflow_id} | ({'accountId': args.account_id} if args.account_id else {}) | body
        req = urllib.request.Request(base+'/api/runner/comments-cli/'+action, data=json.dumps(payload).encode(), headers={'User-Agent': 'XOperations/1.0', 'Authorization': 'Bearer '+token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as response:
            return json.load(response)
    run(api, Cli(os_user=args.os_user, handle=handle), live=args.live)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('CLI runner stopped; check platform status and dedicated session.', file=sys.stderr)
        sys.exit(1)
