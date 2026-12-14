#!/usr/bin/env python3
"""Export ButtonClaude training records from a local SQLite database."""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import sqlite3
import sys
import urllib.error
import urllib.request

TABLE_COLUMNS = {
    'rules': ('id', 'kind', 'text', 'quote', 'ban', 'source', 'status', 'created_at'),
    'wb_rules': ('id', 'kind', 'text', 'status'),
    'wb_feedback': ('id', 'candidate_id', 'source_id', 'round_id', 'action', 'reason',
                    'before_text', 'after_text', 'skeleton', 'selling_point', 'created_at', 'rule_key'),
    'gold': ('id', 'session_id', 'text', 'note', 'created_at'),
    'feedback_log': ('id', 'session_id', 'draft', 'feedback', 'created_at'),
    'train_sessions': ('id', 'started_at', 'status', 'note'),
    'style': ('kind', 'guide', 'fingerprint', 'updated_at'),
    'patterns': ('id', 'name', 'kind', 'hook', 'structure', 'why', 'evidence_ids', 'source',
                 'active', 'created_at', 'shown', 'picks', 'view_mult'),
}
PAYLOAD_KEYS = {
    'rules': 'engineRules', 'wb_rules': 'workbenchRules', 'wb_feedback': 'workbenchFeedback',
    'gold': 'gold', 'feedback_log': 'feedbackHistory', 'train_sessions': 'trainingSessions',
    'style': 'styles', 'patterns': 'patterns',
}
STATUS_TABLES = {'rules': 'engineRules', 'wb_rules': 'workbenchRules',
                 'train_sessions': 'trainingSessions'}


def read_training(db_path: str | Path) -> dict:
    """Return the fixed, original-column training snapshot without mutating SQLite."""
    path = Path(db_path).resolve()
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        tables = {row['name'] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        missing = set(TABLE_COLUMNS) - tables
        if missing:
            raise RuntimeError('Training source schema incomplete')
        payload = {'id': 'promo'}
        for table, columns in TABLE_COLUMNS.items():
            projection = ', '.join('"' + c + '"' for c in columns)
            payload[PAYLOAD_KEYS[table]] = [dict(row) for row in db.execute(
                f'SELECT {projection} FROM "{table}" ORDER BY rowid')]
        return payload
    finally:
        db.close()


def counts(payload: dict) -> dict[str, int]:
    return {key: len(payload[key]) for key in PAYLOAD_KEYS.values()}


def status_categories(payload: dict) -> dict[str, dict[str, int]]:
    return {PAYLOAD_KEYS[table]: dict(sorted(Counter(
        str(row['status']) for row in payload[PAYLOAD_KEYS[table]]).items()))
        for table in STATUS_TABLES}


def push_training(payload: dict, platform_url: str, token: str) -> dict:
    url = platform_url.rstrip('/') + '/api/import/training'
    request = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {token}',
                 'User-Agent': 'buttonclaude-training-import/1.0'}, method='POST')
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            receipt = json.loads(response.read().decode('utf-8'))
    except Exception as exc:
        raise RuntimeError('Training import request failed') from exc
    expected = {'counts': counts(payload)}
    if receipt != expected:
        raise RuntimeError('Training import receipt mismatch')
    return receipt


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', type=Path, default=Path('/Users/macbook/twitter-engine/data/engine.db'))
    parser.add_argument('--push', action='store_true', help='POST the snapshot to the configured platform')
    args = parser.parse_args()
    try:
        payload = read_training(args.db)
        result = push_training(payload, os.environ['PLATFORM_URL'], os.environ['PLATFORM_SYNC_TOKEN']) if args.push else None
    except KeyError:
        print('Missing platform configuration', file=sys.stderr)
        return 2
    except (OSError, RuntimeError, sqlite3.Error, ValueError):
        print('Training import failed', file=sys.stderr)
        return 1
    report = {'counts': counts(payload), 'statusCategories': status_categories(payload)}
    if result is not None:
        report['receipt'] = result
    print(json.dumps(report, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
