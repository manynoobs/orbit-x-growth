#!/usr/bin/env python3
"""Collect public Chinese blue-V friendship originals into the social library."""
import argparse
import contextlib
import fcntl
from datetime import date, datetime, timedelta, timezone
from difflib import SequenceMatcher
import hashlib
import json
import os
import re
import select
import sys
import subprocess
import time
import unicodedata
from pathlib import Path
from zoneinfo import ZoneInfo
from urllib.error import HTTPError, URLError

from cloud_agent import post


TARGET = 100
MIN_VIEWS = 600
NEW_YORK = ZoneInfo('America/New_York')
HONG_KONG = ZoneInfo('Asia/Hong_Kong')
MAX_QUERIES = 90
STRICT_MIN_INTERVAL = 90
STRICT_JITTER = 60
MAX_QUERIES_PER_READER_DAY = 12
MAX_QUERIES_PER_SESSION = 4
SESSION_COOLDOWN_SECONDS = 35 * 60
QUIET_HOURS_HKT = (0, 7)
READER = 'legacy_reader'
PUBLISHER_HANDLES = {'main_publisher', 'archived_account'}
OWN_HANDLES = {READER, *PUBLISHER_HANDLES}


def reader_linux_user(handle):
    clean = str(handle or '').lstrip('@').lower()
    if not re.fullmatch(r'[a-z0-9_]{1,15}', clean) or clean in PUBLISHER_HANDLES:
        raise ValueError('Invalid isolated reader handle')
    if clean == 'legacy_reader':
        return 'xreader'
    return 'xr_' + hashlib.sha256(clean.encode()).hexdigest()[:16]


def is_quiet_hours_hkt(now=None):
    current = (now or datetime.now(timezone.utc)).astimezone(HONG_KONG)
    start, end = QUIET_HOURS_HKT
    return start <= current.hour < end
SOCIAL_QUERY = ('(#蓝V交友 OR #蓝V互关 OR #蓝V新人 OR #浇朋友) '
                '(出摊 OR 有关必回 OR 真诚浇友 OR 来交朋友 OR 回关 OR 活人互关 OR 互关 OR 互粉 OR 找朋友 OR 扩列) '
                'lang:zh -filter:replies -filter:retweets')
HASHTAG_RE = re.compile(r'[#＃](蓝v交友|蓝v互关|蓝v新人|浇朋友)(?![\w])', re.I)
TOPIC_RE = re.compile(r'(蓝\s*v\s*(交友|互关|新人)|浇朋友|互关|互粉|交友|交朋友|找朋友|扩列|认识朋友)', re.I)
BODY_RE = re.compile(r'(出摊|有关必回|真诚浇友|来交朋友|回关|活人互关|互关|互粉|找朋友|扩列|交朋友|交友)', re.I)
CHINESE_RE = re.compile(r'[\u3400-\u9fff]')
TAG_RE = re.compile(r'[#＃]([\w\u3400-\u9fff]+)')


class InventoryError(RuntimeError):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def normalize_id(value):
    """Normalize an ID or X status URL to its numeric tweet ID."""
    value = str(value or '').strip()
    match = re.search(r'(?:/status/)?(\d+)(?:[/?#].*)?$', value)
    return match.group(1) if match else ''


def normalize_text(value):
    return ' '.join(unicodedata.normalize('NFKC', str(value or '')).split())


def body_has_friendship_terms(text):
    body = re.sub(r'[#＃][\w\u3400-\u9fff]+', ' ', str(text or ''))
    return bool(BODY_RE.search(body))


def is_near_duplicate(text, known_texts, threshold=0.94):
    text = normalize_text(text)
    if not text:
        return True
    for known in known_texts:
        known = normalize_text(known)
        if text == known:
            return True
        # Avoid rejecting short posts based on a coincidental common phrase.
        if min(len(text), len(known)) >= 40 and SequenceMatcher(None, text, known, autojunk=False).ratio() >= threshold:
            return True
    return False


def local_day():
    return datetime.now(NEW_YORK).date()


def batch_id(day=None):
    return 'social-100-' + (day or local_day()).strftime('%Y%m%d')


def fresh_queries(today=None, max_queries=6):
    """Live recent-window queries (no until: cutoff) to capture hot posts within hours."""
    today = today or local_day()
    since_day = (today - timedelta(days=1)).isoformat()
    queries = [
        f'{SOCIAL_QUERY} since:{since_day}',
        f'(#蓝V互关 OR #蓝V交友) min_faves:5 lang:zh -filter:replies -filter:retweets since:{since_day}',
        f'#蓝V互关 (出摊 OR 互关 OR 回关 OR 活人 OR 交朋友) lang:zh -filter:replies -filter:retweets since:{since_day}',
        f'#蓝V交友 (出摊 OR 互关 OR 交友 OR 找朋友 OR 扩列) lang:zh -filter:replies -filter:retweets since:{since_day}',
        f'#浇朋友 (出摊 OR 互关 OR 浇友 OR 交朋友 OR 活人) lang:zh -filter:replies -filter:retweets since:{since_day}',
        f'#蓝V新人 (互关 OR 交友 OR 报道 OR 报到 OR 交朋友) lang:zh -filter:replies -filter:retweets since:{since_day}',
    ]
    return queries[:max(0, min(max_queries, len(queries)))]


