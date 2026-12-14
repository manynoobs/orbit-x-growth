#!/usr/bin/env python3
"""Deterministic Python hard-rule quality gate for ButtonClaude organic promo drafts.

Rejects AI slop, compliance redlines, X weighted character overflow, multi-feature
brochure cramming, emoji violations, and 14-day near-duplicates before publishing.
"""
import re
import unicodedata


AI_SLOP_RULES = [
    ('破折號 ——', re.compile(r'——')),
    ('不是…而是…', re.compile(r'不是[^，。！？\n]{1,16}而是')),
    ('不僅…更是…', re.compile(r'不[仅僅只][^，。！？\n]{1,16}更是')),
    ('公關詞', re.compile(r'[赋賦]能|痛[点點]|解[决決]方案|重磅|唯一最[优優]解|降[维維]打[击擊]|[颠顛]覆|[闭閉][环環]|[干乾][货貨][满满滿滿]|天花板|神器|[绝絕][绝絕]子|一文[读讀]懂|保姆[级級]|手把手教')),
    ('硬廣說明書與假路人種草腔', re.compile(r'这[两兩]天有人[问問]我|我[这這]次[试試]了下|我上次用|我自己[试試][过過]|不到[三3]分[钟鐘]|地址固定|出口自己用|平[时時]上[网網]照[旧舊]|把[这這][两兩]步一起配好|一[键鍵]配[好置]|一[键鍵]上手|零技[术術][门門][槛檻]|省下了[对對]着教程|居然[连連]分流都能|[强強]烈安利|值得入手|一站式|[给給]大家推荐|不妨[试試][试試]|建[议議]先收藏|点下面看全文')),
    ('原帖殘留套話', re.compile(r'原帖[开開][头頭]|[关關]注我[，,]?[拆解分享看]|[视視][频頻]教程|[点點][个個]?[赞贊]|[转轉][发發]收藏|往下翻全是|最后更新[：:]\s*202\d|\b\d{1,2}\s*月\s*\d{1,2}\s*日更新')),
    ('第三方競品名稱', re.compile(r'claudeyes|infini\s*lite|奈鹿|iproyal|搬瓦工|dmit', re.I)),
    ('政治引戰／反代作死／偏題內容', re.compile(r'辱[华華]|台[独獨]|[国國][内內]媒[体體]|反代方案|作死[测測][试試]|撑到哪天被封|TradingView|AI\s*交易[环環]境|炒股', re.I)),
    ('違背零封號人設（不可第一人稱自稱被封號）', re.compile(r'(?:(?:^|[，。！？\n\s、；])我(?:自己|之前|先后|先後|前后|前後|也|又|已经|已經|曾经|曾經|刚|剛|一共|连着|連著|亲身|親身|总共|總共)?(?:被封|封了|封过|封過|遭封|被和谐|被和諧|被停用|被永封|号没了|號沒了|号被封|號被封|喜提封号|喜提封號|折了|挂了|掛了|废了|廢了))|(?:我的\s*(?:claude|号|號|[账帳][号號]|主力[账帳]?[号號])[^，。！？\n]{0,14}(?:被封|封了|没了|沒了|停用|挂了|掛了|和谐|和諧|折了|废了|廢了))|(?:(?:^|[，。！？\n\s])(?:这几天|這幾天|最近|前后|前後)?(?:又|连着|連著|已经|已經)?(?:折了|挂了|掛了|废了|廢了|被封了?|封了)\s*(?:\d+|[一二两兩三四五六七八九十几幾]+)\s*个)|(?:(?:^|[，。！？\n\s])我[^，。！？\n]{0,10}(?:被封[了过過]|封了\s*\d+\s*个|封了[三四五六七八九十两兩几幾]+个))', re.I)),
]

COMPLIANCE_RULES = [
    ('違規承諾不封號', re.compile(r'100%\s*不封|百分百不封|永不封[号號]|保[证證]不封|[绝絕對]對?不封|零封[号號]', re.I)),
    ('違規承諾無限流量或官方認證', re.compile(r'无[限限]流量|無[限限]流量|官方[认認][证證]|98%\s*成功率|登[录錄]一定成功|登入一定成功|跳[过過][验驗][证證]', re.I)),
]

FEATURE_CLUSTERS = [
    re.compile(r'固定|独享|獨享|住宅[线線]路|出口'),
    re.compile(r'分流|指定流量|代理[规規][则則]'),
    re.compile(r'三分钟|三分鐘|3\s*分钟|3\s*分鐘'),
    re.compile(r'ip\.net\.coffee|98/100|[纯純][净淨]度', re.I),
    re.compile(r'官方[订訂][阅閱]|自行[处處]理|[账帳][号號]另行'),
]

