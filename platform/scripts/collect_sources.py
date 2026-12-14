#!/usr/bin/env python3
"""Read-only public X collector. JSON request on stdin, flushed public JSONL out.
Run as xreader. The persistent account gate must be shared by every reader process.
"""
import contextlib
import fcntl
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import json
import os
from pathlib import Path
import pwd
import random
import re
import sys
import time
from urllib.parse import urlsplit


def public_reason(error):
    code = getattr(error, 'error_code', None)
    status = getattr(error, 'status_code', None)
    if code == 'rate_limited' or status == 429:
        return 'rate_limited'
    if code == 'not_authenticated' or status in (401, 403):
        return 'login_required'
    return 'collection_failed'


class ReadStopped(RuntimeError):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def queries(config):
    values = config.get('searchQueries') or config.get('queries') or config.get('keywords') or [q for group in config.get('policy', {}).get('query_groups', []) for q in group]
    if isinstance(values, str):
        values = values.splitlines()
    result = [v.strip() for v in values if isinstance(v, str) and v.strip()]
    if not result and not config.get('sourceAccounts') and config.get('reviewEligibility'):
        result = ['(#蓝V交友 OR #蓝V互关 OR #蓝V新人 OR #浇朋友) lang:zh min_replies:5 -filter:replies -filter:retweets']
    for handle in config.get('sourceAccounts', []):
        handle = handle.lstrip('@')
        if re.fullmatch(r'[A-Za-z0-9_]{1,15}', handle):
            result.append('from:' + handle)
    return list(dict.fromkeys(result))


PROTECTED_PUBLISHER_HANDLES = {'main_publisher', 'second_publisher', 'archived_account'}


class Reader:
    def __init__(self, client, account, state_dir, min_interval_seconds=40, max_jitter_seconds=0):
        if not re.fullmatch(r'[A-Za-z0-9_]{1,15}', account):
            raise ValueError('Configure readerAccount before collection')
        self.client, self.account, self.verified = client, account.lower(), False
        self.min_interval = max(40, int(min_interval_seconds))
        self.max_jitter = max(0, int(max_jitter_seconds))
        self.stopped = False
        client._public_parents = {}
        client._public_metadata = {}
        client._public_blue = set()
        self.state = Path(state_dir)
        self.state.mkdir(parents=True, exist_ok=True)
        request = client._api_request
        def next_delay():
            return self.min_interval + (random.randint(0, self.max_jitter) if self.max_jitter > 0 else 0)
        def read(url, method='GET', body=None):
            parsed = urlsplit(url)
            operation = parsed.path.rsplit('/', 1)[-1]
            if (self.stopped or parsed.scheme != 'https' or parsed.netloc != 'x.com'
                or operation not in {'list.json', 'UserByScreenName', 'SearchTimeline', 'TweetDetail'}
                or method not in {'GET', 'POST'} or (method == 'POST' and operation != 'SearchTimeline')
                or (not self.verified and operation not in {'list.json', 'UserByScreenName'})):
                raise RuntimeError('Read-only endpoint blocked')
            # Lock and wall clock survive process restart; reserve before dispatch,
            # then persist completion even after failed requests.
            with (self.state / (self.account + '.lock')).open('a+') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                stamp = self.state / (self.account + '.next')
                remaining = float(stamp.read_text()) - time.time() if stamp.exists() else 0
                if remaining > 0:
                    time.sleep(remaining)
                stamp.write_text(str(time.time() + self.min_interval))
                try:
                    value = request(url, method=method, body=body)
                    if operation == 'list.json':
                        users = value.get('users') if isinstance(value, dict) else value
                        if not isinstance(users, list) or not users:
                            raise RuntimeError('Reader identity mismatch')
                        handles = [str(u.get('user', u).get('screen_name', '')).lower() for u in users if isinstance(u, dict)]
                        if not handles or handles[0] != self.account or any(h in PROTECTED_PUBLISHER_HANDLES for h in handles):
                            raise RuntimeError('Reader identity mismatch')
                    def metadata(node, promoted=False):
                        if isinstance(node, list):
                            for child in node: metadata(child, promoted)
                        elif isinstance(node, dict):
                            promoted = promoted or bool(node.get('promotedMetadata')) or str(node.get('entryId', '')).startswith('promoted-')
                            legacy = node.get('legacy', {})
                            ident = str(node.get('rest_id', ''))
                            if ident and 'full_text' in legacy:
                                parent = legacy.get('in_reply_to_status_id_str') or legacy.get('in_reply_to_status_id')
                                client._public_parents[ident] = str(parent) if parent else None
                                client._public_metadata[ident] = {'parent': parent, 'quote': bool(legacy.get('is_quote_status') or node.get('quoted_status_result')), 'promoted': promoted,
                                    'likes': legacy.get('favorite_count'), 'views': node.get('views', {}).get('count')}
                                user = node.get('core', {}).get('user_results', {}).get('result', {})
                                if user.get('is_blue_verified') is True:
                                    client._public_blue.add(ident)
                            for child in node.values(): metadata(child, promoted)
                    metadata(value)
                    return value
                except Exception as error:
                    self.stopped = True
                    raise ReadStopped(public_reason(error)) from None
                finally:
                    stamp.write_text(str(time.time() + next_delay()))
        client._api_request = read

    def verify(self):
        if hasattr(self.client, '_api_get'):
            data = self.client._api_get('https://x.com/i/api/1.1/account/multi/list.json')
            users = data.get('users') if isinstance(data, dict) else data
            primary = users[0].get('user', users[0]).get('screen_name', '') if isinstance(users, list) and users else ''
            if str(primary).lower() != self.account:
                raise RuntimeError('Reader identity mismatch')
        elif self.client.fetch_me().screen_name.lower() != self.account:
            raise RuntimeError('Reader identity mismatch')
        self.verified = True