def promo_outlier_queries(today=None):
    """Rotate 2 high-intent queries/day across 4 focused Outlier pools within the strict low-speed budget."""
    today = today or local_day()
    since_week = (today - timedelta(days=7)).isoformat()
    pools = [
        f'Claude (封号 OR 降智 OR 住宅IP OR 静态住宅 OR 家宽 OR 纯净度) lang:zh -filter:replies -filter:retweets since:{since_week}',
        f'Claude (订阅 OR 成品号 OR 代充 OR KYC OR 停用 OR 分流) lang:zh -filter:replies -filter:retweets since:{since_week}',
        f'"Claude Code" (封号 OR 代理 OR 分流 OR 终端 OR 稳用) lang:zh -filter:replies -filter:retweets since:{since_week}',
        f'("独立开发" OR "Cursor" OR "AI工具" OR "静态住宅") min_faves:30 lang:zh -filter:replies -filter:retweets since:{since_week}',
    ]
    start = (today.toordinal() * 2) % len(pools)
    return [pools[start], pools[(start + 1) % len(pools)]]


def outlier_row(client, tweet, reader_handle=READER):
    """Extract an Outlier promo source only if views / max(followers, 1000) >= 5.0."""
    ident = normalize_id(getattr(tweet, 'id', ''))
    author_obj = getattr(tweet, 'author', None)
    handle = str(getattr(author_obj, 'screen_name', '') or '').lstrip('@').lower()
    text = getattr(tweet, 'text', '') or ''
    if not ident or not handle or not text.strip() or handle in OWN_HANDLES or handle == reader_handle:
        return None
    if getattr(tweet, 'is_retweet', False) or getattr(tweet, 'is_promoted', False) or getattr(tweet, 'quoted_tweet', None):
        return None
    if not CHINESE_RE.search(text):
        return None
    meta = getattr(client, '_public_metadata', {}).get(ident) or {}
    views = _number(meta.get('views')) if _number(meta.get('views')) is not None else _number(getattr(tweet, 'view_count', None))
    followers = _number(getattr(author_obj, 'followers_count', None))
    if followers is None:
        followers = _number(getattr(author_obj, 'followers', None))
    if views is None or followers is None:
        return None
    score = views / max(followers, 1000)
    if score < 5.0:
        return None
    likes = _number(meta.get('likes')) if _number(meta.get('likes')) is not None else (_number(getattr(tweet, 'favorite_count', None)) or 0)
    bookmarks = _number(getattr(tweet, 'bookmark_count', None)) or 0
    replies = _number(getattr(tweet, 'reply_count', None)) or 0
    return {
        'sourceId': ident, 'author': handle, 'text': text,
        'views': views, 'followers': followers, 'likes': likes,
        'bookmarks': bookmarks, 'replies': replies,
        'outlierScore': round(score, 2),
        'postedAt': _posted_at(tweet),
        'captureReader': reader_handle,
    }


def research_row(client, tweet, reader_handle=READER):
    """Capture structural promotion signals for low-speed read-only market research."""
    ident = normalize_id(getattr(tweet, 'id', ''))
    author_obj = getattr(tweet, 'author', None)
    handle = str(getattr(author_obj, 'screen_name', '') or '').lstrip('@').lower()
    text = getattr(tweet, 'text', '') or ''
    if not ident or not handle or not text.strip() or handle in OWN_HANDLES or handle == reader_handle:
        return None
    if getattr(tweet, 'is_retweet', False) or getattr(tweet, 'is_promoted', False):
        return None
    meta = getattr(client, '_public_metadata', {}).get(ident) or {}
    views = _number(meta.get('views')) if _number(meta.get('views')) is not None else (_number(getattr(tweet, 'view_count', None)) or 0)
    followers = _number(getattr(author_obj, 'followers_count', None))
    if followers is None:
        followers = _number(getattr(author_obj, 'followers', None)) or 0
    likes = _number(meta.get('likes')) if _number(meta.get('likes')) is not None else (_number(getattr(tweet, 'favorite_count', None)) or 0)
    bookmarks = _number(getattr(tweet, 'bookmark_count', None)) or 0
    replies = _number(getattr(tweet, 'reply_count', None)) or 0
    retweets = _number(getattr(tweet, 'retweet_count', None)) or 0
    media = getattr(tweet, 'media', None) or []
    urls = getattr(tweet, 'urls', None) or []
    return {
        'sourceId': ident,
        'author': handle,
        'text': text[:500],
        'views': views,
        'followers': followers,
        'likes': likes,
        'bookmarks': bookmarks,
        'replies': replies,
        'retweets': retweets,
        'outlierScore': round(views / max(followers, 1000), 2),
        'hasUrl': bool(urls) or bool(re.search(r'https?://|\.[a-z]{2,6}\b', text, re.I)),
        'hasMedia': bool(media),
        'hasArticle': '/article/' in text or bool(getattr(tweet, 'article', None)),
        'blankLines': len(re.findall(r'\n\s*\n', text)),
        'postedAt': _posted_at(tweet),
        'captureReader': reader_handle,
    }


def day_queries(today=None, days=90, max_queries=MAX_QUERIES):
    """Try targeted variants, then progressively older date windows."""
    today = today or local_day()
    variants = [SOCIAL_QUERY] + [tag + ' (互关 OR 回关 OR 交友 OR 找朋友 OR 出摊) '
        'lang:zh -filter:replies -filter:retweets'
        for tag in ('#蓝V互关', '#蓝V交友', '#浇朋友', '#蓝V新人')]
    result = []
    for offset in range(days):
        day = today - timedelta(days=offset + 1)
        # Several distinct terms help when the most recent pages are duplicates.
        terms = variants if offset < 5 else [variants[offset % len(variants)]]
        for term in terms:
            bounds = f'since:{day.isoformat()} until:{(day + timedelta(days=1)).isoformat()}'
            variant = variants.index(term)
            if variant:
                hour = (12, 18, 6, 9)[variant - 1]
                cutoff = datetime(day.year, day.month, day.day, hour, tzinfo=timezone.utc)
                max_id = ((int(cutoff.timestamp()) * 1000 - 1288834974657) << 22) - 1
                bounds += f' max_id:{max_id}'
            result.append(f'{term} {bounds}')
    return result[:min(max_queries, MAX_QUERIES)]


