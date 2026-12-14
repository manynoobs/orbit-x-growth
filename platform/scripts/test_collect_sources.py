import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import collect_sources as source
from import_rules import attach

class SourceTest(unittest.TestCase):
    def test_dynamic_sources_and_partial_flush(self):
        self.assertEqual(source.queries({'searchQueries':['AI','AI'], 'sourceAccounts':['@public']}), ['AI','from:public'])
        tweet=SimpleNamespace(id='123',author=SimpleNamespace(screen_name='public'),text='原文')
        client=SimpleNamespace(fetch_search=lambda *a,**kw:[tweet])
        output=io.StringIO()
        source.collect(client,{'searchQueries':['AI'], 'dailyLimit':1},[],output)
        row=json.loads(output.getvalue())
        self.assertEqual(row['root']['body'],'原文')
        self.assertEqual(row['query'],'AI')

    def test_global_persistent_gate_and_no_write(self):
        with tempfile.TemporaryDirectory() as directory:
            client=SimpleNamespace(_api_request=lambda *a,**kw:{})
            reader=source.Reader(client,'public',directory)
            reader.verified=True
            Path(directory,'public.next').write_text('120')
            with patch.object(source.time,'time',return_value=100),patch.object(source.time,'sleep') as sleep:
                client._api_request('https://x.com/graphql/id/SearchTimeline')
                sleep.assert_called_once_with(20)
                self.assertEqual(Path(directory,'public.next').read_text(),'140')
            with self.assertRaises(RuntimeError):
                client._api_request('https://x.com/graphql/id/CreateTweet')

    def test_blue_eligibility_and_three_candidate_five_thread_limits(self):
        from datetime import datetime, timezone
        def tweet(n):
            return SimpleNamespace(id=str(n),author=SimpleNamespace(screen_name='public',verified=True),text='中文 #蓝V交友',created_at=datetime.now(timezone.utc).strftime('%a, %d %b %Y %H:%M:%S %z'),lang='zh')
        tweets=[tweet(n) for n in range(10)]
        client=SimpleNamespace(_public_blue={str(n) for n in range(10)},_public_parents={},_public_metadata={str(n):{'parent':None,'quote':False,'promoted':False} for n in range(10)},fetch_search=lambda *a,**kw:tweets)
        config={'reviewEligibility':True,'collectReplies':True,'dailyLimit':20,'readerAccount':'reader'}
        self.assertTrue(source.eligible(client,tweets[0],config))
        client._public_blue.remove('0')
        self.assertFalse(source.eligible(client,tweets[0],config))
        fetched=[]
        def details(ident, **kw):
            fetched.append(ident)
            return [next(t for t in tweets if t.id==ident)]
        client.fetch_tweet_detail=details
        output=io.StringIO();source.collect(client,config,[],output)
        self.assertEqual(len(output.getvalue().splitlines()),3)
        fetched.clear()
        client.fetch_tweet_detail=lambda ident,**kw:(fetched.append(ident) or [])
        source.collect(client,config,[],io.StringIO())
        self.assertEqual(len(fetched),5)

    def test_promo_uses_original_numeric_or_traffic_gate(self):
        tweet=SimpleNamespace(id='1',author=SimpleNamespace(screen_name='public'),text='原文')
        client=SimpleNamespace(_public_metadata={'1':{'likes':499,'views':'50000'}})
        config={'requireTraffic':True,'policy':{'min_likes':500,'min_views':50000}}
        self.assertTrue(source.eligible(client,tweet,config))
        client._public_metadata['1']['views']='49999'
        self.assertFalse(source.eligible(client,tweet,config))
        with self.assertRaises(ValueError):source.eligible(client,tweet,{'requireTraffic':True})
        self.assertEqual(source.queries({'policy':{'query_groups':[['actual query']]}}),['actual query'])

    def test_structured_x_failures_stop_and_preserve_pacing(self):
        cases = [('rate_limited', None, 'rate_limited'), ('api_error', 429, 'rate_limited'),
                 ('not_authenticated', None, 'login_required'), ('api_error', 401, 'login_required'),
                 ('api_error', 403, 'login_required'), ('network_error', 503, 'collection_failed'),
                 (None, None, 'collection_failed')]
        for code, status, reason in cases:
            with self.subTest(code=code, status=status), tempfile.TemporaryDirectory() as directory:
                error = RuntimeError('private token 429 authentication')
                error.error_code, error.status_code = code, status
                def fail(*args, **kwargs): raise error
                client = SimpleNamespace(_api_request=fail)
                reader = source.Reader(client, 'public', directory)
                reader.verified = True
                with patch.object(source.time, 'time', return_value=100):
                    with self.assertRaises(source.ReadStopped) as stopped:
                        client._api_request('https://x.com/graphql/id/SearchTimeline')
                self.assertEqual(stopped.exception.reason, reason)
                self.assertTrue(reader.stopped)
                self.assertEqual(Path(directory, 'public.next').read_text(), '140')
                with self.assertRaises(RuntimeError):
                    client._api_request('https://x.com/graphql/id/SearchTimeline')
                output = io.StringIO()
                with patch.object(source, 'main', side_effect=stopped.exception), patch.object(source.sys, 'stdout', output):
                    self.assertEqual(source.run(), 1)
                self.assertEqual(json.loads(output.getvalue()), {'event': 'collector-error', 'reason': reason})
                self.assertNotIn('private', output.getvalue())

    def test_rules_are_original_and_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            (root/'config').mkdir();(root/'playbooks').mkdir()
            (root/'config/topic.md').write_text('真實產品事實')
            (root/'playbooks/remix.md').write_text('社交規則')
            human=root/'human.md';human.write_text('中文風格')
            payload={'accounts':[{'id':'a','role':'publisher'}], 'workflows':[{'id':'promo'},{'id':'social30'},{'id':'draft-review'}]}
            attach(payload,root,human)
            texts=lambda w:[r['text'] for r in w['config']['generationRules']]
            self.assertIn('真實產品事實',texts(payload['workflows'][0]))
            self.assertNotIn('真實產品事實',texts(payload['workflows'][1]))
            self.assertNotIn('社交規則',texts(payload['workflows'][2]))

if __name__=='__main__':unittest.main()
