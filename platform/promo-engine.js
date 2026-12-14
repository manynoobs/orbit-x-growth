// Organic Outlier-driven ButtonClaude promotion engine.
// Keeps promo sources, DNA constraints, hard quality gates, and bandit weights strictly isolated from social friendship workflows.
import {nearDuplicate} from './feedback.js';

export const MIN_PROVEN_VIEWS = 5000;
export const MIN_ARTICLE_HOOK_VIEWS = 10000;

export const PROMO_FACTS = [
 'ButtonClaude 是 Claude 固定独享住宅线路与分流工具，网站 buttonclaude.com。',
];

export const PROFILE_BAIT_ENDINGS = [
 '我自己一直在用的现成方案放主页置顶了，懒得折腾的直接去主页看',
 '完整排查和省事方案我都放主页置顶了，有需要的直接点我主页看',
 '不想自己一步步踩坑配环境的，直接去我主页置顶看现成方案就行',
 '怎么把这套环境配稳的完整笔记我放主页置顶了，直接去主页看',
];

export const CASUAL_LINK_ENDINGS = PROFILE_BAIT_ENDINGS;

export const SELLING_ANGLES = [
 {id:'profile-pinned-solution',label:'主頁置頂引流',fact:PROFILE_BAIT_ENDINGS[0]},
 {id:'profile-pinned-checklist',label:'主頁排查筆記引流',fact:PROFILE_BAIT_ENDINGS[1]},
 {id:'profile-pinned-shortcut',label:'主頁現成方案引流',fact:PROFILE_BAIT_ENDINGS[2]},
];

export const PROMO_ARCHETYPES = {
 'stack-combo': {
  id: 'stack-combo',
  label: '原帖最小改動＋主頁置頂引流',
  includeLink: true,
  guide: '完整保留原爆文全部內容、步驟、工具、域名和邏輯，只微調非關鍵措辭與自然排版，最後加一句短促的主頁置頂引流（不放網址、不提產品名）。',
 },
 'self-check-diagnostic': {
  id: 'self-check-diagnostic',
  label: '原帖自查乾貨＋主頁置頂引流',
  includeLink: true,
  guide: '完整保留原爆文所有檢測網站、指標標準與排查步驟，只微調非關鍵措辭，最後自然引導去主頁置頂看完整方案（不放網址、不提產品名）。',
 },
 'casual-shortcut': {
  id: 'casual-shortcut',
  label: '原帖忠實微調＋主頁置頂引流',
  includeLink: true,
  guide: '幾乎原汁原味保留原爆文開頭、故事細節、乾貨與邏輯，只做最小非關鍵措辭微調，最後一句順手引導去主頁置頂（不放網址、不提產品名）。',
 },
 'irony-pain-story': {
  id: 'irony-pain-story',
  label: '純原帖最小改動（故事共鳴）',
  includeLink: false,
  guide: '100% 純無推銷：完整保留原爆文開頭、所有細節與情緒邏輯，只做最小非關鍵措辭與排版微調，不加任何主頁引流或品牌詞。',
 },
 'tool-checklist': {
  id: 'tool-checklist',
  label: '純原帖最小改動（乾貨清單）',
  includeLink: false,
  guide: '100% 純無推銷：完整保留原爆文全部清單、域名、命令、檢測網址與步驟，只做最小非關鍵措辭微調，不加任何主頁引流或品牌詞。',
 },
};

export function selectPromoArchetype(patternId,includeLink,angleIndex=0){
 if(includeLink){
  const linkOrder=patternId==='checklist-audit'
   ?['self-check-diagnostic','stack-combo','casual-shortcut']
   :patternId==='dev-workflow'||patternId==='setup-shortcut'
    ?['stack-combo','self-check-diagnostic','casual-shortcut']
    :['casual-shortcut','self-check-diagnostic','stack-combo'];
  return PROMO_ARCHETYPES[linkOrder[Math.abs(angleIndex)%linkOrder.length]];
 }
 const noLinkOrder=patternId==='checklist-audit'||patternId==='dev-workflow'
  ?['tool-checklist','irony-pain-story']
  :['irony-pain-story','tool-checklist'];
 return PROMO_ARCHETYPES[noLinkOrder[Math.abs(angleIndex)%noLinkOrder.length]];
}