def query_path(directory, query):
    digest = hashlib.sha256(query.encode()).hexdigest()[:16]
    return Path(directory) / f'query-{digest}.json'


def load_saved(directory):
    rows = []
    for path in sorted(Path(directory).glob('query-*.json')):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            payload = json.loads(path.read_text(encoding='utf-8'))
            if isinstance(payload, dict) and isinstance(payload.get('rows'), list):
                rows.extend(row for row in payload['rows'] if isinstance(row, dict))
        except (OSError, ValueError):
            continue
    return rows


def save_query(directory, query, rows):
    path = query_path(directory, query)
    payload = {'query': query, 'capturedAt': datetime.now(timezone.utc).isoformat(), 'rows': rows}
    temp = path.with_suffix('.json.tmp')
    with temp.open('w', encoding='utf-8') as stream:
        json.dump(payload, stream, ensure_ascii=False, separators=(',', ':'))
        stream.flush()
        import os
        os.fsync(stream.fileno())
    temp.replace(path)
    return path


def _number(value):
    if isinstance(value, str) and re.fullmatch(r'[0-9]+', value):
        return int(value)
    return value if type(value) is int and value >= 0 else None


def valid_inventory_row(row, expected_reader=None):
    if not isinstance(row, dict) or row.get('library') != 'social':
        return False
    ident = normalize_id(row.get('sourceId'))
    handle = str(row.get('author') or '').lstrip('@').lower()
    text = row.get('text')
    metadata = row.get('metadata')
    reader = str((metadata or {}).get('captureReader') or '').lstrip('@').lower() if isinstance(metadata, dict) else ''
    allowed_reader = (reader == expected_reader.lstrip('@').lower()) if expected_reader else (reader == READER)
    if (not ident or row.get('id') != f'social:{ident}' or not re.fullmatch(r'[a-z0-9_]{1,15}', handle)
            or handle in OWN_HANDLES or handle == reader or not isinstance(text, str) or not text.strip()
            or not isinstance(metadata, dict) or metadata.get('blueVerified') is not True
            or not allowed_reader or reader in PUBLISHER_HANDLES
            or not isinstance(metadata.get('metrics'), dict)
            or (_number(row.get('views')) or 0) < MIN_VIEWS
            or (_number(metadata.get('metrics', {}).get('views')) or 0) < MIN_VIEWS
            or not HASHTAG_RE.search(text) or not TOPIC_RE.search(text) or not body_has_friendship_terms(text)
            or not CHINESE_RE.search(text)):
        return False
    return row.get('url') == f'https://x.com/{handle}/status/{ident}'


def _posted_at(tweet):
    value = getattr(tweet, 'created_at', None)
    if not value:
        return None
    if isinstance(value, datetime):
        created = value
    else:
        try:
            from email.utils import parsedate_to_datetime
            created = parsedate_to_datetime(str(value))
        except (TypeError, ValueError, OverflowError):
            return None
    return created.astimezone(timezone.utc).isoformat() if created.tzinfo else created.replace(tzinfo=timezone.utc).isoformat()


def source_row(client, tweet, query, captured_at=None, reader_handle=READER):
    """Return a social-library row only for a public blue-V original on-topic post."""
    reader_clean = str(reader_handle or READER).lstrip('@').lower()
    ident = normalize_id(getattr(tweet, 'id', ''))
    author_obj = getattr(tweet, 'author', None)
    handle = str(getattr(author_obj, 'screen_name', '') or '').lstrip('@').lower()
    text = getattr(tweet, 'text', '') or ''
    if not ident or not handle or not text.strip():
        return None
    if handle in OWN_HANDLES or handle == reader_clean:
        return None
    if ident not in getattr(client, '_public_blue', set()):
        return None
    metadata = getattr(client, '_public_metadata', {}).get(ident)
    if not metadata or metadata.get('parent') or metadata.get('quote') or metadata.get('promoted'):
        return None
    if getattr(tweet, 'is_retweet', False) or getattr(tweet, 'is_promoted', False) or getattr(tweet, 'quoted_tweet', None):
        return None
    if getattr(tweet, 'lang', '') not in ('zh', 'zh-cn', 'zh-tw', 'zh-hk') or not CHINESE_RE.search(text):
        return None
    if not HASHTAG_RE.search(text) or not TOPIC_RE.search(text) or not body_has_friendship_terms(text):
        return None
    posted = _posted_at(tweet)
    if not posted:
        return None
    metrics = {
        'likes': _number(getattr(tweet, 'favorite_count', getattr(tweet, 'like_count', None))),
        'views': _number(getattr(tweet, 'view_count', None)),
        'replies': _number(getattr(tweet, 'reply_count', None)),
        'retweets': _number(getattr(tweet, 'retweet_count', None)),
    }
    # Reader metadata comes directly from the public X response and wins when present.
    for key in ('likes', 'views'):
        metrics[key] = _number(metadata.get(key)) if _number(metadata.get(key)) is not None else metrics[key]
    if metrics['views'] is None or metrics['views'] < MIN_VIEWS:
        return None
    url = f'https://x.com/{handle}/status/{ident}'
    captured_at = captured_at or datetime.now(timezone.utc).isoformat()
    return {
        'library': 'social', 'id': f'social:{ident}', 'text': text, 'author': handle,
        'url': url, 'postedAt': posted, 'capturedAt': captured_at,
        'likes': metrics['likes'], 'views': metrics['views'], 'replies': metrics['replies'],
        'reposts': metrics['retweets'], 'status': None, 'reason': None, 'hook': None,
        'query': query, 'kind': None, 'origin': 'live-social-inventory', 'sourceId': ident,
        'tags': TAG_RE.findall(text), 'style': None,
        'metadata': {'id': ident, 'metrics': metrics, 'origin': 'live-social-inventory',
                     'tab': 'latest', 'blueVerified': True, 'captureReader': reader_clean},
    }