def row(tweet):
    handle = tweet.author.screen_name
    ident = str(tweet.id)
    return {'id': ident, 'handle': handle, 'body': getattr(tweet, 'text', '') or '',
            'url': 'https://x.com/' + handle + '/status/' + ident}


def eligible(client, tweet, config):
    ident = str(tweet.id)
    meta = getattr(client, '_public_metadata', {}).get(ident)
    if getattr(tweet, 'is_promoted', False) or getattr(tweet, 'is_retweet', False):
        return False
    if config.get('requireBlue') or config.get('reviewEligibility'):
        if ident not in getattr(client, '_public_blue', set()):
            return False
    if config.get('reviewEligibility'):
        try:
            created = parsedate_to_datetime(tweet.created_at)
            now = datetime.now(timezone.utc)
            recent = created.tzinfo is not None and now - timedelta(hours=24) <= created <= now
        except (TypeError, ValueError, AttributeError):
            recent = False
        own = {config.get('readerAccount', '').lstrip('@').lower(), config.get('publisherAccount', 'main_publisher').lstrip('@').lower()}
        if not (meta is not None and not meta['parent'] and not meta['quote'] and not meta['promoted']
                and not getattr(tweet, 'quoted_tweet', None) and getattr(tweet.author, 'verified', False)
                and tweet.author.screen_name.lower() not in own and getattr(tweet, 'lang', '') == 'zh'
                and re.search(r'[\u3400-\u9fff]', tweet.text)
                and re.search(r'[#＃](蓝v交友|蓝v互关|蓝v新人|浇朋友)(?![\w])', tweet.text, re.I) and recent):
            return False
    policy = config.get('policy', {})
    if config.get('requireTraffic') or 'min_likes' in policy or 'min_views' in policy:
        thresholds = [policy.get('min_likes'), policy.get('min_views')]
        if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 for v in thresholds):
            raise ValueError('Configure original numeric traffic thresholds')
        def number(value):
            if isinstance(value, bool): return None
            try: return int(value) if value is not None else None
            except (ValueError, TypeError): return None
        likes = number((meta or {}).get('likes', getattr(tweet, 'favorite_count', getattr(tweet, 'like_count', None))))
        views = number((meta or {}).get('views', getattr(tweet, 'view_count', None)))
        if not ((likes is not None and likes >= thresholds[0]) or (views is not None and views >= thresholds[1])):
            return False
    return True


def collect(client, config, exclude, output=sys.stdout):
    seen = set(exclude)
    review = config.get('reviewEligibility', False)
    limit = min(3 if review else 100, max(1, int(config.get('dailyLimit', 3))))
    count = fetched = 0
    for query in queries(config):
        for tweet in client.fetch_search(query, count=20, product='Latest'):
            ident = str(tweet.id)
            if ident in seen or not eligible(client, tweet, config):
                continue
            seen.add(ident)
            replies = []
            if config.get('collectReplies'):
                if fetched >= (5 if review else 100):
                    return
                fetched += 1
                details = client.fetch_tweet_detail(ident, count=20)
                root = next((t for t in details if str(t.id) == ident), None)
                if root is None or not eligible(client, root, config):
                    continue
                own = {config.get('readerAccount', '').lstrip('@').lower(), config.get('publisherAccount', 'main_publisher').lstrip('@').lower(), root.author.screen_name.lower()}
                reply_ids = set()
                for reply in details:
                    parent = client._public_parents.get(str(reply.id), getattr(reply, 'in_reply_to_status_id', None))
                    meta = getattr(client, '_public_metadata', {}).get(str(reply.id), {})
                    if (str(parent) == ident and str(reply.id) not in reply_ids and reply.author.screen_name.lower() not in own
                            and not meta.get('promoted') and not meta.get('quote') and not getattr(reply, 'is_promoted', False)
                            and not getattr(reply, 'is_retweet', False) and not getattr(reply, 'quoted_tweet', None)):
                        replies.append(dict(row(reply), parent=ident))
                        reply_ids.add(str(reply.id))
            else:
                root = tweet
            print(json.dumps({'root': row(root), 'replies': replies, 'query': query, 'metrics': {key: getattr(client, '_public_metadata', {}).get(str(root.id), {}).get(key) for key in ('likes', 'views')}}, ensure_ascii=False), file=output, flush=True)
            count += 1
            if count >= limit:
                return


def main():
    request = json.load(sys.stdin)
    from reader_profile import assert_profile
    assert_profile(request['config'].get('readerAccount', ''))
    config = request['config']
    if not queries(config):
        raise RuntimeError('Configure searchQueries or sourceAccounts')
    from twitter_cli.cli import _get_client
    output = sys.stdout
    with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
        client = _get_client({'rateLimit': {'maxRetries': 0, 'requestDelay': 0, 'maxCount': 20}}, quiet=True)
        reader = Reader(client, config.get('readerAccount', '').lstrip('@'), os.environ.get('X_READER_STATE', str(Path.home() / '.local/state/x-reader')))
        reader.verify()
        collect(client, config, request.get('exclude', []), output)


def run():
    try:
        main()
    except Exception as error:
        reason = error.reason if isinstance(error, ReadStopped) else public_reason(error)
        print(json.dumps({'event': 'collector-error', 'reason': reason}), flush=True)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(run())
