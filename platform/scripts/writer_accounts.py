"""Open a writer's own Firefox or verify its public identity with native twitter-cli."""
import argparse
import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone, timedelta

from cloud_agent import post


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'cli'))
from writer_profiles import canonical, linux_user
SCRIPT = str(Path(__file__).resolve())
DESKTOP_PATH = '/opt/x-login/bin:/usr/local/bin:/usr/bin:/bin'
NATIVE_RUNNER = Path(__file__).resolve().parents[1] / 'cli' / 'runner.py'


def active_workflows(plan, now_utc=None):
    """Filter writer workflows using Worker-supplied quiet hours, with HKT fallback."""
    current = now_utc or datetime.now(timezone.utc)
    local_hour = current.astimezone(timezone(timedelta(hours=8))).hour
    result = []
    for workflow in plan.get('workflows', []):
        if 'inQuietHours' in workflow:
            if not workflow['inQuietHours']:
                result.append(workflow)
        elif local_hour >= 6:
            result.append(workflow)
    return result


def serve():
    """Only run workflows the platform currently authorizes, using each writer's own profile."""
    while True:
        ran = False
        try:
            plan = post('/api/runner/writer-plan', {})
            workflows = active_workflows(plan)
            for workflow in workflows:
                ran = True
                handle = canonical(workflow['handle'])
                completed = subprocess.run([
                    sys.executable, '-B', str(NATIVE_RUNNER), '--live',
                    '--handle', handle, '--os-user', linux_user(handle),
                    '--workflow-id', workflow['workflowId'], '--account-id', workflow['accountId'],
                ], check=False)
                if completed.returncode:
                    print('@' + handle + ' 留言流程未完成；請查看該帳號狀態。', flush=True)
                time.sleep(60)
        except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            print('無法取得雲端留言工作', type(error).__name__, flush=True)
        time.sleep(60 if ran else 120)


def account_command(handle, desktop=False):
    name = linux_user(handle)
    try:
        account = pwd.getpwnam(name)
    except KeyError:
        subprocess.run(['sudo', '-n', 'useradd', '-m', '-U', '-s', '/usr/sbin/nologin', name], check=True)
        account = pwd.getpwnam(name)
        subprocess.run(['sudo', '-n', 'chmod', '700', account.pw_dir], check=True)
    args = ['sudo', '-n', 'runuser', '-u', name, '--', 'env', '-i',
            'HOME=' + account.pw_dir, 'USER=' + name, 'LOGNAME=' + name,
            'PATH=' + DESKTOP_PATH, 'LANG=C.UTF-8', 'TWITTER_BROWSER=firefox']
    if desktop:
        display = os.environ['DISPLAY']
        subprocess.run(['xhost', '+SI:localuser:' + name], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True)
        args.append('DISPLAY=' + display)
    return args


def native_whoami(handle):
    if pwd.getpwuid(os.getuid()).pw_name != linux_user(handle):
        raise RuntimeError('Unexpected profile owner')
    # Debian Firefox ESR and twitter-cli use different default profile roots.
    new = Path.home() / '.config/mozilla/firefox'
    old = Path.home() / '.mozilla/firefox'
    if (new / 'profiles.ini').is_file() and not old.exists() and not old.is_symlink():
        old.parent.mkdir(exist_ok=True)
        old.symlink_to('../.config/mozilla/firefox', target_is_directory=True)
    os.execv('/opt/x-login/bin/twitter', ['twitter', 'whoami', '--json'])


def identity(handle, result):
    report = {'expectedHandle': handle, 'status': 'unavailable'}
    if result.returncode:
        return report
    try:
        value = json.loads(result.stdout)
        user = value['data']['user']
        username = user['username']
        user_id = str(user['id'])
        if not value.get('ok') or not isinstance(username, str) or not user_id.isascii() or not user_id.isdecimal():
            return report
        if username.casefold() != handle:
            return {**report, 'status': 'mismatch'}
        return {**report, 'status': 'verified', 'username': username, 'userId': user_id}
    except (TypeError, ValueError, KeyError):
        return report


def verify(handle):
    handle = canonical(handle)
    try:
        command = account_command(handle) + ['/usr/bin/python3', '-B', SCRIPT, 'native', handle]
        result = subprocess.run(command, capture_output=True, text=True, timeout=100)
        report = identity(handle, result)
    except (OSError, KeyError, subprocess.SubprocessError):
        report = {'expectedHandle': handle, 'status': 'unavailable'}
    response = post('/api/runner/account-cli-identity', report)
    return response['cliIdentity']['status']


def open_login(handle):
    command = account_command(handle, desktop=True)
    subprocess.Popen(command + ['firefox-esr', '--no-remote', '--new-window', 'https://x.com/i/flow/login'],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def writer_handles():
    return list(dict.fromkeys(canonical(row['handle']) for row in post('/api/runner/writer-plan', {})['writers']))


def panel():
    import tkinter as tk
    from tkinter import ttk

    win = tk.Tk()
    win.title('發送帳號 · twitter-cli')
    frame = ttk.Frame(win, padding=15)
    frame.pack()
    ttk.Label(frame, text='發送帳號 · twitter-cli', font=('sans-serif', 15)).pack(anchor='w')
    ttk.Label(frame, text='登入後，按「核對身分」將結果更新到營運台。').pack(anchor='w', pady=6)

    def add_row(handle):
        row = ttk.Frame(frame)
        row.pack(fill='x', pady=4)
        status = tk.StringVar(value='')
        ttk.Label(row, text='@' + handle, width=16).pack(side='left')
        def login():
            try:
                open_login(handle)
                status.set('請在 Firefox 登入')
            except (OSError, KeyError, subprocess.SubprocessError):
                status.set('無法開啟此帳號的 Firefox')
        def check():
            btn.state(['disabled'])
            status.set('核對中…')
            def work():
                try:
                    outcome = verify(handle)
                    message = {'verified': '已核對 @' + handle, 'unavailable': '尚未核對，請檢查登入',
                               'mismatch': '登入帳號不符'}[outcome]
                except Exception:
                    message = '無法更新營運台'
                win.after(0, lambda: (status.set(message), btn.state(['!disabled'])))
            threading.Thread(target=work, daemon=True).start()
        ttk.Button(row, text='登入 X', command=login).pack(side='left', padx=4)
        btn = ttk.Button(row, text='核對身分', command=check)
        btn.pack(side='left', padx=4)
        ttk.Label(row, textvariable=status, width=23).pack(side='left')
    rows = {}
    def refresh():
        try:
            for handle in writer_handles():
                if handle not in rows:
                    add_row(handle)
                    rows[handle] = True
        except (OSError, KeyError, ValueError, RuntimeError):
            pass
        win.after(60000, refresh)
    refresh()
    win.mainloop()


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('action', choices=['native', 'check', 'check-both', 'panel', 'serve'])
    cli.add_argument('handle', type=canonical, nargs='?')
    args = cli.parse_args()
    if args.action in ('native', 'check') and not args.handle:
        cli.error('handle required')
    if args.action == 'native':
        native_whoami(args.handle)
    elif args.action == 'panel':
        panel()
    elif args.action == 'serve':
        serve()
    else:
        handles = writer_handles() if args.action == 'check-both' else [args.handle]
        for index, handle in enumerate(handles):
            if index:
                time.sleep(40)
            try:
                print('@' + handle, verify(handle), flush=True)
            except Exception:
                print('@' + handle, 'could not update platform', file=sys.stderr, flush=True)
