import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import cloud_agent as agent


class CloudAgentTest(unittest.TestCase):
    def setUp(self):
        self.ready = patch.object(agent, 'agy_ready', return_value=True)
        self.ready.start()
        self.addCleanup(self.ready.stop)

    def test_logged_out_does_not_heartbeat(self):
        with patch.object(agent, 'agy_ready', return_value=False), patch.object(agent, 'post') as post:
            self.assertFalse(agent.once())
            post.assert_not_called()

    def test_finish_and_empty(self):
        calls = []
        def post(path, body):
            calls.append((path, body))
            return {'job': {'id': 'j', 'lease': 'l', 'instructions': 'draft', 'input': {}}}
        with patch.object(agent, 'post', post), patch.object(agent, 'draft', return_value={'text': '待審文字', 'model': 'gemini-4-neon-medium'}):
            self.assertTrue(agent.once())
        self.assertEqual(calls[0][0], '/api/runner/heartbeat')
        self.assertEqual(calls[0][1]['provider'], 'Gemini')
        self.assertEqual(calls[1], ('/api/runner/claim', {'provider': 'Gemini'}))
        self.assertEqual(calls[-1], ('/api/runner/finish', {'id': 'j', 'lease': 'l', 'text': '待審文字', 'model': 'gemini-4-neon-medium'}))
        with patch.object(agent, 'post', return_value={'job': None}):
            self.assertFalse(agent.once())

    def test_error_sanitized(self):
        with patch.object(agent, 'post', side_effect=[{}, {'job': {'id': 'j', 'lease': 'l'}}, {}]) as post:
            with patch.object(agent, 'draft', side_effect=RuntimeError('PRIVATE TOKEN')):
                agent.once()
            self.assertNotIn('PRIVATE', json.dumps(post.call_args.args))
            self.assertIn('error', post.call_args.args[1])

    def test_export_allowlist(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'a.json').write_text(json.dumps({'root_id': 1, 'root': {'body': '來源', 'cookie': 'secret'},
                'draft': {'text': '待審'}, 'replies': [{'id': '2', 'parent': '1', 'body': '完整留言', 'cookie': 'secret'}], 'token': 'secret'}))
            Path(directory, 'link.json').symlink_to(Path(directory, 'a.json'))
            Path(directory, 'history-supervisor.json').write_text(json.dumps({'lastTick':123}))
            records = agent.review_records(directory)
            self.assertEqual(len(records), 1)
            self.assertNotIn('secret', json.dumps(records))
            self.assertEqual(records[0]['root_id'], '1')
            self.assertEqual(records[0]['replies'][0]['body'], '完整留言')

    def test_collector_preserves_partial_public_results_and_never_publishes(self):
        import io
        from unittest.mock import MagicMock
        thread = {'root': {'id': '123', 'body': '來源', 'handle': 'public'},
                  'replies': [{'id': '456', 'parent': '123', 'body': '完整串內留言'}]}
        process = MagicMock()
        process.stdout = io.StringIO(json.dumps(thread) + '\n')
        process.returncode = 1
        process.poll.return_value = 1
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(agent.subprocess, 'Popen', return_value=process) as run, patch.object(agent, 'post') as post:
                workflow = {'id': 'draft-review', 'accountId': 'main_publisher', 'config': {'readerAccount': 'legacy_reader'}}
                with self.assertRaises(RuntimeError):
                    agent.collect(directory, workflow, 'fixture-slot')
                records = agent.review_records(directory)
                self.assertEqual(records[0]['replies'][0]['body'], '完整串內留言')
                self.assertEqual(records[0]['draft']['text'], '')
                command = run.call_args.args[0]
                self.assertIn('xreader', command)
                self.assertTrue(any(v.endswith('collect_sources.py') for v in command))
                self.assertNotIn('runner.py', command)
                self.assertEqual(post.call_args.args[0], '/api/runner/reviews')
                agent.collect(directory, workflow, 'fixture-slot')
                self.assertEqual(run.call_count, 1)

    def test_exact_schedule_and_sync_only(self):
        from datetime import datetime
        from zoneinfo import ZoneInfo
        workflow = {'id': 'social'}
        for hour, minute, expected in [(7,17,True),(7,19,True),(7,47,True),(7,48,False),(8,17,False),(13,17,True),(19,17,True)]:
            value = agent.scheduled_slot(workflow, datetime(2026,12,3,hour,minute,tzinfo=ZoneInfo('Asia/Hong_Kong')))
            self.assertEqual(bool(value), expected)
        self.assertFalse(agent.collector_workflow({'id':'buffer-hourly'}))
        self.assertFalse(agent.collector_workflow({'id':'ui:copy','type':'promo','config':{'provider':'buffer'}}))
        self.assertTrue(agent.collector_workflow({'id':'ui:copy','type':'draft-review'}))
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'post') as post:
            agent.controls(directory, sync_only=True)
            post.assert_not_called()

    def test_collector_excludes_legacy_roots_only_for_original_workflow_and_account(self):
        import io
        from unittest.mock import MagicMock
        import reader_profile
        legacy_ids = [str(100 + i) for i in range(6)]
        rows = [{'root_id': ident, 'root': {'body': '舊來源'},
                 'draft': None, 'status': 'reviewed-no-draft'} for ident in legacy_ids]
        rows += [
            {'root_id': '200', 'workflowId': 'draft-review', 'accountId': 'main_publisher'},
            {'root_id': '201', 'workflowId': 'other-review', 'accountId': 'main_publisher'},
            {'root_id': '202', 'workflowId': 'draft-review', 'accountId': 'other-account'},
            {'root_id': '203', 'workflowId': 'draft-review'},
            {'root_id': '204', 'accountId': 'other-account'},
        ]
        cases = [
            ('draft-review', 'main_publisher', 'legacy_reader', legacy_ids + ['200', '203']),
            ('other-review', 'main_publisher', 'legacy_reader', ['201']),
            ('draft-review', 'other-account', 'other_reader', ['202', '204']),
            ('other-review', 'other-account', 'other_reader', []),
        ]
        with tempfile.TemporaryDirectory() as directory:
            for i, row in enumerate(rows):
                Path(directory, f'{i:02}.json').write_text(json.dumps({'root': {'body': '來源'}, **row}))
            for index, (workflow_id, account_id, handle, expected) in enumerate(cases):
                with self.subTest(workflow=workflow_id, account=account_id):
                    process = MagicMock()
                    process.stdout = io.StringIO('')
                    process.returncode = 0
                    process.poll.return_value = 0
                    profile = {'linuxUser': reader_profile.linux_user(handle)}
                    registration = {'handle': handle, 'status': 'verified', 'actualHandle': handle}
                    with patch.object(agent.subprocess, 'Popen', return_value=process) as run, \
                            patch.object(agent, 'post', return_value={'readers': [registration]}), \
                            patch.object(reader_profile, 'resolve_profile', return_value=profile) as resolve:
                        workflow = {'id': workflow_id, 'type': 'draft-review', 'accountId': account_id,
                                    'config': {'readerAccount': handle}}
                        agent.collect(directory, workflow, f'exclusion-slot-{index}')
                    self.assertEqual(json.loads(process.stdin.write.call_args.args[0])['exclude'], expected)
                    resolve.assert_called_once_with(handle)
                    command = run.call_args.args[0]
                    self.assertEqual(command[command.index('-u') + 1], profile['linuxUser'])
                    self.assertIn('HOME=/home/' + profile['linuxUser'], command)
                    self.assertIn('-i', command)
                    self.assertEqual(run.call_args.kwargs['env'], {'PATH': '/usr/bin:/bin'})

    def test_sync_counts_server_imports_and_legacy_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'legacy.json').write_text(json.dumps({'root_id': '1', 'root': {'body': 'old'}}))
            with patch.object(agent, 'post', return_value={'imported': 0}) as post:
                self.assertEqual(agent.sync_reviews(directory, {'id': 'other', 'accountId': 'other'}), 0)
                self.assertEqual(post.call_args.args[1]['workflowId'], 'draft-review')
                self.assertEqual(post.call_args.args[1]['accountId'], 'main_publisher')
            with patch.object(agent, 'post', return_value={'received': 1}):
                self.assertIsNone(agent.sync_reviews(directory))
            rows = [{'root_id': str(n), 'kind': 'post'} for n in range(51)]
            counts = {'collected': 51}
            with patch.object(agent, 'post', side_effect=[{'imported': 4}, RuntimeError('private')]) as post:
                with self.assertRaises(RuntimeError):
                    agent.sync_reviews(directory, records=rows, counts=counts)
                self.assertEqual(counts, {'collected': 51, 'imported': 4})
                self.assertEqual(post.call_args.args[0], '/api/runner/sources')

    def test_batch_counts_partial_failure_and_account_dedup(self):
        import io
        from unittest.mock import MagicMock
        import reader_profile
        thread = {'root': {'id': '123', 'body': 'public'}, 'replies': []}
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'legacy.json').write_text(json.dumps({'root_id': '999', 'root': {'body': 'old'}}))
            for account in ('first', 'second'):
                process = MagicMock()
                process.stdout = io.StringIO(json.dumps(thread) + '\n' + json.dumps({'event': 'collector-error', 'reason': 'rate_limited'}) + '\n')
                process.returncode = process.poll.return_value = 1
                workflow = {'id': 'social', 'accountId': account, 'config': {'readerAccount': 'legacy_reader'}}
                with patch.object(agent.subprocess, 'Popen', return_value=process) as run, \
                        patch.object(reader_profile, 'resolve_profile', return_value={'linuxUser': 'xreader'}), \
                        patch.object(agent, 'post', side_effect=lambda path, body: {'imported': 1} if path.endswith('/sources') else {}) as post:
                    with self.assertRaises(agent.CollectionError) as error:
                        agent.collect(directory, workflow, account)
                    self.assertEqual(error.exception.result, {'status': 'failed', 'counts': {'collected': 1, 'imported': 1}, 'reason': 'rate_limited'})
                    imported = [body for path, body in (call.args for call in post.call_args_list) if path.endswith('/sources')]
                    self.assertEqual(len(imported[0]['records']), 1)
                    self.assertEqual(imported[0]['records'][0]['root_id'], '123')
                    self.assertEqual(agent.collect(directory, workflow, account)['counts']['collected'], 1)
                    self.assertEqual(run.call_count, 1)
            self.assertEqual(len(agent.review_records(directory)), 3)

    def test_scheduled_failure_continues_and_report_retry_does_not_read(self):
        workflows = [{'id': ident, 'accountId': 'a', 'enabled': True, 'schedulerOwner': 'platform'} for ident in ('social', 'collect')]
        calls = []
        fail_report = [True]
        def post(path, body):
            calls.append((path, body))
            if path.endswith('/workflows'): return {'workflows': workflows}
            if path.endswith('/collector-result') and body['workflowId'] == 'social' and fail_report[0]:
                raise RuntimeError('private')
            return {}
        def read(directory, workflow, slot, counts):
            counts.update(collected=2, imported=1)
            if workflow['id'] == 'social': raise agent.CollectionError('login_required', counts)
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'post', post), \
                patch.object(agent, '_collect', side_effect=read) as read, \
                patch.object(agent, 'scheduled_slot', side_effect=lambda w: w['id'] + ':2026-12-03:07:17'):
            agent.controls(directory)
            self.assertEqual(read.call_count, 2)
            self.assertTrue(any(path.endswith('/collector-result') and body['workflowId'] == 'collect' for path, body in calls))
            fail_report[0] = False
            # A later tick outside collection grace still reports the saved failure.
            with patch.object(agent, 'scheduled_slot', return_value=None):
                agent.controls(directory)
            self.assertEqual(read.call_count, 2)
            result = [body for path, body in calls if path.endswith('/collector-result') and body['workflowId'] == 'social'][-1]
            self.assertEqual(result['counts'], {'collected': 2, 'imported': 1})
            self.assertEqual(result['reason'], 'login_required')
            self.assertNotIn('scheduledAt', result)
            self.assertNotIn('private', json.dumps(result))

    def test_manual_reports_counts_and_public_reason(self):
        workflow = {'id': 'social', 'accountId': 'a', 'enabled': True, 'schedulerOwner': 'platform'}
        def post(path, body):
            if path.endswith('/workflows'): return {'workflows': [workflow]}
            if path.endswith('/claim-control'): return {'job': {'id': 'manual', 'lease': 'lease', 'workflowId': 'social'}}
            return {}
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'post', side_effect=post) as post, \
                patch.object(agent, 'scheduled_slot', return_value=None), \
                patch.object(agent, '_collect', side_effect=agent.CollectionError('rate_limited', {'collected': 2, 'imported': 0})):
            agent.controls(directory)
            result = next(call.args[1] for call in post.call_args_list if call.args[0].endswith('/finish-control'))
            self.assertEqual(result['counts'], {'collected': 2, 'imported': 0})
            self.assertEqual(result['reason'], 'rate_limited')
            self.assertTrue(result['error'])
            self.assertEqual((result['id'], result['lease']), ('manual', 'lease'))

    def test_runtime_model_metadata_and_command_isolation(self):
        self.assertEqual(agent.agy_model(), 'gemini-4-neon-medium')
        args = agent.command('agy', 'hello prompt')
        for flag in ('--model', 'gemini-4-neon-medium', '--output-format', 'text', '--disable-slash-commands', '-p', 'hello prompt'):
            self.assertIn(flag, args)
        self.assertEqual(agent.parse_review_output('PASS:\n润色后的正文', '原草稿'), '润色后的正文')
        self.assertEqual(agent.parse_review_output('SKIP: 承诺了主页置顶没有的东西', '原草稿'), 'SKIP: 承诺了主页置顶没有的东西')
        rp = agent.review_prompt({'input': {'source': '原帖', 'accountProfile': {'handle': '@main_publisher', 'pinnedPost': 'Claude 指南'}}}, '草稿')
        self.assertIn('@main_publisher', rp)
        self.assertIn('Claude 指南', rp)


if __name__ == '__main__':
    unittest.main()