class StockServiceUnavailable(Exception):
    pass


def _inventory(batch):
    try:
        response = post('/api/runner/social-stock', {'action': 'inventory', 'batchId': batch})
    except HTTPError as error:
        if error.code == 400 or 500 <= error.code < 600:
            raise StockServiceUnavailable() from None
        raise
    except (URLError, TimeoutError):
        raise StockServiceUnavailable() from None
    if not isinstance(response, dict) or not isinstance(response.get('ids'), list) or not isinstance(response.get('texts'), list):
        raise RuntimeError('social-stock inventory response invalid')
    return ({normalize_id(value) for value in response['ids'] if normalize_id(value)},
            {normalize_text(value) for value in response['texts'] if normalize_text(value)})


def _import_rows(rows, batch=None):
    # The route is idempotent on source ID and caps this dated batch at 100.
    for attempt in range(2):
        try:
            response = post('/api/runner/social-stock', {'action': 'import', 'batchId': batch or batch_id(), 'rows': rows})
            if not isinstance(response, dict) or type(response.get('added')) is not int or type(response.get('totalAdded')) is not int:
                raise RuntimeError('social-stock import response invalid')
            return response
        except Exception as error:
            # Never retry an authentication or authorization failure.
            if attempt or getattr(error, 'code', None) in (401, 403):
                raise
            time.sleep(2)


def _import_in_chunks(rows, batch=None):
    response = None
    for offset in range(0, len(rows), 100):
        response = _import_rows(rows[offset:offset + 100], batch)
    return response or _import_rows([], batch)


def _reader_client(reader_handle=READER, min_interval=STRICT_MIN_INTERVAL, max_jitter=STRICT_JITTER):
    from collect_sources import Reader
    from twitter_cli import client as twitter_client
    from twitter_cli.cli import _get_client

    # Match the existing public reader's no-retry configuration and disable
    # hidden timeline pagination, keeping each X search to one page of <=20.
    parse = twitter_client.parse_timeline_response
    def one_page(*args, **kwargs):
        tweets, _cursor = parse(*args, **kwargs)
        return tweets, None
    twitter_client.parse_timeline_response = one_page
    client = _get_client({'rateLimit': {'maxRetries': 0, 'requestDelay': 0, 'maxCount': 20}}, quiet=True)
    reader = Reader(client, reader_handle, Path.home() / '.local/state/x-reader',
                    min_interval_seconds=max(STRICT_MIN_INTERVAL, min_interval),
                    max_jitter_seconds=max(0, max_jitter))
    return client, reader


def _search_page(client, query, reader_handle=READER):
    # The timeline parser has been patched to discard its cursor; this call
    # therefore cannot silently fetch another page.
    tweets = client.fetch_search(query, count=20, product='Latest')
    captured_at = datetime.now(timezone.utc).isoformat()
    rows, known_ids, known_texts = [], set(), set()
    for tweet in tweets[:20]:
        row = source_row(client, tweet, query, captured_at, reader_handle=reader_handle)
        if not row:
            continue
        ident, text = normalize_id(row['sourceId']), normalize_text(row['text'])
        if ident in known_ids or is_near_duplicate(text, known_texts):
            continue
        known_ids.add(ident)
        known_texts.add(text)
        rows.append(row)
    return rows


def _reader_session_main(reader_handle=READER, min_interval=STRICT_MIN_INTERVAL, max_jitter=STRICT_JITTER):
    quiet = open(os.devnull, 'w')
    try:
        with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
            client, reader = _reader_client(reader_handle, min_interval=min_interval, max_jitter=max_jitter)
            # Verify exactly once before the first query. Reader wraps this and all
            # later X calls with the strict persisted randomized post-response gate.
            reader.verify()
    except Exception as error:
        reason = getattr(error, 'reason', None)
        if reason not in ('rate_limited', 'login_required', 'collection_failed'):
            reason = 'reader_identity_mismatch'
        print(json.dumps({'event': 'reader-error', 'reason': reason}), flush=True)
        return 1
    print(json.dumps({'event': 'ready'}), flush=True)
    for line in sys.stdin:
        try:
            request = json.loads(line)
            query = request.get('query') if isinstance(request, dict) else None
            mode = request.get('mode', 'social') if isinstance(request, dict) else 'social'
            if query == 'quit':
                return 0
            if not isinstance(query, str) or not query:
                print(json.dumps({'event': 'reader-error', 'reason': 'collection_failed'}), flush=True)
                return 1
            with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                if mode == 'promo-outliers':
                    tweets = client.fetch_search(query, count=20, product='Top')
                    rows = [r for r in (outlier_row(client, t, reader_handle=reader_handle) for t in tweets[:20]) if r]
                elif mode == 'research':
                    tweets = client.fetch_search(query, count=20, product='Top')
                    rows = [r for r in (research_row(client, t, reader_handle=reader_handle) for t in tweets[:20]) if r]
                else:
                    rows = _search_page(client, query, reader_handle=reader_handle)
            print(json.dumps({'rows': rows}, ensure_ascii=False), flush=True)
        except Exception as error:
            reason = getattr(error, 'reason', None)
            if reason not in ('rate_limited', 'login_required', 'collection_failed'):
                reason = 'collection_failed'
            print(json.dumps({'event': 'reader-error', 'reason': reason}), flush=True)
            return 1
    quiet.close()
    return 0


