import io
import json
from datetime import date
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import collect_social_inventory as source


class SocialInventoryTest(unittest.TestCase):
    def test_normalizes_ids_and_text_and_skips_near_duplicates(self):
        self.assertEqual(source.normalize_id('https://x.com/name/status/12345?s=20'), '12345')
        self.assertEqual(source.normalize_text('Ａ  B\n中'), 'A B 中')
        self.assertTrue(source.is_near_duplicate('同一段文字' * 12, ['同一段文字' * 12]))
        self.assertFalse(source.is_near_duplicate('短文', ['其他短文']))

    def test_queries_are_targeted_bounded_and_progressively_older(self):
        queries = source.day_queries(today=date(2026, 12, 3), days=90, max_queries=500)
        self.assertEqual(len(queries), 90)
        self.assertEqual(len(set(queries)), 90)
        self.assertIn('since:2026-12-02 until:2026-12-03', queries[0])
        self.assertIn('#蓝V互关', queries[1])
        self.assertIn('since:2026-09-', queries[-1])
        self.assertTrue(all('-filter:replies -filter:retweets' in q for q in queries))

    def test_requires_blue_original_and_chinese_friendship_topic(self):
        tweet = SimpleNamespace(id='123', author=SimpleNamespace(screen_name='friend'),
            text='找朋友，蓝V互关。\n#蓝V交友', lang='zh', created_at='Wed, 02 Dec 2026 12:00:00 +0000',
            is_retweet=False, is_promoted=False, quoted_tweet=None, favorite_count=5,
            view_count=20, reply_count=2, retweet_count=1)
        client = SimpleNamespace(_public_blue={'123'}, _public_metadata={'123': {'parent': None,
            'quote': False, 'promoted': False, 'likes': 6, 'views': '621'}})
        row = source.source_row(client, tweet, 'query')
        self.assertEqual((row['library'], row['sourceId'], row['likes'], row['views']), ('social', '123', 6, 621))
        self.assertEqual(row['url'], 'https://x.com/friend/status/123')
        client._public_blue.clear()
        self.assertIsNone(source.source_row(client, tweet, 'query'))

    def test_per_query_file_is_durable_and_loadable(self):
        with tempfile.TemporaryDirectory() as directory:
            query = 'query text'
            rows = [{'library': 'social', 'sourceId': '123', 'text': '原文'}]
            path = source.save_query(directory, query, rows)
            self.assertTrue(path.is_file())
            self.assertEqual(source.load_saved(directory), rows)

    def test_import_chunks_pending_rows_by_100(self):
        responses = []
        def imported(rows, batch=None):
            responses.append(len(rows))
            return {'added': len(rows), 'totalAdded': min(200, sum(responses))}
        with patch.object(source, '_import_rows', side_effect=imported):
            receipt = source._import_in_chunks([{} for _ in range(205)])
        self.assertEqual(responses, [100, 100, 5])
        self.assertEqual(receipt['totalAdded'], 200)

    def test_persisted_row_must_match_social_source_shape(self):
        row = {'library': 'social', 'id': 'social:123', 'sourceId': '123', 'author': 'friend',
            'text': '#蓝V交友 找朋友', 'url': 'https://x.com/friend/status/123',
            'views': 600, 'metadata': {'blueVerified': True, 'captureReader': 'legacy_reader', 'metrics': {'views': 600}}}
        self.assertTrue(source.valid_inventory_row(row))
        self.assertFalse(source.valid_inventory_row({**row, 'author': 'main_publisher'}))
        self.assertFalse(source.valid_inventory_row({**row, 'metadata': {}}))
        self.assertFalse(source.valid_inventory_row({**row, 'text': '#蓝V交友 #互关'}))

    def test_import_sends_named_batch_and_checks_authoritative_total(self):
        with patch.object(source, 'post', return_value={'added': 1, 'totalAdded': 200}) as post:
            receipt = source._import_rows([{'library': 'social', 'id': 'social:1'}])
        self.assertEqual(receipt['totalAdded'], 200)
        self.assertEqual(post.call_args.args, ('/api/runner/social-stock', {
            'action': 'import', 'batchId': source.batch_id(), 'rows': [{'library': 'social', 'id': 'social:1'}]}))

    def test_reader_session_reuses_one_clean_child_for_batch(self):
        class FakeInput:
            def __init__(self): self.values, self.closed = [], False
            def write(self, value): self.values.append(value)
            def flush(self): pass
            def close(self): self.closed = True
        class FakeProcess:
            def __init__(self):
                self.stdin = FakeInput()
                self.stdout = io.StringIO('{"event":"ready"}\n{"rows":[]}\n{"rows":[]}\n')
                self.returncode = None
            def poll(self): return self.returncode
            def wait(self, timeout=None): self.returncode = 0
        process = FakeProcess()
        with patch.object(source.subprocess, 'Popen', return_value=process) as popen, \
             patch.object(source.select, 'select', return_value=([process.stdout], [], [])):
            with source.ReaderSession() as reader:
                self.assertEqual(reader.query('query one'), [])
                self.assertEqual(reader.query('query two'), [])
        self.assertEqual(popen.call_count, 1)
        args, kwargs = popen.call_args
        self.assertIn('--reader-session', args[0])
        self.assertNotIn('RUNNER_TOKEN', kwargs['env'])
        self.assertNotIn('RUNNER_TOKEN', str(args[0]))
        self.assertEqual(''.join(process.stdin.values).count('"query"'), 3)

    def test_reader_session_surfaces_only_safe_restriction_code(self):
        class FakeProcess:
            def __init__(self):
                self.stdin = io.StringIO()
                self.stdout = io.StringIO('{"event":"ready"}\n{"event":"reader-error","reason":"rate_limited"}\n')
                self.returncode = None
            def poll(self): return self.returncode
            def wait(self, timeout=None): self.returncode = 0
        process = FakeProcess()
        with patch.object(source.subprocess, 'Popen', return_value=process), \
             patch.object(source.select, 'select', return_value=([process.stdout], [], [])):
            with self.assertRaises(source.InventoryError) as caught:
                with source.ReaderSession() as reader:
                    reader.query('query')
        self.assertEqual(caught.exception.reason, 'rate_limited')

    def test_metric_parser_accepts_only_nonnegative_integers(self):
        for value in (300, '300', '00300'):
            self.assertEqual(source._number(value), 300)
        for value in (-1, '-1', '3.0', '1e3', ' 300', True, 300.0, None):
            self.assertIsNone(source._number(value))

    def test_views_and_reader_provenance_are_required(self):
        row = self.make_row(1)
        self.assertTrue(source.valid_inventory_row(row))
        for views in (599, None, -1, True, 'unknown'):
            self.assertFalse(source.valid_inventory_row({**row, 'views': views}))
        self.assertFalse(source.valid_inventory_row({**row, 'metadata': {'blueVerified': True}}))
        self.assertFalse(source.valid_inventory_row({**row, 'metadata': {
            **row['metadata'], 'captureReader': 'other'}}))

    @staticmethod
    def make_row(ident):
        return {'library': 'social', 'id': f'social:{ident}', 'sourceId': str(ident),
            'author': 'friend', 'text': f'找朋友 {ident} #蓝V交友',
            'url': f'https://x.com/friend/status/{ident}', 'views': 600,
            'metadata': {'blueVerified': True, 'captureReader': 'legacy_reader', 'metrics': {'views': 600}}}

    def test_new_york_batch_date_at_utc_boundary(self):
        from datetime import datetime, timezone
        instant = datetime(2026, 12, 4, 3, tzinfo=timezone.utc)
        with patch.object(source, 'datetime') as clock:
            clock.now.return_value = instant.astimezone(source.NEW_YORK)
            self.assertEqual(source.batch_id(), 'social-100-20261203')
        self.assertEqual(source.batch_id(date(2026, 12, 4)), 'social-100-20261204')

    def test_net_new_target_checkpoint_and_resume(self):
        day = date(2026, 12, 4)
        total = 98
        imported_ids = []
        def imported(rows, batch=None):
            nonlocal total
            self.assertEqual(batch, 'social-100-20261204')
            imported_ids.extend(r['sourceId'] for r in rows)
            total += len(rows)
            return {'added': len(rows), 'totalAdded': total}
        reader = unittest.mock.MagicMock()
        reader.__enter__.return_value.query.return_value = [self.make_row(i) for i in range(1, 6)]
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(source, '_inventory', return_value=({'1'}, set())), \
             patch.object(source, '_import_rows', side_effect=imported), \
             patch.object(source, 'ReaderSession', return_value=reader) as factory:
            result = source.run(directory, today=day)
            self.assertEqual(result['totalAdded'], 100)
            self.assertEqual(imported_ids, ['2', '3'])
            self.assertTrue((Path(directory) / source.batch_id(day) / 'attempted.json').exists())
            source.run(directory, today=day)
            self.assertEqual(factory.call_count, 1)

    def test_restriction_persists_across_days_without_reader_restart(self):
        reader = unittest.mock.MagicMock()
        reader.__enter__.return_value.query.side_effect = source.InventoryError('rate_limited')
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(source, '_inventory', return_value=(set(), set())), \
             patch.object(source, '_import_rows', return_value={'added': 0, 'totalAdded': 0}), \
             patch.object(source, 'ReaderSession', return_value=reader) as factory:
            with self.assertRaises(source.InventoryError):
                source.run(directory, today=date(2026, 12, 3))
            self.assertTrue((Path(directory) / 'reader-stopped.json').exists())
            self.assertTrue((Path(directory) / 'social-100-20261203' / 'attempted.json').exists())
            with self.assertRaisesRegex(source.InventoryError, 'manual_release'):
                source.run(directory, today=date(2026, 12, 4))
            self.assertEqual(factory.call_count, 1)
            self.assertEqual(source.main(['--output-dir', directory, '--release-reader-stop']), 0)
            self.assertFalse((Path(directory) / 'reader-stopped.json').exists())

    def test_concurrent_run_exits_before_platform_or_reader_calls(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory, \
             (Path(directory) / 'inventory.lock').open('a+') as lock, \
             patch.object(source, '_inventory') as inventory:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(source.InventoryError, 'already_running'):
                source.run(directory)
            inventory.assert_not_called()

    def test_daily_supervisor_never_retries_same_day_after_failure(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(source, 'local_day', return_value=date(2026, 12, 3)), \
             patch.object(source, 'run', side_effect=RuntimeError('offline')) as run, \
             patch.object(source.time, 'sleep', side_effect=[None, KeyboardInterrupt]):
            with self.assertRaises(KeyboardInterrupt):
                source.daily_service(directory)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(json.loads((Path(directory) / 'social-100-20261203.attempted.json').read_text())['status'], 'stopped')

    def test_daily_service_resumes_interruption_only_with_successful_checkpoint(self):
        day = date(2026, 12, 3)
        for checkpoint in (False, True):
            with self.subTest(checkpoint=checkpoint), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source.write_state(root / 'social-100-20261203.attempted.json', {'status': 'started'})
                if checkpoint:
                    path = root / 'social-100-20261203'
                    path.mkdir()
                    source.save_query(path, 'successful query', [self.make_row(1)])
                with patch.object(source, 'local_day', return_value=day), \
                     patch.object(source, 'run', return_value={'totalAdded': 100}) as run, \
                     patch.object(source.time, 'sleep', side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        source.daily_service(root)
                    self.assertEqual(run.call_count, int(checkpoint))

    def test_daily_supervisor_restarts_once_on_new_date(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(source, 'local_day', side_effect=[date(2026, 12, 3), date(2026, 12, 4)]), \
             patch.object(source, 'run', return_value={'totalAdded': 100}) as run, \
             patch.object(source.time, 'sleep', side_effect=[None, KeyboardInterrupt]):
            with self.assertRaises(KeyboardInterrupt):
                source.daily_service(directory)
            self.assertEqual(run.call_count, 2)

    def test_fresh_queries_target_live_recent_posts_without_until_cutoff(self):
        queries = source.fresh_queries(today=date(2026, 12, 12), max_queries=6)
        self.assertEqual(len(queries), 6)
        self.assertTrue(all('since:2026-12-11' in q for q in queries))
        self.assertTrue(all('until:' not in q for q in queries))
        self.assertTrue(any('min_faves:5' in q for q in queries))

    def test_run_fresh_imports_live_rows_and_honors_stop_file(self):
        day = date(2026, 12, 12)
        reader = unittest.mock.MagicMock()
        reader.__enter__.return_value.query.return_value = [self.make_row(101), self.make_row(102)]
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(source, '_inventory', return_value=(set(), set())), \
             patch.object(source, '_import_rows', side_effect=[
                 {'added': 0, 'totalAdded': 98},
                 {'added': 2, 'totalAdded': 100},
             ]), \
             patch.object(source, 'ReaderSession', return_value=reader):
            result = source.run_fresh(directory, max_queries=6, today=day)
            self.assertEqual(result['mode'], 'fresh')
            self.assertEqual(result['totalAdded'], 100)
            self.assertEqual(result['added'], 2)
            source.write_state(Path(directory) / 'reader-stopped.json', {'reason': 'rate_limited'})
            with self.assertRaisesRegex(source.InventoryError, 'manual_release'):
                source.run_fresh(directory, max_queries=6, today=day)

    def test_multi_reader_load_sharing_isolation_and_strict_limits(self):
        day = date(2026, 12, 12)
        self.assertEqual(source.reader_linux_user('legacy_reader'), 'xreader')
        self.assertTrue(source.reader_linux_user('reader_beta').startswith('xr_'))
        self.assertNotEqual(source.reader_linux_user('reader_beta'), source.reader_linux_user('backupreader'))
        with self.assertRaises(ValueError):
            source.reader_linux_user('main_publisher')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            # Round-robin balances load across two readers and excludes publishers
            first = source.select_next_reader(root, ['reader_beta', 'backupreader', 'main_publisher'], day, max_queries_per_reader=12)
            self.assertEqual(first, 'backupreader')
            source.write_state(source._reader_budget_path(root, day, 'backupreader'), {'used': 4, 'lastUsedAt': 100.0})
            second = source.select_next_reader(root, ['reader_beta', 'backupreader'], day, max_queries_per_reader=12)
            self.assertEqual(second, 'reader_beta')
            # Stopping one reader isolates failure without stopping the other
            source.write_state(source._reader_stop_path(root, 'reader_beta'), {'reason': 'rate_limited'})
            third = source.select_next_reader(root, ['reader_beta', 'backupreader'], day, max_queries_per_reader=12)
            self.assertEqual(third, 'backupreader')
            # Exhausting daily cap stops selection cleanly
            source.write_state(source._reader_budget_path(root, day, 'backupreader'), {'used': 12, 'lastUsedAt': 200.0})
            self.assertIsNone(source.select_next_reader(root, ['reader_beta', 'backupreader'], day, max_queries_per_reader=12))


if __name__ == '__main__':
    unittest.main()
