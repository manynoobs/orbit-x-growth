#!/usr/bin/env python3
"""Read source systems only; optionally POST the snapshot to a private platform.

Local: python platform/scripts/import_state.py --engine-root /path/to/twitter-engine
Cloud: set BUFFER_API_KEY, GH_TOKEN, PLATFORM_URL and PLATFORM_SYNC_TOKEN, then --push.
Missing private/local sources are reported, never represented as empty successful reads.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from buffer_api import Client, Q_POSTS

ORG = '6b057f1379cb816f98fe5a16'
CHANNEL = '6b05833d8541f09ecb890278'
REPO = 'manynoobs/x-social-buffer-hourly'
WORKFLOWS = {'refill.yml': 'buffer-hourly', 'social30.yml': 'social30',
             'comments.yml': 'x-comments', 'wake-review.yml': 'draft-review'}


def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def timestamp(value):
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc).isoformat().replace('+00:00', 'Z')
    return value or None


def instant(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')) if value else None


def manifest_sources():
    """Optional local provenance; never guess that campaign number equals source number."""
    base = ROOT.parent
    library = base / '互關交友原帖.json'
    if not library.is_file():
        raise RuntimeError('Local manifest provenance unavailable')
    originals = {r['url']: r['text'] for r in json.loads(library.read_text())}
    result = {}
    review = base / '百條交友帖/審稿紀錄.json'
    if review.is_file():
        for row in json.loads(review.read_text()).get('delivery', []):
            url = row.get('source_url')
            result[('buffer-hourly', row['number'])] = (originals.get(url), url)
    social = base / '追加30條交友稿.md'
    if social.is_file():
        for number, url in re.findall(r'^## (\d+) · \[原帖 #[^]]+\]\((https://[^)]+)\)', social.read_text(), re.M):
            result[('social30', int(number))] = (originals.get(url), url)
    return result


def gh(path):
    # stderr can include URLs and authentication details; never forward it into artifacts.
    result = subprocess.run(['gh', 'api', path], capture_output=True, text=True, timeout=45)
    if result.returncode:
        raise RuntimeError('GitHub read unavailable')
    return json.loads(result.stdout)


def comment_state():
    import base64
    data = gh(f'repos/{REPO}/contents/state.json?ref=comment-state')
    return json.loads(base64.b64decode(data['content']))


def item(ident, workflow, kind='post', **fields):
    row = dict(id=ident, accountId='main_publisher', workflowId=workflow, kind=kind,
               status='waiting', text='', dueAt=None, sentAt=None, url=None,
               parentText=None, parentUrl=None, sourceText=None, sourceUrl=None,
               evidence=[], batch=None)
    row.update(fields)
    return row


def buffer_status(post):
    # Timestamps, workflow success and publishedId alone are never proof of publication.
    return {'sent': 'sent', 'scheduled': 'scheduled', 'sending': 'scheduled',
            'error': 'failed', 'draft': 'review', 'pending': 'review',
            'notSent': 'failed'}.get(post.get('status'), 'waiting')


def read_buffer(key):
    if not key:
        raise RuntimeError('Buffer key unavailable')
    client = Client(key)
    target = next((c for c in client.channels(ORG) if c['id'] == CHANNEL), None)
    if not target or target.get('name', '').lstrip('@') != 'main_publisher' or target.get('service') != 'twitter':
        raise RuntimeError('Buffer account mismatch')
    target = dict(target, organizationId=ORG)
    rows, after = [], None
    for _ in range(100):
        page = client.gql(Q_POSTS, {'input': {'organizationId': ORG,
            'filter': {'channelIds': [CHANNEL], 'status': ['sent', 'scheduled', 'sending', 'error', 'draft']}},
            'first': 100, 'after': after}).get('posts')
        if not isinstance(page, dict) or not isinstance(page.get('edges'), list) or not isinstance(page.get('pageInfo', {}).get('hasNextPage'), bool):
            raise RuntimeError('Incomplete Buffer page')
        for edge in page['edges']:
            post = edge.get('node')
            if not post or post.get('channelId') != CHANNEL:
                raise RuntimeError('Buffer channel mismatch')
            rows.append(post)
        info = page['pageInfo']
        if not info['hasNextPage']:
            return rows, [target]
        cursor = info.get('endCursor')
        if not cursor or cursor == after:
            raise RuntimeError('Incomplete Buffer pagination')
        after = cursor
    raise RuntimeError('Buffer page limit reached')


def attach_buffer(row, post):
    row.update(text=post.get("text") or row["text"], bufferPostId=post["id"], status=buffer_status(post), dueAt=post.get('dueAt'),
               sentAt=post.get('sentAt') if post.get('status') == 'sent' else None,
               url=post.get('externalLink') if post.get('status') == 'sent' else None)
    row['evidence'].append({'source': 'buffer', 'id': post['id'], 'status': post.get('status')})


def read_promo(engine_root):
    path = engine_root / 'data/engine.db'
    if not path.is_file():
        raise RuntimeError('Local engine database unavailable in this environment')
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        rows = db.execute('''SELECT c.*, s.body source_body, s.url source_url,
            d.buffer_id, d.due_at, d.status delivery_status FROM wb_candidates c
            JOIN wb_sources s ON s.id=c.source_id
            LEFT JOIN wb_delivery d ON d.candidate_id=c.id''').fetchall()
        result = []
        for r in rows:
            # wb_candidates is the current product workbench. Legacy casual posts are unrelated.
            status = {'approved': 'approved', 'rejected': 'excluded', 'pending': 'review'}.get(r['status'], 'waiting')
            if r['delivery_status']:
                status = 'waiting'  # "posted" means Buffer accepted it, not that X sent it.
            row = item('promo:' + r['id'], 'promo', text=r['text'], status=status,
                       dueAt=r['due_at'], sourceText=r['source_body'], sourceUrl=r['source_url'],
                       batch=str(r['round_id']), evidence=[{'source': 'engine.db/wb_candidates',
                       'id': r['id'], 'status': r['status'], 'deliveryStatus': r['delivery_status']}])
            result.append((row, r['buffer_id']))
        rules = [dict(r) for r in db.execute('SELECT id,kind,text,status FROM wb_rules')]
        paused = db.execute("SELECT value FROM kv WHERE key='paused'").fetchone()
        return result, {'rules': rules, 'paused': bool(paused and paused[0] == 'true'),
                        'policy': json.loads((engine_root / 'config/workbench.json').read_text())}
    finally:
        db.close()


def read_review(directory):
    if directory is None or not directory.is_dir():
        raise RuntimeError('Private Codespace review queue unavailable; provide --review-dir export')
    result = []
    for path in sorted(directory.glob('*.json')):
        record = json.loads(path.read_text())
        root = record['root']
        draft = record.get('draft') or {}
        result.append(item('review:' + str(record['root_id']), 'draft-review', kind='reply',
            text=draft.get('text', ''), status='review' if draft else 'excluded',
            parentText=root.get('body'), parentUrl=record.get('root_url'),
            sourceText=draft.get('source_body'), sourceUrl=draft.get('source_url'),
            batch=record.get('batch'), evidence=[{'source': 'private-review-queue',
            'id': str(record['root_id']), 'status': record.get('status')}]))
    return result


def build(engine_root=None, review_dir=None, offline=False):
    at = now()
    health, rows, runs = {}, [], []
    def source(name, operation):
        try:
            value = operation()
            health[name] = {'status': 'ok', 'at': at}
            return value
        except Exception as exc:
            # Only fixed messages/classes go into artifacts; API errors may contain private data.
            health[name] = {'status': 'unavailable', 'at': at, 'message': type(exc).__name__}
            return None

    workflows = [dict(id=ident, name=name, accountId='main_publisher', enabled=False, config={})
        for ident, name in [('buffer-hourly', '百條交友 Buffer 補庫'), ('social30', '30 條交友批次'),
            ('x-comments', '正式留言'), ('draft-review', '私人留言待審'),
            ('promo', 'ButtonClaude 宣傳工作台'), ('buffer-other', '其他 Buffer 貼文')]]
    wf = {w['id']: w for w in workflows}
    key = os.environ.get('BUFFER_API_KEY')
    if not key and engine_root:
        envfile = engine_root / '.env'
        if envfile.exists():
            for line in envfile.read_text().splitlines():
                if line.startswith('BUFFER_API_KEY='):
                    key = line.partition('=')[2].strip().strip('\"\'')
    remote = source('buffer', lambda: read_buffer(key)) if not offline else None
    if offline:
        health['buffer'] = {'status': 'unavailable', 'at': at, 'message': 'offline'}
    posts = remote[0] if remote else []
    by_id = {p['id']: p for p in posts if p.get('channelId') == CHANNEL}
    used = set()
    provenance = source('manifest-provenance', manifest_sources) or {}
    for filename, workflow in [('posts.json', 'buffer-hourly'), ('social30.json', 'social30')]:
        manifest = source(filename, lambda filename=filename: json.loads((ROOT / filename).read_text()))
        for entry in manifest or []:
            row = item(f'{workflow}:{entry["number"]}', workflow, text=entry['text'],
                dueAt=entry.get('due'), batch=filename,
                evidence=[{'source': filename, 'number': entry['number'], 'publishedId': entry.get('publishedId')}])
            if entry.get('publishedId'):
                row['bufferPostId'] = entry['publishedId']
            row['sourceText'], row['sourceUrl'] = provenance.get((workflow, entry['number']), (None, None))
            candidates = [p for p in posts if p.get('channelId') == CHANNEL and p.get('text') == entry['text'] and instant(p.get('dueAt')) == instant(entry.get('due'))]
            post = by_id.get(entry.get('publishedId')) or (candidates[0] if len(candidates) == 1 else None)
            if post:
                attach_buffer(row, post)
                used.add(post['id'])
            rows.append(row)

    promo = source('promo', lambda: read_promo(engine_root)) if engine_root else None
    if not engine_root:
        health['promo'] = {'status': 'unavailable', 'at': at, 'message': 'local engine not mounted'}
    if promo:
        for row, buffer_id in promo[0]:
            if buffer_id in by_id:
                attach_buffer(row, by_id[buffer_id])
                used.add(buffer_id)
            rows.append(row)
        wf['promo']['config'] = promo[1]
        wf['promo']['enabled'] = not promo[1]['paused']
    accounts = [dict(id='main_publisher', handle='main_publisher', role='publisher', channelId=CHANNEL, organizationId=ORG, bufferConnectionId='legacy'),
                dict(id='legacy_reader', handle='legacy_reader', role='reader', channelId=None)]
    channel_accounts = {CHANNEL: 'main_publisher'}
    for channel in remote[1] if remote else []:
        if channel['id'] != CHANNEL:
            ident = 'buffer-channel:' + channel['id']
            channel_accounts[channel['id']] = ident
            accounts.append(dict(id=ident, handle=channel.get('name', '').lstrip('@'), role='publisher',
                channelId=channel['id'], organizationId=channel['organizationId']))
        else:
            ident = 'main_publisher'
        workflow = wf['buffer-other'] if ident == 'main_publisher' else dict(id='buffer-other:' + ident,
            name='其他 Buffer 貼文', accountId=ident, enabled=False, config={})
        workflow['config'] = {k: channel.get(k) for k in ('isQueuePaused', 'isDisconnected', 'timezone')}
        workflow['config']['provider'] = 'buffer'
        workflow['enabled'] = not (channel.get('isQueuePaused') or channel.get('isDisconnected'))
        if ident != 'main_publisher':
            workflows.append(workflow)
    for post in posts:
        if post['id'] not in used:
            account = channel_accounts[post['channelId']]
            workflow = 'buffer-other' if account == 'main_publisher' else 'buffer-other:' + account
            row = item('buffer:' + post['id'], workflow, text=post.get('text', ''), accountId=account)
            attach_buffer(row, post)
            rows.append(row)

    if not offline:
        state = source('comment-state', comment_state)
        if state:
            for parent, attempt in state.get('attempts', {}).items():
                confirmed = attempt.get('status') == 'sent' and str(attempt.get('reply_id', '')).isdigit()
                rows.append(item('reply:' + str(parent), 'x-comments', kind='reply',
                    text=attempt.get('text', ''), status='sent' if confirmed else 'waiting',
                    sentAt=timestamp(attempt.get('at')) if confirmed else None,
                    url=f'https://x.com/main_publisher/status/{attempt["reply_id"]}' if confirmed else None,
                    parentUrl=f'https://x.com/i/status/{parent}',
                    sourceUrl=f'https://x.com/i/status/{attempt["source"]}' if str(attempt.get('source', '')).isdigit() else None,
                    evidence=[{'source': 'comment-state', 'status': attempt.get('status'),
                               'replyId': attempt.get('reply_id'), 'textUnavailable': not bool(attempt.get('text'))}]))
        settings = source('github-workflows', lambda: gh(f'repos/{REPO}/actions/workflows'))
        variables = source('github-variables', lambda: gh(f'repos/{REPO}/actions/variables'))
        variables = {v['name']: v['value'] for v in (variables or {}).get('variables', [])}
        for config in (settings or {}).get('workflows', []):
            ident = WORKFLOWS.get(config['path'].split('/')[-1])
            if ident:
                wf[ident]['enabled'] = config['state'] == 'active'
                wf[ident]['config'].update(path=config['path'], state=config['state'])
        # An active schedule file alone does not enable comment sending.
        wf['x-comments']['enabled'] = wf['x-comments']['enabled'] and variables.get('X_COMMENTS_LIVE') == 'enabled'
        wf['x-comments']['config'].update(live=variables.get('X_COMMENTS_LIVE', 'unknown'),
            intervalSeconds=60, rolling24HourLimit=400, quietHours='00:00–06:00 Asia/Hong_Kong', readerHandle='legacy_reader')
        wf['draft-review']['config'].update(draftOnly=True, schedule='07:17,13:17,19:17 Asia/Hong_Kong')
        history = source('github-runs', lambda: gh(f'repos/{REPO}/actions/runs?per_page=100'))
        for run in (history or {}).get('workflow_runs', []):
            ident = WORKFLOWS.get(run.get('path', '').split('/')[-1])
            if ident:
                runs.append(dict(id='github:' + str(run['id']), workflowId=ident,
                    status=run.get('conclusion') or run['status'], message=run['name'], at=run['created_at']))
    else:
        for name in ('comment-state', 'github-workflows', 'github-variables', 'github-runs'):
            health[name] = {'status': 'unavailable', 'at': at, 'message': 'offline'}
    review = source('draft-review', lambda: read_review(review_dir))
    rows.extend(review or [])
    from import_rules import attach
    payload = dict(accounts=accounts,
        workflows=workflows, items=rows, runs=runs, syncedAt=at,
        settings=dict(timezone='Asia/Hong_Kong', sourceHealth=health,
            importMode='merge', coverage={'buffer': 'all pages, configured legacy channel only',
            'promo': 'current wb_candidates only; legacy casual inventory excluded',
            'replies': 'durable attempts only; saved sample replies are not sent items'},
            partial=any(v['status'] != 'ok' for v in health.values())))
    return attach(payload, engine_root) if engine_root else payload


def push(payload, url, token):
    if not url or not token:
        raise ValueError('PLATFORM_URL and PLATFORM_SYNC_TOKEN are required')
    if not url.startswith('https://') and not url.startswith(('http://127.0.0.1:', 'http://localhost:')):
        raise ValueError('Platform URL requires HTTPS or localhost')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    req = urllib.request.Request(url.rstrip('/') + '/api/import',
        data=json.dumps(payload, ensure_ascii=False).encode(), method='POST',
        headers={'User-Agent':'XOperations/1.0','Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
    with urllib.request.build_opener(NoRedirect).open(req, timeout=45) as response:
        if response.status not in (200, 201, 204):
            raise RuntimeError('Platform import rejected')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine-root', type=Path)
    parser.add_argument('--review-dir', type=Path)
    parser.add_argument('--output', type=Path, default=Path('/tmp/twitter-platform-import.json'))
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--push', action='store_true')
    args = parser.parse_args()
    # Real account data is never accidentally written into the checkout or uploaded as artifacts.
    if not args.output.resolve().is_relative_to(Path('/tmp').resolve()):
        parser.error('--output must be inside /tmp')
    payload = build(args.engine_root.resolve() if args.engine_root else None, args.review_dir, args.offline)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=2)
    if args.push:
        push(payload, os.environ.get('PLATFORM_URL'), os.environ.get('PLATFORM_SYNC_TOKEN'))
    print(json.dumps({'items': len(payload['items']), 'statuses': dict(Counter(r['status'] for r in payload['items'])),
        'workflows': dict(Counter(r['workflowId'] for r in payload['items'])),
        'sources': payload['settings']['sourceHealth'], 'runs': len(payload['runs'])}, ensure_ascii=False))


if __name__ == '__main__':
    main()
