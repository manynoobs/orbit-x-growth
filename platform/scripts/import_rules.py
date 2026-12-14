#!/usr/bin/env python3
"""Attach original local rules to a complete existing import payload (no X calls)."""
import argparse
import hashlib
import json
import re
from pathlib import Path


def document(path, kind):
    path = Path(path)
    if not path.is_file():
        return None
    text = path.read_text()
    return {'source': str(path), 'kind': kind, 'sha256': hashlib.sha256(text.encode()).hexdigest(), 'text': text}


def social_rules(social_path=None):
    social_path = Path(social_path) if social_path else Path(__file__).resolve().parents[3] / 'AGENTS.md'
    if not social_path.is_file():
        return []
    sections = [line for line in social_path.read_text().splitlines()
                if line.startswith(('每篇交友稿', '本對話所有交友稿', '追加稿', '交友稿只', '發文時間'))]
    corpus_path = social_path.parent / '互關交友原帖.json'
    references = []
    if corpus_path.is_file():
        seen = set()
        for post in json.loads(corpus_path.read_text()):
            lines = [re.sub(r'https?://\S+|#[\w]+', '', line).strip()
                     for line in post.get('text', '').splitlines()]
            lines = [line for line in lines if line]
            ending = lines[-1] if lines else ''
            if not ending or ending in seen or len(ending) > 90:
                continue
            seen.add(ending)
            references.append(dict(sourceId=post['id'], sourceUrl=post['url'], ending=ending))
            if len(references) == 20:
                break
    if references:
        sections.append('以下是真實原帖的可選收尾參考，適用普通生成及 variations；不是必填 CTA 或隨機拼貼句庫。'
                        '只可沿用本篇所選原帖已有且符合正文的收尾，原帖無收尾可省略。\n'
                        + '\n'.join(f"原帖 {r['sourceId']} ({r['sourceUrl']})：{r['ending']}" for r in references))
    body = '\n\n'.join(sections)
    return [dict(source=social_path.name, kind='social-post-rules', text=body,
                 sha256=hashlib.sha256(body.encode()).hexdigest(), closingReferences=references)] if body else []


def attach(payload, engine_root, humanizer=None):
    root = Path(engine_root)
    humanizer = humanizer or Path.home() / '.codex/skills/humanizer-zh/SKILL.md'
    common = [document(humanizer, 'writing-style')]
    common = [d for d in common if d]
    promo = [document(root / 'config/topic.md', 'product-facts'),
             document(root / 'playbooks/generate.md', 'te-generation'),
             document(root / 'config/rules.md', 'te-hard-rules')]
    # Keep the latest real generated brief: its hard rules/recipes are authoritative.
    briefs = sorted((root / 'work').glob('round-*/brief.md'), key=lambda p: p.stat().st_mtime)
    if briefs:
        promo.append(document(briefs[-1], 'te-brief'))
    promo.append(document(root / 'playbooks/remix.md', 'promo-remix'))
    social = social_rules()
    for workflow in payload.get('workflows', []):
        ident = workflow.get('type', workflow['id'])
        if ident in ('social','social30','buffer-hourly'):
            workflow.setdefault('config', {})['contentPolicy'] = 'social-footer'
        specific = promo if ident == 'promo' else social if ident in ('social', 'social30','buffer-hourly') else []
        rules = common + [d for d in specific if d]
        if rules:
            workflow.setdefault('config', {})['generationRules'] = rules
    for account in payload.get('accounts', []):
        if account.get('role') == 'publisher' and common:
            account['generationRules'] = common
    return payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('payload', type=Path)
    parser.add_argument('--engine-root', type=Path, required=True)
    parser.add_argument('--humanizer', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(json.dumps(attach(json.loads(args.payload.read_text()), args.engine_root, args.humanizer), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
