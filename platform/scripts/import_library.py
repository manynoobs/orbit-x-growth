#!/usr/bin/env python3
"""Import public source-library snapshots into the cloud platform."""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import sys
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

DB_PATH = Path('/Users/macbook/twitter-engine/data/engine.db')
SOCIAL_PATH = Path(__file__).resolve().parents[3] / '互關交友原帖.json'
MAX_ROWS = 100
MAX_BATCH_BYTES = 512 * 1024
FIELDS = (
    'library', 'id', 'text', 'author', 'url', 'postedAt', 'capturedAt',
    'likes', 'views', 'replies', 'reposts', 'status', 'reason', 'hook',
    'query', 'kind', 'origin', 'sourceId', 'tags', 'style', 'metadata',
)


def _safe_int(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def build_rows(db_path=DB_PATH, social_path=SOCIAL_PATH):
    """Read the fixed public sources without modifying the database."""
    rows = []
    conn = sqlite3.connect(f'file:{Path(db_path)}?mode=ro', uri=True)
    conn.row_factory = sqlite3.Row
    try:
        excluded = {r['tweet_id']: r for r in conn.execute(
            "SELECT id, tweet_id, reason FROM wb_sources WHERE status='excluded' AND tweet_id IS NOT NULL ORDER BY id"
        )}
        for record in conn.execute('SELECT * FROM corpus ORDER BY tweet_id'):
            source = dict(record)
            tweet_id = str(source['tweet_id'])
            decision = excluded.get(tweet_id)
            rows.append({
                'library': 'engine', 'id': f'engine:{tweet_id}',
                'text': source['text'], 'author': source['author'], 'url': source['url'],
                'postedAt': source['created_at'], 'capturedAt': source['scraped_at'],
                'likes': _safe_int(source['likes']), 'views': _safe_int(source['views']),
                'replies': _safe_int(source['replies']), 'reposts': _safe_int(source['reposts']),
                'status': 'excluded' if decision else None, 'reason': decision['reason'] if decision else None,
                'hook': None, 'query': None,
                'kind': source['kind'], 'origin': 'sqlite:corpus', 'sourceId': tweet_id,
                'tags': [], 'style': None,
                'metadata': {**{k: source[k] for k in ('tweet_id', 'has_media', 'source')},
                             **({'excludedWorkbenchId': decision['id']} if decision else {})},
            })
        manual = {}
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_manual_sources'").fetchone():
            manual = dict(conn.execute('SELECT source_id, note FROM wb_manual_sources'))
        for record in conn.execute('SELECT * FROM wb_sources ORDER BY id'):
            source = dict(record)
            source_id = int(source['id'])
            rows.append({
                'library': 'workbench', 'id': f'workbench:{source_id}',
                'text': source['body'], 'author': source['author'], 'url': source['url'],
                'postedAt': source['created_at'], 'capturedAt': None,
                'likes': _safe_int(source['likes']), 'views': _safe_int(source['views']),
                'replies': None, 'reposts': None,
                'status': source['status'], 'reason': source['reason'], 'hook': source['hook'],
                'query': None, 'kind': source['kind'], 'origin': 'sqlite:wb_sources',
                'sourceId': source_id, 'tags': [], 'style': None,
                'metadata': {**{k: source[k] for k in ('id', 'tweet_id')},
                             **({'manualNote': manual[source_id]} if source_id in manual else {})},
            })
    finally:
        conn.close()

    for source in json.loads(Path(social_path).read_text(encoding='utf-8')):
        metrics = source.get('metrics') or {}
        original_id = str(source['id'])
        rows.append({
            'library': 'social', 'id': f'social:{original_id}',
            'text': source.get('text'), 'author': source.get('author'), 'url': source.get('url'),
            'postedAt': source.get('posted_at'), 'capturedAt': source.get('collected_at'),
            'likes': _safe_int(metrics.get('likes')), 'views': _safe_int(metrics.get('views')),
            'replies': _safe_int(metrics.get('replies')),
            'reposts': _safe_int(metrics.get('retweets')),
            'status': source.get('status'), 'reason': source.get('reason'), 'hook': source.get('hook'),
            'query': source.get('search'), 'kind': source.get('kind'),
            'origin': '互關交友原帖.json', 'sourceId': original_id,
            'tags': source.get('hashtags') or [], 'style': source.get('style'),
            'metadata': {k: source[k] for k in ('id', 'metrics', 'number', 'origin', 'tab') if k in source},
        })
    # Keep the API contract explicit and stable if a source gains extra keys.
    return [{key: row.get(key) for key in FIELDS} for row in rows]


def batches(rows, max_rows=MAX_ROWS, max_bytes=MAX_BATCH_BYTES):
    """Chunk by both API row count and conservative UTF-8 request size."""
    batch = []
    size = len(b'{"rows":[]}')
    for row in rows:
        encoded = json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        extra = len(encoded) + (1 if batch else 0)
        if batch and (len(batch) >= max_rows or size + extra > max_bytes):
            yield batch
            batch = []
            size = len(b'{"rows":[]}')
            extra = len(encoded)
        batch.append(row)
        size += extra
        # A single long source is intentionally sent as its own request intact.
        if len(batch) >= max_rows:
            yield batch
            batch = []
            size = len(b'{"rows":[]}')
    if batch:
        yield batch


def summarize(rows):
    counts = {name: 0 for name in ('engine', 'workbench', 'social')}
    missing_urls = 0
    long_text = 0
    for row in rows:
        counts[row['library']] += 1
        missing_urls += not bool(row['url'])
        long_text += len(row['text'] or '') > 10000
    return {'total': len(rows), 'by_library': counts, 'missing_urls': missing_urls,
            'long_text_over_10000_chars': long_text,
            'batches': len(list(batches(rows)))}


def push(rows, base_url, token, opener=urlopen):
    if not base_url or not token:
        raise ValueError('PLATFORM_URL and PLATFORM_SYNC_TOKEN are required for --push')
    url = base_url.rstrip('/') + '/api/import/library'
    processed = 0
    for batch in batches(rows):
        body = json.dumps({'rows': batch}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        request = Request(url, data=body, method='POST', headers={
            'Authorization': f'Bearer {token}', 'Content-Type': 'application/json',
            'User-Agent': 'XOperations/1.0',
        })
        with opener(request, timeout=60) as response:
            receipt = json.loads(response.read())
        if receipt.get('processed') != len(batch):
            raise ValueError('Unexpected import count from platform')
        processed += receipt['processed']
    return processed


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--push', action='store_true', help='POST rows to PLATFORM_URL')
    args = parser.parse_args(argv)
    rows = build_rows()
    print(json.dumps(summarize(rows), ensure_ascii=False, sort_keys=True))
    if args.push:
        try:
            processed = push(rows, os.environ.get('PLATFORM_URL'), os.environ.get('PLATFORM_SYNC_TOKEN'))
        except (HTTPError, URLError, OSError, ValueError) as exc:
            print(f'push failed: {type(exc).__name__}', file=sys.stderr)
            return 1
        print(json.dumps({'pushed': processed}, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