const THIRD_PARTY_BRAND_RE = /claudeyes|infini\s*lite|奈鹿|iproyal|搬瓦工|dmit/iu;

// Persona lock: @main_publisher is positioned as "零封號老手" — NEVER claim first-person ban experience!
const FIRST_PERSON_BAN_RE = /(?:(?:^|[，。！？\n\s、；])我(?:自己|之前|先后|先後|前后|前後|也|又|已经|已經|曾经|曾經|刚|剛|一共|连着|連著|亲身|親身|总共|總共)?(?:被封|封了|封过|封過|遭封|被和谐|被和諧|被停用|被永封|号没了|號沒了|号被封|號被封|喜提封号|喜提封號|折了|挂了|掛了|废了|廢了))|(?:我的\s*(?:claude|号|號|[账帳][号號]|主力[账帳]?[号號])[^，。！？\n]{0,14}(?:被封|封了|没了|沒了|停用|挂了|掛了|和谐|和諧|折了|废了|廢了))|(?:(?:^|[，。！？\n\s])(?:这几天|這幾天|最近|前后|前後)?(?:又|连着|連著|已经|已經)?(?:折了|挂了|掛了|废了|廢了|被封了?|封了)\s*(?:\d+|[一二两兩三四五六七八九十几幾]+)\s*个)|(?:(?:^|[，。！？\n\s])我[^，。！？\n]{0,10}(?:被封[了过過]|封了\s*\d+\s*个|封了[三四五六七八九十两兩几幾]+个))/iu;

const AI_SLOP_PATTERNS = [
 {label:'破折號 ——',re:/——/},
 {label:'不是…而是…',re:/不是[^，。！？\n]{1,16}而是/u},
 {label:'不僅…更是…',re:/不[仅僅只][^，。！？\n]{1,16}更是/u},
 {label:'公關詞（賦能/痛點/解決方案）',re:/[赋賦]能|痛[点點]|解[决決]方案|重磅|唯一最[优優]解|降[维維]打[击擊]|[颠顛]覆|[闭閉][环環]|[干乾][货貨][满满滿滿]|天花板|神器|[绝絕][绝絕]子|一文[读讀]懂|保姆[级級]|手把手教/u},
 {label:'硬廣說明書與假路人種草腔',re:/这[两兩]天有人[问問]我|我[这這]次[试試]了下|我上次用|我自己[试試][过過]|不到[三3]分[钟鐘]|地址固定|出口自己用|平[时時]上[网網]照[旧舊]|把[这這][两兩]步一起配好|一[键鍵]配[好置]|一[键鍵]上手|零技[术術][门門][槛檻]|省下了[对對]着教程|居然[连連]分流都能|[强強]烈安利|值得入手|一站式|[给給]大家推荐|不妨[试試][试試]|建[议議]先收藏|点下面看全文/u},
 {label:'原帖殘留套話（禁止照抄）',re:/原帖[开開][头頭]|[关關]注我[，,]?[拆解分享看]|[视視][频頻]教程|[点點][个個]?[赞贊]|[转轉][发發]收藏|往下翻全是|最后更新[：:]\s*202\d|\b\d{1,2}\s*月\s*\d{1,2}\s*日更新/u},
];

const COMPLIANCE_REDLINES = [
 {label:'違規承諾不封號',re:/100%\s*不封|百分百不封|永不封[号號]|保[证證]不封|[绝絕對]對?不封|零封[号號]/iu},
 {label:'違規承諾無限流量/官方認證',re:[
  '无[限限]流量','無[限限]流量','官方[认認][证證]','98%\\s*成功率',
  '登[录錄]一定成功','登入一定成功','跳[过過][验驗][证證]'
 ].join('|')},
];

