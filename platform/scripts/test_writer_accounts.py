import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import writer_accounts as writer


class Tests(unittest.TestCase):
    def test_discovery_includes_new_bound_writers_once(self):
        with patch.object(writer, 'post', return_value={'writers': [
                {'handle': '@New_Writer'}, {'handle': 'archived_account'}, {'handle': 'new_writer'}]}):
            self.assertEqual(writer.writer_handles(), ['new_writer', 'archived_account'])

    def test_login_provisions_only_the_selected_isolated_profile(self):
        name = writer.linux_user('new_writer')
        with patch.object(writer.pwd, 'getpwnam', side_effect=[KeyError(), SimpleNamespace(pw_dir='/home/'+name)]), patch.object(writer.subprocess, 'run') as run:
            args = writer.account_command('new_writer')
        self.assertEqual(run.call_args_list[0].args[0], ['sudo','-n','useradd','-m','-U','-s','/usr/sbin/nologin',name])
        self.assertIn('HOME=/home/'+name, args)
        self.assertIn('USER='+name, args)
        self.assertIn('env', args)
        self.assertIn('-i', args)

    def test_identity_for_new_writer(self):
        result = subprocess.CompletedProcess([], 0, '{"ok":true,"data":{"user":{"username":"New_Writer","id":"42"}}}', '')
        self.assertEqual(writer.identity('new_writer', result)['status'], 'verified')

    def test_reader_cannot_open_writer_profile(self):
        with patch.object(writer.subprocess, 'run') as run:
            with self.assertRaises(ValueError): writer.account_command('legacy_reader')
            run.assert_not_called()

    def test_active_workflows_respects_worker_quiet_hours_and_legacy_fallback(self):
        from datetime import datetime, timezone
        day = datetime(2026, 12, 6, 4, 0, tzinfo=timezone.utc)   # 12:00 HKT
        night = datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc) # 02:00 HKT
        plan = {'workflows': [
            {'workflowId': 'w1', 'inQuietHours': True},
            {'workflowId': 'w2', 'inQuietHours': False},
            {'workflowId': 'w3'},
        ]}
        self.assertEqual([w['workflowId'] for w in writer.active_workflows(plan, day)], ['w2', 'w3'])
        self.assertEqual([w['workflowId'] for w in writer.active_workflows(plan, night)], ['w2'])
