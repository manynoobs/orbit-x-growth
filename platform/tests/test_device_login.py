import importlib.util
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch, MagicMock
import io

spec = importlib.util.spec_from_file_location('device_login', Path(__file__).parents[1] / 'scripts/device_login.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class DeviceLoginTest(unittest.TestCase):
    def test_links(self):
        self.assertEqual(m.parse_device('\x1b[32mhttps://auth.openai.com/codex/device\nAAAA-BBBB')['code'], 'AAAA-BBBB')
        for url in ['https://auth.openai.com.evil.test/device', 'https://evil.test/', 'http://auth.openai.com/device', 'https://auth.openai.com@evil.test/device']:
            self.assertIsNone(m.parse_device(url + '\nAAAA-BBBB'))

    def run_fake(self, body, timeout=1):
        with tempfile.TemporaryDirectory() as tmp:
            cli = Path(tmp) / 'fake-codex'
            cli.write_text('#!/usr/bin/env python3\n' + body)
            cli.chmod(0o700)
            reports = []
            m.login({'expiresAt': (time.time()+3)*1000}, reports.append,
                    str(Path(tmp)/'isolated'), str(cli), output_timeout=timeout)
            return reports

    def test_success_and_minimal_env(self):
        reports = self.run_fake("""import sys, os
assert 'OPENAI_API_KEY' not in os.environ
assert os.environ['HOME'] == os.environ['CODEX_HOME']
if sys.argv[-1] == 'status':
 print('Logged in using ChatGPT')
else:
 print('https://auth.openai.com/codex/device\\nAAAA-BBBB', flush=True)
""")
        self.assertEqual([r['state'] for r in reports], ['pending', 'connected'])

    def test_daemon_transport_and_binary(self):
        response = MagicMock()
        response.__enter__.return_value = io.BytesIO(b'{"job":{"claim":"test","expiresAt":123}}')
        opener = MagicMock()
        opener.open.return_value = response
        with patch.dict(m.os.environ, {'PLATFORM_URL':'https://private.test', 'RUNNER_TOKEN':'dummy', 'DEVICE_CODEX_HOME':'/tmp/device-test', 'CODEX_BIN':'/installed/orbit-codex'}), patch.object(m.urllib.request, 'build_opener', return_value=opener) as build, patch.object(m, 'login') as login, patch.object(m.time, 'sleep', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                m.main()
            self.assertEqual(login.call_args.kwargs['executable'], '/installed/orbit-codex')
            request = opener.open.call_args.args[0]
            self.assertEqual(request.get_header('User-agent'), 'XOperations/1.0')
            self.assertIsNone(build.call_args.args[0].redirect_request(None,None,302,'',{},'https://other.test'))

    def test_output_timeout(self):
        reports = self.run_fake('import time\ntime.sleep(2)\n', timeout=0.05)
        self.assertEqual(reports, [{'state':'failed'}])

    def test_status_failure(self):
        reports = self.run_fake("""import sys
if sys.argv[-1] == 'status':
 print('Logged in using an API key')
else:
 print('https://auth.openai.com/codex/device\\nAAAA-BBBB', flush=True)
""")
        self.assertEqual([r['state'] for r in reports], ['pending', 'failed'])


if __name__ == '__main__':
    unittest.main()