const FEATURE_CLUSTERS = [
 /固定|独享|獨享|住宅[线線]路|出口/u,
 /分流|指定流量|代理[规規][则則]/u,
 /三分钟|三分鐘|3\s*分钟|3\s*分鐘/u,
 /ip\.net\.coffee|98\/100|[纯純][净淨]度/iu,
 /官方[订訂][阅閱]|自行[处處]理|[账帳][号號]另行/u,
];

const EMOJI_RE = /[\p{Extended_Pictographic}]/gu;
const URL_RE = /https?:\/\/\S+|(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|coffee)\b(?:\/\S*)?/gi;
const CHINESE_RE = /[\u3400-\u9fff]/;
const PROMO_TOPIC_RE = /claude|anthropic|封[号號]|降智|住宅|家[宽寬]|代理|分流|出海|[独獨]立[开開][发發]|cursor|codex|ai\s*工具|[环環]境[检檢][测測]|ip\s*[纯純][净淨]|vpn|节[点點]|節點|订阅|訂閱/iu;

export function countEmojis(text){
 return (String(text||'').match(EMOJI_RE)||[]).length;
}

export function weightedXLength(text){
 const raw=String(text||'');
 let len=0;
 // URLs count as 23 weighted characters on X.
 const withoutUrls=raw.replace(URL_RE,()=>{len+=23;return '';});
 for(const ch of Array.from(withoutUrls)){
  const cp=ch.codePointAt(0);
  // CJK / fullwidth / emoji count as 2; ASCII & Latin count as 1.
  len+=(cp>0x10ff)?2:1;
 }
 return len;
}

const NETWORK_PROMO_RE = /封[号號]|降智|住宅|家[宽寬]|代理|分流|节点|節點|纯净|純淨|风控|風控|kyc|vpn|ip|claude\s*code|环境|環境|登录|登入|注册|註冊|订阅|訂閱|停用/iu;
const INCOMPLETE_SOURCE_RE = /https?:\/\/t\.co\/|在[图圖][里裡]|[见見看][图圖]|配[图圖]|下[图圖]|上[图圖]|[视視][频頻][里裡]|\d+\s*秒的[视視][频頻]|招来\s*FBI|3K\s*党/iu;
const OFF_BRAND_TOPIC_RE = /辱[华華]|台[独獨]|[国國][内內]媒[体體]|反代方案|作死[测測][试試]|撑到哪天被封|TradingView|AI\s*交易[环環]境|炒股/iu;

export function isNetworkPromoEligible(source){
 return NETWORK_PROMO_RE.test(String(source?.text||''));
}

export function isPromoSourceRelevant(source){
 const text=String(source?.text||'').trim();
 // Reject replies (@user ...), ultra-short context-less fragments, political rage-bait, and off-brand topics!
 if(!text||Array.from(text).length<55||!CHINESE_RE.test(text))return false;
 if(text.startsWith('@')||['reply','comment'].includes(source?.kind)||source?.parentId||source?.inReplyTo)return false;
 if(source?.excluded||source?.withdrawn||['rejected','excluded'].includes(source?.status))return false;
 if(/互[关關粉]|蓝\s*v\s*(?:交友|互[关關]|新人)|浇朋友|出[摊攤]/iu.test(text))return false;
 if(INCOMPLETE_SOURCE_RE.test(text)||OFF_BRAND_TOPIC_RE.test(text))return false;
 if(!PROMO_TOPIC_RE.test(text))return false;
 // Strictly require proven high-traffic sources (views >= 5000 OR >= 5x outlier with >= 1500 views).
 const views=Math.max(0,Number(source?.views)||0);
 const outlier=computeOutlierScore(source);
 if(views<MIN_PROVEN_VIEWS&&!(outlier!==null&&outlier>=5&&views>=1500))return false;
 return true;
}