URL_RE = re.compile(r'https?://\S+|(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|coffee)\b(?:/\S*)?', re.I)
CHINESE_RE = re.compile(r'[\u3400-\u9fff]')
TAG_RE = re.compile(r'#[\w\u3400-\u9fff]+')
MENTION_RE = re.compile(r'@[A-Za-z0-9_]+')


def count_emojis(text):
    count = 0
    for ch in str(text or ''):
        cp = ord(ch)
        if (0x1F300 <= cp <= 0x1FAFF) or (0x2600 <= cp <= 0x27BF):
            count += 1
    return count


def weighted_x_length(text):
    raw = str(text or '')
    length = 0
    def _count_url(_match):
        nonlocal length
        length += 23
        return ''
    remainder = URL_RE.sub(_count_url, raw)
    for ch in remainder:
        length += 2 if ord(ch) > 0x10FF else 1
    return length


def _clean_for_sim(text):
    norm = unicodedata.normalize('NFKC', str(text or '')).lower()
    norm = URL_RE.sub('', norm)
    return re.sub(r'[^\w\u3400-\u9fff]+', '', norm)


def _trigrams(text):
    cleaned = _clean_for_sim(text)
    if len(cleaned) < 3:
        return {cleaned} if cleaned else set()
    return {cleaned[i:i + 3] for i in range(len(cleaned) - 2)}


def is_too_similar(a, b, threshold=0.75):
    ga, gb = _trigrams(a), _trigrams(b)
    if not ga or not gb:
        return False
    overlap = len(ga & gb)
    return (overlap / max(1, min(len(ga), len(gb)))) >= threshold


def validate_promo_draft(text, dna=None, recent_texts=None):
    reasons = []
    if not isinstance(text, str) or not text.strip():
        return {'ok': False, 'reasons': ['正文空白']}
    cleaned = text.strip()
    if not CHINESE_RE.search(cleaned):
        reasons.append('必須為中文正文')
    weighted = weighted_x_length(cleaned)
    if weighted > 4000:
        reasons.append(f'超出長文安全上限（{weighted} > 4000）')
    paras = [p.strip() for p in re.split(r'\n+', cleaned) if p.strip()]
    content_paras = paras[:-1] if len(paras) > 1 and re.fullmatch(r'(?:#[\w\u3400-\u9fff]+\s*)+', paras[-1]) else paras
    last_para = content_paras[-1] if content_paras else ''
    body_before_last = '\n'.join(content_paras[:-1])
    has_any_brand = bool(re.search(r'buttonclaude(?:\s*\.com)?', cleaned, re.I))
    has_profile_bait = bool(re.search(r'主[页頁]|置[顶頂]', last_para))
    if isinstance(dna, dict):
        if dna.get('mode') == 'article-promo' and dna.get('articleUrl'):
            article_url = str(dna['articleUrl'])
            if article_url not in cleaned:
                reasons.append(f'X Article 導流帖須包含指定長文連結（{article_url}）')
            if article_url in body_before_last:
                reasons.append('X Article 連結只可放在末段導流')
            if has_any_brand:
                reasons.append('禁止放外部品牌連結，避免彈出廣告大卡片')
        elif dna.get('includeLink') is True:
            if has_any_brand:
                reasons.append('已停用所有外部品牌連結，改為末行自然引導看主頁置頂')
            if not has_profile_bait:
                reasons.append('本篇為主頁導流配額（50%），須在最後一行自然引導讀者看主頁或置頂')
            if len(last_para) > 54:
                reasons.append(f'末行主頁導流句過長（{len(last_para)} 字 > 54）')
        elif dna.get('includeLink') is False and has_any_brand:
            reasons.append('本篇為純乾貨無推廣配額（50%），禁止提及 ButtonClaude')
    char_len = len(cleaned)
    if isinstance(dna, dict):
        min_ok = max(45, int(dna.get('targetMinChars', 55) * 0.75))
        max_ok = min(2000, max(320, int(dna.get('targetMaxChars', 400) * 1.35)))
        if char_len < min_ok:
            reasons.append(f'內容被過度刪減、字數過短（{char_len} < {min_ok}）')
        if char_len > max_ok:
            reasons.append(f'字數過長（{char_len} > {max_ok}）')
    for label, pattern in AI_SLOP_RULES:
        if pattern.search(cleaned):
            reasons.append(f'含禁用詞或軟廣腔（{label}）')
    for label, pattern in COMPLIANCE_RULES:
        if pattern.search(cleaned):
            reasons.append(f'觸犯合規紅線（{label}）')
    if MENTION_RE.search(cleaned):
        reasons.append('正文不可 @ 他人')
    if len(TAG_RE.findall(cleaned)) > 2:
        reasons.append('推廣帖最多 2 個標籤')
    for prev in recent_texts or []:
        if is_too_similar(prev, cleaned):
            reasons.append('與近 14 天已發推文過於相似')
            break
    return {'ok': not reasons, 'reasons': reasons, 'weightedLength': weighted, 'charCount': char_len}
