import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace as NS
from run_history import once, due_slot

CONFIG={'accounts':[{'id':'a','handle':'a'}],'readerAccount':'legacy_reader','dutyCycle':{'timezone':'UTC','scheduleSlots':['07:17','13:17','19:17'],'minimumReadIntervalSeconds':7200}}
BASE=1796282220  # 2026-12-03 07:17 UTC

class SupervisorTests(unittest.TestCase):
    def test_due_not_outside_window(self):
        self.assertIsNotNone(due_slot(CONFIG,BASE))
        self.assertIsNone(due_slot(CONFIG,BASE+3600))
    def test_once_durable_spacing_scoped_environment_and_failure(self):
        calls=[]
        def request(path,payload):
            calls.append((path,payload))
            return CONFIG if path.endswith('config') else {}
        with tempfile.TemporaryDirectory() as directory,patch('run_history.reader_command',return_value=['reader']),patch('run_history.subprocess.run',return_value=NS(returncode=0,stdout=json.dumps({'accounts':[]}))) as child:
            once(directory,request,BASE)
            once(directory,request,BASE+30)
            self.assertEqual(child.call_count,1)
            self.assertEqual(child.call_args.kwargs['env'],{'PATH':'/usr/sbin:/usr/bin:/sbin:/bin'})
            self.assertTrue(calls[-1][1]['runnerOnly'])
            once(directory,request,BASE+3600,stop=True)
            once(directory,request,BASE+6*3600)
            self.assertEqual(child.call_count,2)
            runner=calls[-1][1]['runner']
            self.assertLess(runner['idleAt'],runner['wakeAt'])
            child.return_value=NS(returncode=1,stdout='')
            once(directory,request,BASE+12*3600)
            self.assertFalse(calls[-1][1]['runner']['healthy'])
            self.assertEqual(calls[-1][1]['accounts'],[])
            once(directory,request,BASE+12*3600+30)
            self.assertEqual(child.call_count,3)
    def test_legacy_lock_prevents_read(self):
        import fcntl
        def request(path,payload): return CONFIG if path.endswith('config') else payload
        with tempfile.TemporaryDirectory() as directory,patch('run_history.subprocess.run') as child:
            legacy=Path(directory)/'.worker';legacy.mkdir()
            with (legacy/'lock').open('a') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                result=once(directory,request,BASE)
                self.assertEqual(result['status'],'legacy-reader-busy')
                child.assert_not_called()

if __name__=='__main__': unittest.main()

class ReviewDedupeTests(unittest.TestCase):
    def test_upload_marker_only_after_success_and_explicit_force(self):
        from cloud_agent import sync_reviews
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory)/'one.json').write_text(json.dumps({'root_id':'123','root':{'body':'source'},'root_url':'https://x.com/a/status/123'}))
            with patch('cloud_agent.post',side_effect=RuntimeError('offline')) as send:
                with self.assertRaises(RuntimeError): sync_reviews(directory,dedupe=True)
            with patch('cloud_agent.post') as send:
                sync_reviews(directory,dedupe=True)
                sync_reviews(directory,dedupe=True)
                self.assertEqual(send.call_count,1)
                sync_reviews(directory)
                self.assertEqual(send.call_count,2)

class FeedbackEnrollmentTests(unittest.TestCase):
    def test_targets_enrolled_only_for_actual_read_before_dispatch(self):
        calls=[]
        def request(path, payload):
            calls.append(path)
            if path.endswith('history-config'):
                return dict(CONFIG)
            if path.endswith('history-feedback-targets'):
                return {'targets':[{'itemId':'owned','externalId':'123'}]}
            return {}
        def child(*args, **kwargs):
            self.assertEqual(calls[-1], '/api/runner/history-feedback-targets')
            self.assertEqual(json.loads(kwargs['input'])['config']['feedbackTargets'][0]['externalId'], '123')
            return NS(returncode=0, stdout=json.dumps({'accounts':[]}))
        with tempfile.TemporaryDirectory() as directory,patch('run_history.reader_command',return_value=['reader']),patch('run_history.subprocess.run',side_effect=child) as process:
            once(directory,request,BASE)
            once(directory,request,BASE+30)
            self.assertEqual(process.call_count,1)
            self.assertEqual(calls.count('/api/runner/history-feedback-targets'),1)