export function sourceFidelity(draftText,sourceText){
 const strip=s=>String(s||'')
  .replace(URL_RE,'')
  .replace(/#[\p{L}\p{N}_]+/gu,'')
  .replace(/buttonclaude/gi,'')
  .toLowerCase();
 const tokens=s=>{
  const clean=strip(s);
  const out=new Set();
  const cjk=(clean.match(/[\u4e00-\u9fff]+/g)||[]);
  for(const seg of cjk){
   for(let i=0;i<seg.length-1;i++)out.add(seg.slice(i,i+2));
  }
  for(const w of (clean.match(/[a-z0-9]{3,}/g)||[]))out.add(w);
  return out;
 };
 const a=tokens(draftText),b=tokens(sourceText);
 if(a.size<4||b.size<4)return 1;
 let hit=0;
 for(const t of a)if(b.has(t))hit++;
 return hit/Math.min(a.size,b.size);
}

export function computeOutlierScore(source){
 const views=Math.max(0,Number(source?.views)||0);
 const followers=Number(source?.followers??source?.authorFollowers??source?.metadata?.followers);
 if(Number.isFinite(followers)&&followers>=0){
  return Math.round((views/Math.max(followers,1000))*100)/100;
 }
 return null;
}

export function scoreOutlierSource(source,now=Date.now()){
 if(!isPromoSourceRelevant(source))return -1;
 const views=Math.max(0,Number(source?.views)||0);
 const likes=Math.max(0,Number(source?.likes)||0);
 const bookmarks=Math.max(0,Number(source?.bookmarks??source?.metadata?.bookmarks)||0);
 const replies=Math.max(0,Number(source?.replies)||0);
 const outlier=computeOutlierScore(source);
 let score=0;
 if(outlier!==null){
  // True Outlier formula: Views / max(Followers, 1000); strongly reward >= 5x outliers.
  score+=Math.min(40,outlier*2.5);
  if(outlier>=5)score+=15;
 }else{
  // Historical workbench/engine sources without follower count use engagement & reach proxy.
  score+=Math.log1p(views)*2.0+Math.log1p(likes)*1.8+Math.log1p(replies)*1.4;
  if(source.library==='workbench')score+=8;
 }
 // Bookmark rate is the strongest signal of high-value utility content on X.
 if(views>0&&bookmarks>0){
  const bmRate=bookmarks/views;
  score+=Math.min(14,bmRate*800);
 }
 const posted=Date.parse(source?.postedAt||source?.capturedAt||'');
 if(Number.isFinite(posted)&&posted<=now){
  const ageDays=(now-posted)/86400000;
  if(ageDays<=7)score+=5;
  else if(ageDays<=30)score+=2.5;
 }
 return Math.round(score*100)/100;
}

export function classifyPromoPattern(text){
 const t=String(text||'');
 if(/以为|以為|其实|其實|真相|别再|別再|根本不是|揭秘|假家[宽寬]|打[脸臉]/u.test(t))return 'myth-buster';
 if(/(?:^|\n)\s*(?:[1-9][.、)）]|[①②③④⑤]|[-•])\s*/u.test(t)||/几件事|幾個原因|清单|清單|自查|[检檢]查/u.test(t))return 'checklist-audit';
 if(/封[号號]|被封|[折折]腾|折騰|试错|試錯|踩坑|崩溃|崩潰|停用|放弃|放棄/u.test(t))return 'pain-story';
 if(/cursor|codex|[独獨]立[开開][发發]|工作流|效率|出海|写代码|寫程式/iu.test(t))return 'dev-workflow';
 return 'setup-shortcut';
}

