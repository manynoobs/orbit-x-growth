import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import reader_profile as profile
import login_panel

class ProfilesTest(unittest.TestCase):
    def row(self, handle='new_reader', status='pending'):
        return dict(accountId='a', handle=handle, linuxUser=profile.linux_user(handle), status=status, actualHandle=handle if status=='verified' else None, verifiedAt='2026-12-03' if status=='verified' else None)

    def test_mapping_preserves_current_sessions_and_rejects_writer(self):
        self.assertEqual(profile.linux_user('legacy_reader'), 'xreader')
        self.assertRegex(profile.linux_user('new_reader'), r'^xr_[0-9a-f]{16}$')
        with self.assertRaises(ValueError): profile.linux_user('main_publisher')
        row=self.row();row['linuxUser']='xwriter'
        with self.assertRaises(ValueError): profile.validate(row)

    def test_pending_cannot_read_and_unregistered_cannot_onboard(self):
        with patch.object(profile,'profiles',return_value=[self.row()]):
            with self.assertRaises(RuntimeError): profile.resolve_profile('new_reader')
            self.assertEqual(profile.resolve_profile('new_reader',True)['status'],'pending')
            with self.assertRaises(RuntimeError): profile.selected('missing')
        with patch.object(profile,'profiles',return_value=[self.row(status='verified')]):
            self.assertEqual(profile.resolve_profile('new_reader')['status'],'verified')

    def test_command_has_empty_env_and_no_bridge_secret(self):
        with patch.object(profile.pwd,'getpwnam') as user:
            user.return_value.pw_dir='/home/xr_test'
            command=profile.user_command(self.row(), ['firefox-esr'], ':1')
        self.assertIn('-i', command)
        self.assertNotIn('RUNNER_TOKEN', ' '.join(command))
        with patch.object(login_panel.subprocess,'run') as run:
            login_panel.helper('verify','a')
            self.assertNotIn('RUNNER_TOKEN',run.call_args.kwargs['env'])
            self.assertNotIn('PLATFORM_URL',run.call_args.kwargs['env'])

if __name__=='__main__':unittest.main()
