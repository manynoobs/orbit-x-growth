#!/usr/bin/env python3
"""Read public publisher activity through the shared xreader request gate."""
import contextlib
from datetime import datetime, timezone, timedelta
from email.utils import parsedate_to_datetime
import json
import os
from pathlib import Path
import pwd
import re
import sys
from collect_sources import Reader


def instant(value):
    try:
        return parsedate_to_datetime(value).astimezone(timezone.utc).isoformat()
    except (ValueError, TypeError):
        try:
            return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc).isoformat()
        except (ValueError, TypeError, AttributeError):
            return None


def collect_history(client, config, now=None, clock=None):
    clock = clock or (lambda: datetime.now(timezone.utc))
    now = now or datetime.now(timezone.utc)
    start = now - timedelta(hours=26)
    rows = []
    stopped = False
    for account in config.get('accounts', []):
        handle = str(account.get('handle', '')).lstrip('@')
        result = dict(accountId=account['id'], handle=handle,
                      status='unavailable', records=[], coverage=dict(start=start.isoformat(), end=now.isoformat(), complete=False))
        rows.append(result)
        if stopped or not re.fullmatch(r'[A-Za-z0-9_]{1,15}', handle):
            continue
        try:
            # include:nativeretweets is intentionally absent; include:nativeretweets does not affect replies.
            client._public_metadata = {}
            tweets = client.fetch_search('from:' + handle + ' since:' + start.strftime('%Y-%m-%d') + ' -filter:retweets', count=100, product='Latest')
            # The shared Reader may sleep before dispatch. Measure after this account's fetch.
            result['observedAt'] = clock().isoformat()
            result['coverage']['end'] = result['observedAt']
            for tweet in tweets:
                if tweet.author.screen_name.lower() != handle.lower():
                    raise RuntimeError('Publisher identity mismatch')
                if getattr(tweet, 'is_retweet', False) or getattr(tweet, 'is_promoted', False):
                    continue
                ident, sent = str(tweet.id), instant(tweet.created_at)
                if not sent:
                    raise RuntimeError('Missing public timestamp')
                parent = client._public_parents.get(ident)
                record = dict(id=ident, handle=handle, text=tweet.text, url='https://x.com/' + handle + '/status/' + ident, sentAt=sent)
                raw = getattr(client, '_public_metadata', {}).get(ident, {}).get('views')
                # Model defaults (tweet.views == 0) are not a public measurement.
                views = int(raw) if isinstance(raw, str) and re.fullmatch(r'[0-9]+', raw) else raw
                valid = type(views) is int and 0 <= views <= 9007199254740991
                record['impressions'] = views if valid else None
                if not valid:
                    record['impressionsReason'] = 'impressions-unavailable'
                if parent:
                    record['parentId'] = parent
                result['records'].append(record)
            # A saturated bounded query is explicitly partial; search is public indexed visibility.
            result['coverage'].update(complete=len(tweets) < 100, source='public-x-search', limit=100)
            result['status'] = 'ok'
        except Exception:
            result['reason'] = 'public-read-stopped'
            result['status'] = 'partial' if result['records'] else 'unavailable'
            stopped = True
    return {'accounts': rows}


def main():
    request = json.load(sys.stdin)
    from reader_profile import assert_profile
    assert_profile(request['config'].get('readerAccount', ''))
    from twitter_cli.cli import _get_client
    output = sys.stdout
    with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
        client = _get_client({'rateLimit': {'maxRetries': 0, 'requestDelay': 0, 'maxCount': 100}}, quiet=True)
        reader = Reader(client, request['config']['readerAccount'].lstrip('@'), os.environ.get('X_READER_STATE', str(Path.home() / '.local/state/x-reader')))
        reader.verify()
        result = collect_history(client, request['config'])
    print(json.dumps(result, ensure_ascii=False), file=output, flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Public history read stopped.', file=sys.stderr)
        raise SystemExit(1)