export function extractStructuralDNA(source,angleIndex=0,opts={}){
 const raw=String(source?.text||'').trim();
 const paragraphs=raw.split(/\n\s*\n/).map(p=>p.trim()).filter(Boolean);
 const nonEmptyLines=raw.split(/\n+/).map(l=>l.trim()).filter(Boolean);
 const rawChars=Array.from(raw).length;
 // Extract the EXACT proven viral hook & closing rhythm from the high-traffic source (never AI-invented).
 const provenHook=nonEmptyLines.slice(0,2).join('\n').slice(0,120);
 const provenClosing=nonEmptyLines.length>1?nonEmptyLines[nonEmptyLines.length-1].slice(0,90):'';
 // Preserve the REAL full length & concrete value of the proven viral source (X Premium supports long posts!).
 const targetChars=Math.max(80,Math.min(1200,rawChars));
 const targetMinChars=Math.max(50,Math.round(targetChars*0.6));
 const targetMaxChars=Math.min(1800,Math.max(260,Math.round(targetChars*1.3)));
 let pivotParagraph=Math.max(1,Math.min(paragraphs.length,Math.ceil(paragraphs.length*0.6)));
 for(let i=0;i<paragraphs.length;i++){
  if(/但是|其实|其實|结果|結果|后来|後來|直到|[关關][键鍵]|核心|所以|解决|解決/u.test(paragraphs[i])){pivotParagraph=i+1;break;}
 }
 const emojiCount=Math.min(6,countEmojis(raw));
 const hasList=/(?:^|\n)\s*(?:[1-9][.、)）]|[①②③④⑤]|[-•·])/u.test(raw);
 const patternId=source?.patternId||classifyPromoPattern(raw);
 const angle=SELLING_ANGLES[Math.abs(angleIndex)%SELLING_ANGLES.length];
 // Strict 50% with brand pointer ONLY when the source naturally relates to Claude network/ban/setup; otherwise pure organic.
 const wantLink=typeof opts.includeLink==='boolean'?opts.includeLink:(Math.abs(angleIndex)%2===0);
 const includeLink=wantLink&&isNetworkPromoEligible(source);
 const archetype=selectPromoArchetype(patternId,includeLink,angleIndex);
 return {
  sourceCharCount:rawChars,
  sourceViews:Number(source?.views)||null,
  provenHook,
  provenClosing,
  includeLink,
  archetypeId:archetype.id,
  archetypeLabel:archetype.label,
  archetypeGuide:archetype.guide,
  targetChars,
  targetMinChars,
  targetMaxChars,
  paragraphCount:Math.max(1,Math.min(12,paragraphs.length||3)),
  pivotParagraph,
  emojiCount,
  hasList,
  patternId,
  outlierScore:computeOutlierScore(source),
  sellingAngle:angle,
 };
}

export function extractArticlePromoDNA(source,article,index=0){
 const base=extractStructuralDNA(source,index,{includeLink:false});
 return {
  ...base,
  mode:'article-promo',
  includeLink:false,
  articleUrl:String(article?.url||'').trim(),
  articleTitle:String(article?.title||'').trim(),
  articleSummary:String(article?.summary||'').trim(),
  targetMinChars:70,
  targetMaxChars:420,
 };
}

