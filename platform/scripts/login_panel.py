#!/usr/bin/python3
"""Unprivileged private-desktop bridge. Only this process holds the runner token."""
import json
import os
from pathlib import Path
import subprocess
import threading
import tkinter as tk
from tkinter import ttk
from cloud_agent import post
from reader_profile import validate

HELPER = '/opt/x-operations/reader_profile.py'


def helper(action, account_id=None):
    command = ['sudo', '-n', HELPER, action]
    if account_id is not None:
        command.append(account_id)
    if action == 'open':
        command += ['--display', os.environ.get('DISPLAY', ':1')]
    return subprocess.run(command, input=None, capture_output=True, text=True, timeout=180,
                          env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}, check=True)


def sync():
    rows = [validate(row) for row in post('/api/runner/readers', {}).get('readers', [])]
    subprocess.run(['sudo', '-n', HELPER, 'sync'], input=json.dumps(rows), capture_output=True,
                   text=True, timeout=20, env={'PATH': '/usr/bin:/bin'}, check=True)
    return rows


def open_reader(account_id):
    rows = sync()
    profile = next(row for row in rows if row['accountId'] == account_id and row['status'] != 'removed')
    helper('setup', account_id)
    env = {'PATH': '/usr/bin:/bin', 'DISPLAY': os.environ.get('DISPLAY', ':1')}
    if 'XAUTHORITY' in os.environ:
        env['XAUTHORITY'] = os.environ['XAUTHORITY']
    subprocess.run(['xhost', '+SI:localuser:' + profile['linuxUser']], env=env,
                   capture_output=True, timeout=15, check=True)
    helper('open', account_id)


def main():
    window = tk.Tk()
    window.title('X 唯讀帳號登入')
    window.geometry('760x420+40+40')
    frame = ttk.Frame(window, padding=20)
    frame.pack(fill='both', expand=True)
    ttk.Label(frame, text='已登記的 X reader', font=('sans-serif', 17)).pack(anchor='w')
    ttk.Label(frame, text='先在工作區新增唯讀帳號，再重新整理。登入 X 後按核對帳號。').pack(anchor='w', pady=10)
    status = tk.StringVar(value='')
    rows_frame = ttk.Frame(frame)
    rows_frame.pack(fill='both', expand=True)
    busy = False

    def run(work, done):
        nonlocal busy
        if busy:
            return
        busy = True
        status.set('處理中，核對會遵守每次讀取至少相隔 40 秒…')
        def background():
            try:
                result, error = work(), None
            except Exception:
                result, error = None, '操作未完成，請核對登入或連線狀態。'
            def finish():
                nonlocal busy
                busy = False
                if error:
                    status.set(error)
                else:
                    done(result)
            window.after(0, finish)
        threading.Thread(target=background, daemon=True).start()

    def render(rows):
        for child in rows_frame.winfo_children():
            child.destroy()
        for profile in rows:
            if profile['status'] == 'removed':
                continue
            row = ttk.Frame(rows_frame)
            row.pack(fill='x', pady=7)
            ident = profile['accountId']
            ttk.Label(row, text='@' + profile['handle'], width=20).pack(side='left')
            ttk.Label(row, text='已核對' if profile['status'] == 'verified' else '待登入核對', width=12).pack(side='left')
            def login(account_id=ident):
                run(lambda: open_reader(account_id), lambda _: status.set('請在新開的 Firefox 視窗登入指定帳號。'))
            def verify(account_id=ident):
                def work():
                    sync()
                    actual = json.loads(helper('verify', account_id).stdout)
                    post('/api/runner/readers/verify', {'accountId': account_id, **actual})
                    return sync()
                run(work, lambda rows: (render(rows), status.set('帳號已核對，現在可供唯讀流程使用。')))
            ttk.Button(row, text='登入 X', command=login).pack(side='left', padx=4)
            def remove(account_id=ident):
                def work():
                    post('/api/runner/readers/remove', {'accountId': account_id})
                    return sync()
                run(work, lambda rows: (render(rows), status.set('已停用此 reader。')))
            ttk.Button(row, text='核對帳號', command=verify).pack(side='left', padx=4)
            ttk.Button(row, text='停用', command=remove).pack(side='left', padx=4)
        status.set('已更新登記名單。')

    ttk.Button(frame, text='重新整理名單', command=lambda: run(sync, render)).pack(anchor='w', pady=8)
    ttk.Label(frame, textvariable=status, wraplength=700).pack(anchor='w', pady=8)
    run(sync, render)
    window.mainloop()


if __name__ == '__main__':
    main()
