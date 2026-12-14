import unittest
from types import SimpleNamespace as NS
from datetime import datetime, timezone
from history_agent import collect_history

class Client:
    def __init__(self, mismatch=False):
        self.calls = []
        self._public_parents = {'2': '99'}
        self.mismatch = mismatch
    def fetch_search(self, query, **kwargs):
        self.calls.append((query, kwargs))
        handle = query.split()[0][5:]
        return [NS(id='2',text='manual reply',author=NS(screen_name='wrong' if self.mismatch else handle),created_at='Thu Dec 03 01:00:00 +0000 2026',is_retweet=False)]

class HistoryTests(unittest.TestCase):
    def test_all_publishers_reply_and_query(self):
        c = Client()
        result = collect_history(c, {'accounts':[{'id':'a','handle':'A'},{'id':'b','handle':'B'}]},datetime(2026,12,3,2,tzinfo=timezone.utc))
        self.assertEqual(len(c.calls),2)
        self.assertEqual(result['accounts'][1]['records'][0]['parentId'],'99')
        self.assertEqual(c.calls[0][1]['product'],'Latest')
        self.assertTrue(result['accounts'][0]['coverage']['complete'])
    def test_mismatch_stops_and_marks_remaining_unavailable(self):
        c = Client(True)
        result = collect_history(c, {'accounts':[{'id':'a','handle':'a'},{'id':'b','handle':'b'}]})
        self.assertEqual(len(c.calls),1)
        self.assertEqual([r['status'] for r in result['accounts']],['unavailable','unavailable'])

if __name__ == '__main__': unittest.main()

class PublicMetricsTests(unittest.TestCase):
    def test_raw_views_only_and_per_account_post_fetch_clock(self):
        times = iter([datetime(2026,12,3,2,0,40,tzinfo=timezone.utc),
                      datetime(2026,12,3,2,1,20,tzinfo=timezone.utc)])
        class RawClient(Client):
            def fetch_search(self, query, **kwargs):
                tweets = super().fetch_search(query, **kwargs)
                # Only raw metadata captured during this query is evidence.
                self._public_metadata['2'] = {'views': '0' if len(self.calls) == 1 else '321'}
                tweets[0].views = 99999
                return tweets
        c = RawClient()
        result = collect_history(c, {'accounts':[{'id':'a','handle':'a'},{'id':'b','handle':'b'}]},
                                 datetime(2026,12,3,2,tzinfo=timezone.utc), clock=lambda: next(times))
        self.assertEqual([r['records'][0]['impressions'] for r in result['accounts']], [0,321])
        self.assertEqual([r['observedAt'] for r in result['accounts']],
                         ['2026-12-03T02:00:40+00:00','2026-12-03T02:01:20+00:00'])
        self.assertEqual(len(c.calls), 2)

    def test_missing_raw_never_uses_model_zero_or_previous_metadata(self):
        for raw in [None, '', '-1', '1.5', True, 9007199254740992]:
            class RawClient(Client):
                def fetch_search(self, query, **kwargs):
                    tweets = super().fetch_search(query, **kwargs)
                    self._public_metadata['2'] = {'views': raw}
                    tweets[0].views = 0
                    return tweets
            result = collect_history(RawClient(), {'accounts':[{'id':'a','handle':'a'}]})
            self.assertIsNone(result['accounts'][0]['records'][0]['impressions'], repr(raw))
        c = Client()
        c._public_metadata = {'2': {'views': '444'}}
        result = collect_history(c, {'accounts':[{'id':'a','handle':'a'}]})
        self.assertIsNone(result['accounts'][0]['records'][0]['impressions'])

    def test_denied_fetch_has_no_fabricated_observation_timestamp(self):
        class DeniedClient(Client):
            def fetch_search(self, *args, **kwargs):
                self.calls.append(args)
                raise RuntimeError('rate limited')
        c = DeniedClient()
        result = collect_history(c, {'accounts':[{'id':'a','handle':'a'},{'id':'b','handle':'b'}]})
        self.assertEqual(len(c.calls), 1)
        self.assertTrue(all('observedAt' not in r for r in result['accounts']))
        self.assertEqual(result['accounts'][0]['reason'], 'public-read-stopped')