export function validatePromoDraft(text,{dna=null,recentTexts=[],sourceText=''}={}){
 const reasons=[];
 if(typeof text!=='string'||!text.trim())return {ok:false,reasons:['正文空白']};
 const cleaned=text.trim();
 if(!CHINESE_RE.test(cleaned))reasons.push('必須為中文正文');
 // 1. X Premium long-post character ceiling (up to 4,000 weighted chars — never crush useful tutorials!).
 const weighted=weightedXLength(cleaned);
 if(weighted>4000)reasons.push(`超出長文安全上限（${weighted} > 4000）`);
 // Split paragraphs (ignoring trailing hashtag-only line) for link placement checks.
 const paras=cleaned.split(/\n+/).map(p=>p.trim()).filter(Boolean);
 const contentParas=paras.length>1&&/^(?:#[\p{L}\p{N}_]+\s*)+$/u.test(paras[paras.length-1])?paras.slice(0,-1):paras;
 const lastContentPara=contentParas[contentParas.length-1]||'';
 const bodyBeforeLast=contentParas.slice(0,-1).join('\n');
 // 2. Zero external brand links in promo; 50% profile-bait CTA vs 50% pure organic; Article Promo keeps native X Article card.
 const hasAnyBrandLink=/buttonclaude(?:\s*\.com)?/i.test(cleaned);
 const hasProfileBait=/主[页頁]|置[顶頂]/u.test(lastContentPara);
 if(dna&&dna.mode==='article-promo'&&dna.articleUrl){
  if(!cleaned.includes(dna.articleUrl))reasons.push(`X Article 導流帖須包含指定長文連結（${dna.articleUrl}）`);
  if(bodyBeforeLast.includes(dna.articleUrl))reasons.push('X Article 連結只可放在末段導流，禁止放正文開頭或中段');
  if(hasAnyBrandLink)reasons.push('禁止放外部品牌連結或 buttonclaude.com，避免彈出廣告大卡片');
 }else if(dna&&dna.includeLink===true){
  if(hasAnyBrandLink)reasons.push('已停用所有外部品牌連結（buttonclaude.com / buttonclaude .com），改為末行自然引導看主頁置頂');
  if(!hasProfileBait)reasons.push('本篇為主頁導流配額（50%），須在最後一行自然引導讀者看主頁或置頂');
  if(Array.from(lastContentPara).length>54)reasons.push(`末行主頁導流句過長（${Array.from(lastContentPara).length} 字 > 54），須保持簡短自然一句`);
 }else if(dna&&dna.includeLink===false){
  if(hasAnyBrandLink)reasons.push('本篇為純乾貨無推廣配額（50%），禁止放任何品牌名稱或連結');
 }
 // 3. Generous length bounds preserving FULL value of proven viral content (minimum-change rewrite).
 const charLen=Array.from(cleaned).length;
 if(dna){
  const minOk=Math.max(45,Math.floor(dna.targetMinChars*0.8));
  const maxOk=Math.min(2000,Math.max(320,Math.ceil(dna.targetMaxChars*1.35)));
  if(charLen<minOk)reasons.push(`內容被過度刪減、字數過短（${charLen} < ${minOk}），須完整保留原爆文內容，只微調非關鍵措辭`);
  if(charLen>maxOk)reasons.push(`字數過長（${charLen} > ${maxOk}）`);
 }
 // 4. Zero AI slop / PR buzzwords / fake-review ad clichés / copied meta lines / competitor leaks.
 for(const rule of AI_SLOP_PATTERNS){
  if(rule.re.test(cleaned))reasons.push(`含禁用詞或軟廣腔（${rule.label}）`);
 }
 if(THIRD_PARTY_BRAND_RE.test(cleaned))reasons.push('不可夾帶第三方競品或外部服務商名稱');
 if(OFF_BRAND_TOPIC_RE.test(cleaned))reasons.push('含政治引戰、反代作死或偏題內容，禁止發布');
 if(FIRST_PERSON_BAN_RE.test(cleaned))reasons.push('違背「零封號老手」主頁人設：禁止第一人稱自稱被封號（如「我被封了」「我的號被封」），須改為第三人稱視角（如「身邊朋友／群友／見過不少人被封」）');
 // 5. Compliance redlines.
 for(const rule of COMPLIANCE_REDLINES){
  const re=typeof rule.re==='string'?new RegExp(rule.re,'iu'):rule.re;
  if(re.test(cleaned))reasons.push(`觸犯合規紅線（${rule.label}）`);
 }
 // 6. Tone hygiene: no @mentions, 0-2 targeted hashtags max.
 if(/@[A-Za-z0-9_]+/.test(cleaned))reasons.push('正文不可 @ 他人');
 const tagCount=(cleaned.match(/#[\p{L}\p{N}_]+/gu)||[]).length;
 if(tagCount>2)reasons.push(`標籤過多（${tagCount} 個，推廣帖最多 2 個）`);
 // 7. Anti-copy-paste safety ceiling + topical fidelity check (keep real value, NEVER publish near-verbatim plagiarism!).
 if(sourceText&&dna?.mode!=='article-promo'){
  const bodyForFidelity=dna?.includeLink?bodyBeforeLast:cleaned;
  const fidelity=sourceFidelity(bodyForFidelity,sourceText);
  if(fidelity<0.10)reasons.push('偏離原爆文核心主題與實質乾貨過多，請保留原帖有價值的知識點');
  if(nearDuplicate(bodyForFidelity,sourceText,0.62))reasons.push('與原帖文字過於相似（有搬運查重與封號風險），請保留核心乾貨但改用自己的話和全新句式重述');
 }
 // 8. 14-day anti-repetition check.
 if(recentTexts.some(prev=>prev&&nearDuplicate(prev,cleaned)))reasons.push('與近 14 天已發推文過於相似');
 return {ok:reasons.length===0,reasons,weightedLength:weighted,charCount:charLen,hasLink:false,hasProfileBait};
}

// Multi-Armed Bandit pattern weights & 21-day evergreen recycling.
export function promoBanditState(items,observations,now=Date.now()){
 const promoPosts=items.filter(i=>(i.workflowId==='promo'||i.promoPattern)&&i.kind==='post'&&['sent','published'].includes(i.status));
 const obsMap=new Map();
 for(const o of observations||[]){
  if(o.metric==='impressions'&&Number.isSafeInteger(o.value)&&o.value>=0){
   const prev=obsMap.get(o.itemId);
   if(!prev||Date.parse(o.measuredAt||0)>Date.parse(prev.measuredAt||0))obsMap.set(o.itemId,o);
  }
 }
 const measured=promoPosts.map(i=>({
  id:i.id,
  patternId:i.promoPattern||classifyPromoPattern(i.sourceText||i.text),
  views:obsMap.get(i.id)?.value??(Number.isSafeInteger(i.views)?i.views:null),
  sentAt:Date.parse(i.sentAt||i.publishedAt||0),
  text:i.text,
  sourceText:i.sourceText,
  sourceUrl:i.sourceUrl,
  sourceLibraryId:i.sourceLibraryId,
 })).filter(r=>r.views!==null);
 const sortedViews=measured.map(r=>r.views).sort((a,b)=>a-b);
 const median=sortedViews.length?sortedViews[Math.floor(sortedViews.length/2)]:0;
 const byPattern=new Map();
 for(const row of measured){
  if(!byPattern.has(row.patternId))byPattern.set(row.patternId,[]);
  byPattern.get(row.patternId).push(row);
 }
 const weights={};
 const stats={};
 for(const [patternId,rows] of byPattern){
  rows.sort((a,b)=>a.sentAt-b.sentAt);
  const avg=rows.reduce((s,r)=>s+r.views,0)/rows.length;
  const lastTwo=rows.slice(-2);
  const consecutivePoor=median>0&&lastTwo.length===2&&lastTwo.every(r=>r.views<median*0.5);
  const winner=median>0&&avg>=median*1.5;
  const weight=consecutivePoor?0:winner?3:1;
  weights[patternId]=weight;
  stats[patternId]={samples:rows.length,avgViews:Math.round(avg),status:consecutivePoor?'eliminated':winner?'winner':'active',weight};
 }
 // Top 10% posts older than 21 days eligible for fresh-angle recycling.
 const topCutoff=sortedViews.length>=5?sortedViews[Math.floor(sortedViews.length*0.9)]:Infinity;
 const recycleCandidates=measured.filter(r=>r.views>=topCutoff&&r.sentAt>0&&(now-r.sentAt)>=21*86400000);
 return {medianViews:median,measuredCount:measured.length,weights,stats,recycleCandidates};
}

export function weeklyPromoDigest(items,observations,now=Date.now()){
 const bandit=promoBanditState(items,observations,now);
 const weekCutoff=now-7*86400000;
 const sentWeek=items.filter(i=>(i.workflowId==='promo'||i.promoPattern)&&i.kind==='post'&&i.status==='sent'&&Date.parse(i.sentAt||0)>=weekCutoff);
 const entries=Object.entries(bandit.stats);
 const winners=entries.filter(([,s])=>s.status==='winner').sort((a,b)=>b[1].avgViews-a[1].avgViews);
 const eliminated=entries.filter(([,s])=>s.status==='eliminated');
 const patternNames={'pain-story':'踩坑反差型','checklist-audit':'自查清單型','myth-buster':'認知反轉型','setup-shortcut':'組合速成型','dev-workflow':'開發工作流型','stack-combo':'兩步組合公式型','self-check-diagnostic':'10秒自查陷阱型','casual-shortcut':'痛點末行指標型','irony-pain-story':'荒誕踩坑故事型','tool-checklist':'高收藏裝備清單型'};
 const label=id=>patternNames[id]||id;
 return {
  sent7d:sentWeek.length,
  measuredTotal:bandit.measuredCount,
  medianViews:bandit.medianViews,
  topPattern:winners[0]?`${label(winners[0][0])}（均曝 ${winners[0][1].avgViews}）`:'累積數據中',
  eliminatedPatterns:eliminated.map(([id])=>label(id)),
  recycleReady:bandit.recycleCandidates.length,
  lines:[
   `近 7 天已發 ButtonClaude 推廣：${sentWeek.length} 篇（實測樣本 ${bandit.measuredCount} 篇，中位曝光 ${bandit.medianViews}）`,
   `最強爆款母本：${winners[0]?`${label(winners[0][0])}（均曝 ${winners[0][1].avgViews}，權重 ×3）`:'尚在累積前 5 篇實測基準'}`,
   `自動淘汰母本：${eliminated.length?eliminated.map(([id])=>label(id)).join('、'):'目前無淘汰模板'}`,
   `21 天爆款可循環重寫：${bandit.recycleCandidates.length} 篇`,
  ],
 };
}

export async function promoStock(env,body){
 if(!body||body.action!=='import'||!Array.isArray(body.rows)||body.rows.length>50){
  throw Object.assign(new Error('異常爆款批次格式錯誤'),{status:400});
 }
 const existing=(await env.DB.prepare("SELECT id FROM objects WHERE kind='library' AND json_extract(data,'$.library')='promo-outliers'").all()).results||[];
 const seen=new Set(existing.map(r=>r.id));
 let added=0;
 for(const src of body.rows){
  const sourceId=String(src?.sourceId||'');
  const author=String(src?.author||'').replace(/^@/,'').toLowerCase();
  if(!/^\d{1,22}$/.test(sourceId)||!/^[a-z0-9_]{1,15}$/.test(author)||['main_publisher','archived_account','legacy_reader'].includes(author))continue;
  if(!isPromoSourceRelevant(src))continue;
  const outlierScore=computeOutlierScore(src);
  if(outlierScore===null||outlierScore<5)continue;
  const id='promo-outliers:'+sourceId;
  if(seen.has(id))continue;
  seen.add(id);
  const row={
   library:'promo-outliers',id,sourceId,author,text:String(src.text).trim(),
   url:`https://x.com/${author}/status/${sourceId}`,
   views:Number(src.views)||0,followers:Number(src.followers)||0,
   likes:Number(src.likes)||0,bookmarks:Number(src.bookmarks)||0,replies:Number(src.replies)||0,
   outlierScore,patternId:classifyPromoPattern(src.text),
   postedAt:typeof src.postedAt==='string'?src.postedAt:null,
   capturedAt:new Date().toISOString(),
   origin:`outlier-scanner @${String(src.captureReader||'reader').replace(/^@/,'')}`,
  };
  const r=await env.DB.prepare("INSERT OR IGNORE INTO objects(kind,id,data) VALUES('library',?,?)").bind(id,JSON.stringify(row)).run();
  if(r.meta?.changes===1)added++;
 }
 return {added,total:seen.size};
}