class ReaderSession:
    """Keep one isolated, clean X reader process for the full micro-session."""
    def __init__(self, timeout=240, reader_handle=READER, min_interval=STRICT_MIN_INTERVAL, max_jitter=STRICT_JITTER):
        self.timeout = timeout
        self.reader_handle = str(reader_handle or READER).lstrip('@').lower()
        self.min_interval = max(STRICT_MIN_INTERVAL, int(min_interval))
        self.max_jitter = max(0, int(max_jitter))
        self.process = None

    def _read(self):
        ready, _, _ = select.select([self.process.stdout], [], [], self.timeout)
        if not ready:
            raise InventoryError('reader_timeout')
        line = self.process.stdout.readline()
        if not line:
            raise InventoryError('reader_failed')
        try:
            return json.loads(line)
        except ValueError:
            raise InventoryError('reader_failed') from None

    def __enter__(self):
        script = Path(__file__).resolve()
        linux_user = reader_linux_user(self.reader_handle)
        command = ['sudo', '-n', 'runuser', '-u', linux_user, '--', 'env', '-i',
                   f'HOME=/home/{linux_user}', 'PATH=/opt/x-login/bin:/usr/local/bin:/usr/bin:/bin',
                   'LANG=C.UTF-8', 'TWITTER_BROWSER=firefox', '/opt/x-login/bin/python', '-B', str(script),
                   '--reader-session', '--reader-handle', self.reader_handle,
                   '--min-interval', str(self.min_interval), '--jitter', str(self.max_jitter)]
        try:
            self.process = subprocess.Popen(command, cwd=str(script.parent), env={'PATH': '/usr/bin:/bin'},
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, bufsize=1)
            response = self._read()
        except Exception:
            self.close()
            raise
        if not isinstance(response, dict) or response.get('event') != 'ready':
            reason = response.get('reason') if isinstance(response, dict) else None
            if reason not in ('rate_limited', 'login_required', 'collection_failed', 'reader_identity_mismatch'):
                reason = 'reader_failed'
            self.close()
            raise InventoryError(reason)
        return self

    def query(self, query, mode='social'):
        if not self.process or self.process.poll() is not None:
            raise InventoryError('reader_failed')
        try:
            payload = {'query': query} if mode == 'social' else {'query': query, 'mode': mode}
            self.process.stdin.write(json.dumps(payload, ensure_ascii=False) + '\n')
            self.process.stdin.flush()
        except OSError:
            raise InventoryError('reader_failed') from None
        response = self._read()
        if not isinstance(response, dict):
            raise InventoryError('reader_failed')
        if response.get('event') == 'reader-error':
            reason = response.get('reason')
            if reason not in ('rate_limited', 'login_required', 'collection_failed'):
                reason = 'reader_failed'
            raise InventoryError(reason)
        rows = response.get('rows') if isinstance(response, dict) else None
        if not isinstance(rows, list) or len(rows) > 20 or any(not isinstance(row, dict) for row in rows):
            raise InventoryError('reader_failed')
        return rows

    def close(self):
        process, self.process = self.process, None
        if not process:
            return
        if process.poll() is None:
            try:
                process.stdin.write(json.dumps({'query': 'quit'}) + '\n')
                process.stdin.flush()
                process.stdin.close()
                process.wait(timeout=5)
            except Exception:
                process.kill()
                process.wait()
        for stream in (process.stdin, process.stdout):
            if stream and not stream.closed:
                stream.close()

    def __exit__(self, *_):
        self.close()


def write_state(path, payload):
    temp = path.with_suffix('.tmp')
    with temp.open('w', encoding='utf-8') as stream:
        json.dump(payload, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)


