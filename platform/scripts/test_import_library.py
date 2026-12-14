import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).with_name('import_library.py')
spec = importlib.util.spec_from_file_location('import_library', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ImportLibraryTest(unittest.TestCase):
    def test_build_keeps_full_rows_and_maps_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'engine.db'
            con = sqlite3.connect(db)
            con.executescript('''
              CREATE TABLE corpus(tweet_id TEXT,author TEXT,text TEXT,created_at TEXT,likes INTEGER,views INTEGER,replies INTEGER,reposts INTEGER,url TEXT,has_media INTEGER,source TEXT,scraped_at TEXT,kind TEXT);
              CREATE TABLE wb_sources(id INTEGER,tweet_id TEXT,body TEXT,url TEXT,author TEXT,kind TEXT,hook TEXT,reason TEXT,likes INTEGER,views INTEGER,created_at TEXT,status TEXT);
              CREATE TABLE wb_manual_sources(source_id INTEGER,note TEXT);
            ''')
            long_text = '原文' * 7000
            con.execute('INSERT INTO corpus VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                        ('123', 'author', long_text, 'posted', 1, 2, 3, 4, None, 1, 'source', 'captured', 'casual'))
            con.execute('INSERT INTO wb_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                        (7, '456', 'manual body', None, 'owner', 'original', 'hook', 'reason', 5, 6, 'posted', 'manual'))
            con.execute('INSERT INTO wb_sources(id,tweet_id,body,reason,status) VALUES(?,?,?,?,?)',
                        (8, '123', long_text, '已人工排除', 'excluded'))
            con.execute('INSERT INTO wb_manual_sources VALUES(7,?)', ('選材時的備註',))
            con.commit()
            con.close()
            social = Path(tmp) / 'social.json'
            social.write_text(json.dumps([{'id': '789', 'author': 'public', 'url': 'https://x/789',
                                           'text': 'social text', 'posted_at': 'p', 'collected_at': 'c',
                                           'search': 'query', 'hashtags': ['tag'], 'style': 'style',
                                           'metrics': {'views': 8, 'likes': 9, 'replies': 10, 'retweets': 11}}]), encoding='utf-8')
            rows = module.build_rows(db, social)
        self.assertEqual([r['id'] for r in rows], ['engine:123', 'workbench:7', 'workbench:8', 'social:789'])
        self.assertEqual((rows[0]['status'], rows[0]['reason'], rows[0]['metadata']['excludedWorkbenchId']),
                         ('excluded', '已人工排除', 8))
        self.assertEqual(rows[0]['text'], long_text)
        self.assertIsNone(rows[0]['url'])
        self.assertEqual(rows[0]['metadata']['tweet_id'], '123')
        self.assertEqual((rows[1]['status'], rows[1]['reason'], rows[1]['sourceId']), ('manual', 'reason', 7))
        self.assertEqual(rows[1]['metadata']['manualNote'], '選材時的備註')
        self.assertEqual((rows[3]['query'], rows[3]['tags'], rows[3]['reposts']), ('query', ['tag'], 11))
        self.assertEqual(set(rows[0]), set(module.FIELDS))

    def test_batches_are_limited_by_count_and_utf8_bytes(self):
        rows = [{'id': str(i), 'text': 'x' * 100} for i in range(205)]
        self.assertEqual([len(batch) for batch in module.batches(rows, max_rows=100)], [100, 100, 5])
        rows = [{'id': 'a', 'text': '中' * 30}, {'id': 'b', 'text': '中' * 30}]
        self.assertEqual([len(batch) for batch in module.batches(rows, max_bytes=100)], [1, 1])

    def test_push_posts_json_and_never_logs_auth(self):
        sent = []
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return json.dumps({'processed': len(json.loads(sent[-1][0].data)['rows'])}).encode()
        def opener(request, timeout):
            sent.append((request, timeout))
            return Response()
        rows = [{'library': 'social', 'id': f'social:{i}'} for i in range(101)]
        self.assertEqual(module.push(rows, 'https://platform.example/', 'sentinel-secret', opener), 101)
        self.assertEqual(len(sent), 2)
        self.assertEqual([len(json.loads(req.data)['rows']) for req, _ in sent], [100, 1])
        self.assertEqual(sent[0][0].full_url, 'https://platform.example/api/import/library')
        self.assertEqual(sent[0][0].get_header('Authorization'), 'Bearer sentinel-secret')
        with patch.object(module, 'build_rows', return_value=[]), patch('builtins.print') as output:
            self.assertEqual(module.main(['--push']), 1)
            self.assertNotIn('sentinel-secret', str(output.call_args_list))


if __name__ == '__main__':
    unittest.main()
