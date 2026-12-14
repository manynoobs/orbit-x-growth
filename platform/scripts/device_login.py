#!/usr/bin/env python3
"""Independent trusted-cloud daemon; never forwards auth.json or CLI output."""
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import time
import urllib.request
from urllib.parse import urlsplit

ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
CODE = re.compile(r'\b(?:[A-Z0-9]{4,8}-){1,2}[A-Z0-9]{4,8}\b')


def parse_device(text):
    text = ANSI.sub('', text)
    urls = re.findall(r'https://[^\s<>"\x1b]+', text)
    for url in urls:
        url = url.rstrip(').,')
        parts = urlsplit(url)
        if parts.scheme == 'https' and parts.netloc == 'auth.openai.com':
            code = CODE.search(text)
            if code:
                return {'url': url, 'code': code.group()}
    return None


def login(job, report, home, executable='codex', output_timeout=45, clock=time.monotonic):
    binary = shutil.which(executable)
    if not binary:
        report({'state': 'failed'})
        return
    home = str(Path(home).resolve())
    Path(home).mkdir(parents=True, exist_ok=True, mode=0o700)
    # Keep account credentials isolated from the daemon's own home and API keys.
    env = {'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
           'HOME': home, 'CODEX_HOME': home, 'TERM': 'dumb', 'NO_COLOR': '1'}
    deadline = clock() + max(0, (job['expiresAt'] / 1000 - time.time()))
    output_deadline = min(deadline, clock() + output_timeout)
    process = None
    selector = selectors.DefaultSelector()
    try:
        process = subprocess.Popen([binary, 'login', '--device-auth'], env=env,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        selector.register(process.stdout, selectors.EVENT_READ)
        buffer = ''
        sent = False
        while clock() < deadline:
            if not sent and clock() >= output_deadline:
                raise TimeoutError()
            for key, _ in selector.select(timeout=0.25):
                chunk = os.read(key.fileobj.fileno(), 4096)
                if chunk:
                    buffer = (buffer + chunk.decode('utf-8', errors='replace'))[-16384:]
                    found = parse_device(buffer)
                    if found and not sent:
                        report({'state': 'pending', **found})
                        sent = True
                else:
                    selector.unregister(key.fileobj)
            if process.poll() is not None:
                if process.returncode != 0 or not sent:
                    raise RuntimeError()
                status = subprocess.run([binary, 'login', 'status'], env=env,
                                        capture_output=True, timeout=15)
                output = (status.stdout + status.stderr).decode('utf-8', errors='replace')
                if status.returncode != 0 or 'logged in using chatgpt' not in output.lower():
                    raise RuntimeError()
                report({'state': 'connected'})
                return
        raise TimeoutError()
    except Exception:
        # No exception text or subprocess output may enter logs or platform state.
        report({'state': 'failed'})
    finally:
        selector.close()
        if process and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if process and process.stdout:
            process.stdout.close()


def main():
    base = os.environ['PLATFORM_URL'].rstrip('/')
    if urlsplit(base).scheme != 'https':
        raise SystemExit('PLATFORM_URL requires HTTPS')
    token = os.environ['RUNNER_TOKEN']
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = urllib.request.build_opener(NoRedirect())
    home = os.environ['DEVICE_CODEX_HOME']

    def request(body):
        req = urllib.request.Request(base + '/api/runner/device',
              data=json.dumps(body).encode(), method='POST',
              headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'User-Agent': 'XOperations/1.0'})
        with opener.open(req, timeout=20) as response:
            return json.load(response)

    while True:
        try:
            job = request({}).get('job')
            if job:
                login(job, lambda data: request({'claim': job['claim'], **data}), home,
                      executable=os.environ.get('CODEX_BIN', 'codex'))
        except Exception:
            pass
        time.sleep(60)


if __name__ == '__main__':
    main()