def run(output_dir, days=90, max_queries=MAX_QUERIES, today=None):
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    # One lock covers all dates, preventing overlap across midnight and restarts.
    with (root / 'inventory.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InventoryError('already_running') from None
        if (root / 'reader-stopped.json').exists():
            raise InventoryError('reader_stopped_manual_release_required')
        day = today or local_day()
        batch = batch_id(day)
        directory = root / batch
        directory.mkdir(parents=True, exist_ok=True)
        try:
            return _run_day(directory, batch, days, max_queries, day)
        except InventoryError as error:
            write_state(root / 'reader-stopped.json', {
                'reason': error.reason, 'batchId': batch,
                'stoppedAt': datetime.now(timezone.utc).isoformat()})
            raise


def _run_day(directory, batch, days, max_queries, today):
    known_ids, known_texts = _inventory(batch)
    saved = load_saved(directory)
    local_rows = []
    for row in saved:
        if not valid_inventory_row(row):
            continue
        ident, text = normalize_id(row['sourceId']), normalize_text(row['text'])
        if ident in known_ids or is_near_duplicate(text, known_texts):
            continue
        known_ids.add(ident)
        known_texts.add(text)
        local_rows.append(row)
    imported = _import_in_chunks(local_rows[:TARGET], batch)
    total_added = imported['totalAdded']
    if total_added >= TARGET:
        return {'reader': READER, 'batchId': batch, 'totalAdded': total_added, 'queries': 0, 'saved': len(saved)}

    # Query reservations survive abrupt process loss; never repeat a dispatched
    # search automatically, even if its response was not checkpointed.
    attempted_path = directory / 'attempted.json'
    attempted = set(json.loads(attempted_path.read_text()) if attempted_path.exists() else [])
    for path in directory.glob('query-*.json'):
        if path.is_file() and not path.is_symlink():
            try:
                attempted.add(json.loads(path.read_text())['query'])
            except (OSError, ValueError, KeyError):
                pass
    executed = 0
    ordered_queries = list(dict.fromkeys(fresh_queries(today) + day_queries(today, days, max_queries)))
    pending = [q for q in ordered_queries if q not in attempted]
    remaining = max(0, min(max_queries, MAX_QUERIES) - len(attempted))
    if pending and remaining:
        with ReaderSession() as reader:
            for query in pending[:remaining]:
                if total_added >= TARGET:
                    break
                attempted.add(query)
                write_state(attempted_path, sorted(attempted))
                query_rows = []
                for row in reader.query(query):
                    if not valid_inventory_row(row):
                        continue
                    ident, text = normalize_id(row['sourceId']), normalize_text(row['text'])
                    if ident in known_ids or is_near_duplicate(text, known_texts):
                        continue
                    known_ids.add(ident)
                    known_texts.add(text)
                    query_rows.append(row)
                save_query(directory, query, query_rows)
                executed += 1
                response = _import_rows(query_rows[:TARGET - total_added], batch)
                total_added = response['totalAdded']
                print(json.dumps({'query': executed, 'saved': len(query_rows), 'added': response['added'],
                                  'totalAdded': total_added}, ensure_ascii=False), flush=True)
    return {'reader': READER, 'batchId': batch, 'totalAdded': total_added,
            'queries': executed, 'saved': len(load_saved(directory))}


def run_fresh(output_dir, max_queries=6, today=None):
    """Bounded live sweep capturing freshly posted blue-V originals from the last 24h."""
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'inventory.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InventoryError('already_running') from None
        if (root / 'reader-stopped.json').exists():
            raise InventoryError('reader_stopped_manual_release_required')
        day = today or local_day()
        batch = batch_id(day)
        directory = root / batch
        directory.mkdir(parents=True, exist_ok=True)
        try:
            known_ids, known_texts = _inventory(batch)
            imported = _import_rows([], batch)
            total_added = imported['totalAdded']
            if total_added >= TARGET:
                return {'reader': READER, 'batchId': batch, 'mode': 'fresh', 'totalAdded': total_added, 'queries': 0, 'added': 0}
            queries = fresh_queries(day, max_queries=max_queries)
            executed, added_sweep = 0, 0
            if queries:
                with ReaderSession() as reader:
                    for query in queries:
                        if total_added >= TARGET:
                            break
                        query_rows = []
                        for row in reader.query(query):
                            if not valid_inventory_row(row):
                                continue
                            ident, text = normalize_id(row['sourceId']), normalize_text(row['text'])
                            if ident in known_ids or is_near_duplicate(text, known_texts):
                                continue
                            known_ids.add(ident)
                            known_texts.add(text)
                            query_rows.append(row)
                        save_query(directory, f'{query} #fresh-{int(time.time())}', query_rows)
                        executed += 1
                        response = _import_rows(query_rows[:TARGET - total_added], batch)
                        total_added = response['totalAdded']
                        added_sweep += response['added']
                        print(json.dumps({'mode': 'fresh', 'query': executed, 'saved': len(query_rows),
                                          'added': response['added'], 'totalAdded': total_added}, ensure_ascii=False), flush=True)
            return {'reader': READER, 'batchId': batch, 'mode': 'fresh', 'totalAdded': total_added, 'queries': executed, 'added': added_sweep}
        except InventoryError as error:
            write_state(root / 'reader-stopped.json', {
                'reason': error.reason, 'batchId': batch,
                'stoppedAt': datetime.now(timezone.utc).isoformat()})
            raise


def daily_service(output_dir, days=90, max_queries=MAX_QUERIES, fresh_interval_minutes=0):
    """One automatic attempt per NY date; optional periodic fresh sweeps; no failure/restriction restart loop."""
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'daily-service.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        last_fresh = 0.0
        while True:
            day = local_day()
            receipt = root / (batch_id(day) + '.attempted.json')
            previous = json.loads(receipt.read_text()) if receipt.exists() else {}
            interrupted = previous.get('status') == 'started'
            # A successful query checkpoint proves progress before an ordinary
            # Codespace interruption. Resume it, skipping reserved searches.
            resumable = interrupted and any((root / batch_id(day)).glob('query-*.json'))
            check_backend = previous.get('status') == 'waiting_for_platform' and time.time() >= previous['retryAfter']
            if (not receipt.exists() or resumable or check_backend) and not (root / 'reader-stopped.json').exists():
                # Reserve before invoking. A crash before any successful query
                # requires manual review; known successful progress can resume.
                write_state(receipt, {'day': day.isoformat(), 'status': 'started'})
                try:
                    result = run(root, days, max_queries, day)
                    last_fresh = time.time()
                    write_state(receipt, {'status': 'complete' if result['totalAdded'] >= TARGET else 'budget_exhausted', **result})
                    print(json.dumps(result, ensure_ascii=False), flush=True)
                except StockServiceUnavailable:
                    # No X request has started. Recheck only the platform after rollout or downtime.
                    write_state(receipt, {'status': 'waiting_for_platform', 'retryAfter': time.time() + 900})
                except Exception as error:
                    reason = error.reason if isinstance(error, InventoryError) else 'platform_or_storage_failed'
                    write_state(receipt, {'status': 'stopped', 'reason': reason})
                    print(json.dumps({'event': 'inventory-error', 'reason': reason}), flush=True)
            elif (fresh_interval_minutes > 0 and previous.get('status') in ('complete', 'budget_exhausted')
                  and not (root / 'reader-stopped.json').exists()
                  and time.time() - last_fresh >= fresh_interval_minutes * 60):
                last_fresh = time.time()
                try:
                    result = run_fresh(root, max_queries=6, today=day)
                    print(json.dumps(result, ensure_ascii=False), flush=True)
                except StockServiceUnavailable:
                    pass
                except Exception as error:
                    reason = error.reason if isinstance(error, InventoryError) else 'platform_or_storage_failed'
                    print(json.dumps({'event': 'fresh-sweep-error', 'reason': reason}), flush=True)
            time.sleep(60)


def _reader_stop_path(root, handle):
    clean = str(handle or '').lstrip('@').lower()
    return Path(root) / f'reader-stopped-{clean}.json'


def _reader_budget_path(root, day, handle):
    clean = str(handle or '').lstrip('@').lower()
    return Path(root) / f'budget-{day.strftime("%Y%m%d")}-{clean}.json'


def _read_budget(path):
    if not path.exists():
        return {'used': 0, 'lastUsedAt': 0.0}
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return {'used': int(data.get('used', 0)), 'lastUsedAt': float(data.get('lastUsedAt', 0.0))}
    except (OSError, ValueError, TypeError):
        return {'used': 0, 'lastUsedAt': 0.0}


def registered_verified_readers():
    """Fetch verified, non-publisher, non-suspended read-only handles from the platform."""
    try:
        response = post('/api/runner/readers', {})
    except Exception:
        return []
    handles = []
    for row in response.get('readers', []) if isinstance(response, dict) else []:
        handle = str(row.get('handle') or '').lstrip('@').lower()
        if (row.get('status') == 'verified' and row.get('actualHandle', '').lstrip('@').lower() == handle
                and re.fullmatch(r'[a-z0-9_]{1,15}', handle)
                and handle not in PUBLISHER_HANDLES and handle != 'legacy_reader'):
            handles.append(handle)
    return list(dict.fromkeys(handles))


def select_next_reader(root, reader_handles, day, max_queries_per_reader=MAX_QUERIES_PER_READER_DAY):
    """Pick the eligible isolated reader with the lowest daily usage for load sharing."""
    candidates = []
    for raw in reader_handles or []:
        handle = str(raw or '').lstrip('@').lower()
        if not re.fullmatch(r'[a-z0-9_]{1,15}', handle) or handle in PUBLISHER_HANDLES:
            continue
        if _reader_stop_path(root, handle).exists():
            continue
        budget = _read_budget(_reader_budget_path(root, day, handle))
        if budget['used'] >= max_queries_per_reader:
            continue
        candidates.append((budget['used'], budget['lastUsedAt'], handle))
    if not candidates:
        return None
    candidates.sort()
    return candidates[0][2]


def run_multi_reader_session(output_dir, reader_handles, max_queries_per_reader=MAX_QUERIES_PER_READER_DAY,
                             session_queries=MAX_QUERIES_PER_SESSION, min_interval=STRICT_MIN_INTERVAL,
                             max_jitter=STRICT_JITTER, today=None):
    """Run one strictly rate-limited micro-session on the least-used isolated reader."""
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'inventory.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InventoryError('already_running') from None
        day = today or local_day()
        reader_handle = select_next_reader(root, reader_handles, day, max_queries_per_reader)
        if not reader_handle:
            return {'status': 'no_eligible_reader', 'batchId': batch_id(day), 'queries': 0, 'added': 0}
        batch = batch_id(day)
        directory = root / batch
        directory.mkdir(parents=True, exist_ok=True)
        budget_path = _reader_budget_path(root, day, reader_handle)
        budget = _read_budget(budget_path)
        remaining_for_reader = max(0, min(max_queries_per_reader - budget['used'], session_queries))
        if not remaining_for_reader:
            return {'status': 'budget_exhausted', 'reader': reader_handle, 'batchId': batch, 'queries': 0, 'added': 0}
        try:
            known_ids, known_texts = _inventory(batch)
            imported = _import_rows([], batch)
            total_added = imported['totalAdded']
            if total_added >= TARGET:
                return {'status': 'target_reached', 'reader': reader_handle, 'batchId': batch, 'totalAdded': total_added, 'queries': 0, 'added': 0}
            queries = fresh_queries(day, max_queries=6)[:remaining_for_reader]
            # Reserve 1 query per day per reader for ButtonClaude Outlier discovery within the same strict daily cap.
            promo_done_marker = root / f'promo-outliers-{day.strftime("%Y%m%d")}.done'
            do_promo = not promo_done_marker.exists() and remaining_for_reader >= 2
            social_queries = queries[:max(1, remaining_for_reader - (2 if do_promo else 0))]
            executed, added_session, promo_added = 0, 0, 0
            with ReaderSession(reader_handle=reader_handle, min_interval=min_interval, max_jitter=max_jitter) as reader:
                for query in social_queries:
                    if total_added >= TARGET:
                        break
                    budget['used'] += 1
                    budget['lastUsedAt'] = time.time()
                    write_state(budget_path, budget)
                    query_rows = []
                    for row in reader.query(query):
                        if not valid_inventory_row(row, expected_reader=reader_handle):
                            continue
                        ident, text = normalize_id(row['sourceId']), normalize_text(row['text'])
                        if ident in known_ids or is_near_duplicate(text, known_texts):
                            continue
                        known_ids.add(ident)
                        known_texts.add(text)
                        query_rows.append(row)
                    save_query(directory, f'{reader_handle}:{query}:{int(time.time())}', query_rows)
                    executed += 1
                    response = _import_rows(query_rows[:TARGET - total_added], batch)
                    total_added = response['totalAdded']
                    added_session += response['added']
                    print(json.dumps({'mode': 'multi-reader', 'reader': reader_handle, 'query': executed,
                                      'saved': len(query_rows), 'added': response['added'],
                                      'totalAdded': total_added}, ensure_ascii=False), flush=True)
                if do_promo:
                    outlier_rows = []
                    for pq in promo_outlier_queries(day):
                        if budget['used'] >= max_queries_per_reader:
                            break
                        budget['used'] += 1
                        budget['lastUsedAt'] = time.time()
                        write_state(budget_path, budget)
                        outlier_rows.extend(reader.query(pq, mode='promo-outliers'))
                        executed += 1
                    if outlier_rows:
                        promo_resp = post('/api/runner/promo-stock', {'action': 'import', 'rows': outlier_rows[:50]})
                        promo_added = promo_resp.get('added', 0) if isinstance(promo_resp, dict) else 0
                    write_state(promo_done_marker, {'day': day.isoformat(), 'reader': reader_handle, 'added': promo_added})
            return {'status': 'ok', 'reader': reader_handle, 'batchId': batch,
                    'queries': executed, 'added': added_session, 'promoAdded': promo_added, 'totalAdded': total_added}
        except InventoryError as error:
            # Isolate stop to this specific reader only; never retry or affect other accounts.
            write_state(_reader_stop_path(root, reader_handle), {
                'reader': reader_handle, 'reason': error.reason, 'batchId': batch,
                'stoppedAt': datetime.now(timezone.utc).isoformat()})
            raise


def multi_reader_service(output_dir, reader_handles=None, max_queries_per_reader=MAX_QUERIES_PER_READER_DAY,
                         session_queries=MAX_QUERIES_PER_SESSION, min_interval=STRICT_MIN_INTERVAL,
                         max_jitter=STRICT_JITTER, cooldown_seconds=SESSION_COOLDOWN_SECONDS):
    """Strictly rate-limited daytime multi-reader daemon with automatic load sharing."""
    root = Path(output_dir)
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'daily-service.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        last_session = 0.0
        while True:
            if not is_quiet_hours_hkt() and time.time() - last_session >= cooldown_seconds:
                handles = reader_handles if reader_handles else registered_verified_readers()
                if handles:
                    last_session = time.time()
                    try:
                        result = run_multi_reader_session(
                            root, handles,
                            max_queries_per_reader=max_queries_per_reader,
                            session_queries=session_queries,
                            min_interval=min_interval,
                            max_jitter=max_jitter,
                        )
                        print(json.dumps(result, ensure_ascii=False), flush=True)
                    except StockServiceUnavailable:
                        pass
                    except Exception as error:
                        reason = error.reason if isinstance(error, InventoryError) else 'platform_or_storage_failed'
                        print(json.dumps({'event': 'multi-reader-error', 'reason': reason}), flush=True)
            time.sleep(60)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reader-session', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--reader-handle', default=READER, help=argparse.SUPPRESS)
    parser.add_argument('--min-interval', type=int, default=STRICT_MIN_INTERVAL)
    parser.add_argument('--jitter', type=int, default=STRICT_JITTER)
    parser.add_argument('--output-dir', type=Path,
                        help='Durable per-query JSON output directory')
    parser.add_argument('--daily-service', action='store_true')
    parser.add_argument('--multi-reader', action='store_true',
                        help='Run strictly rate-limited multi-reader load-sharing service')
    parser.add_argument('--readers', default='',
                        help='Optional comma-separated read-only handles (default: auto-discover verified readers)')
    parser.add_argument('--max-queries-per-reader', type=int, default=MAX_QUERIES_PER_READER_DAY)
    parser.add_argument('--session-queries', type=int, default=MAX_QUERIES_PER_SESSION)
    parser.add_argument('--fresh-sweep', action='store_true',
                        help='Run one bounded fresh-post sweep (last 24h) and exit')
    parser.add_argument('--fresh-interval-minutes', type=int, default=0,
                        help='Optional interval for live fresh sweeps inside --daily-service (0 disables)')
    parser.add_argument('--release-reader-stop', action='store_true',
                        help='Clear the reader stop after operator review; does not collect')
    parser.add_argument('--days', type=int, default=90)
    parser.add_argument('--max-queries', type=int, default=MAX_QUERIES)
    args = parser.parse_args(argv)
    if args.reader_session:
        return _reader_session_main(args.reader_handle, min_interval=args.min_interval, max_jitter=args.jitter)
    if args.output_dir is None:
        parser.error('--output-dir is required')
    if args.days < 1 or args.max_queries < 1:
        parser.error('--days and --max-queries must be positive')
    if args.release_reader_stop:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        with (args.output_dir / 'inventory.lock').open('a+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            (args.output_dir / 'reader-stopped.json').unlink(missing_ok=True)
        return 0
    if args.multi_reader:
        explicit = [h.strip().lstrip('@').lower() for h in args.readers.split(',') if h.strip()]
        return multi_reader_service(
            args.output_dir,
            reader_handles=explicit or None,
            max_queries_per_reader=min(MAX_QUERIES_PER_READER_DAY, max(1, args.max_queries_per_reader)),
            session_queries=min(MAX_QUERIES_PER_SESSION, max(1, args.session_queries)),
            min_interval=max(STRICT_MIN_INTERVAL, args.min_interval),
            max_jitter=max(0, args.jitter),
        )
    if args.fresh_sweep:
        try:
            result = run_fresh(args.output_dir, max_queries=min(6, args.max_queries))
        except InventoryError as error:
            print(json.dumps({'event': 'inventory-error', 'reason': error.reason}), file=sys.stderr)
            return 1
        except Exception:
            print(json.dumps({'event': 'inventory-error', 'reason': 'platform_or_storage_failed'}), file=sys.stderr)
            return 1
        print(json.dumps(result, ensure_ascii=False))
        return 0
    if args.daily_service:
        return daily_service(args.output_dir, args.days, args.max_queries, args.fresh_interval_minutes)
    try:
        result = run(args.output_dir, args.days, args.max_queries)
    except InventoryError as error:
        # Keep public output terse; per-query files survive for restart/resume.
        print(json.dumps({'event': 'inventory-error', 'reason': error.reason}), file=sys.stderr)
        return 1
    except Exception:
        print(json.dumps({'event': 'inventory-error', 'reason': 'platform_or_storage_failed'}), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
