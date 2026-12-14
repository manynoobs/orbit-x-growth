import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {computeOutlierScore,scoreOutlierSource,extractStructuralDNA,extractArticlePromoDNA,isPromoSourceRelevant,validatePromoDraft,promoBanditState,weeklyPromoDigest,promoStock} from './promo-engine.js';
import {enqueuePromoSources} from './posting-sources.js';
import {ai} from './ai.js';

function makeDb(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={
  prepare(query){
   let args=[];
   return {
    bind(...v){args=v;return this;},
    async first(){return sql.prepare(query).get(...args);},
    async all(){return {results:sql.prepare(query).all(...args)};},
    async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}
   };
  },
  async batch(q){const out=[];for(const s of q)out.push(await s.run());return out;}
 };
 const seed=(kind,v)=>sql.prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 return {sql,env:{DB,AI_SEAL:'fixture-seal',BUFFER_API_KEY:'fixture-key'},seed};
}

test('Outlier score strictly favors small-account viral outliers over big-account mediocre tweets',()=>{
 const smallOutlier={views:120000,followers:3000,bookmarks:600,likes:1200,text:'Claude 封号排查实录：很多人以为是卡不行，其实是机房节点和分流规则漏了后台风控域名，换了干净住宅线路才稳下来。',postedAt:'2026-12-10T00:00:00Z'};
 const bigMediocre={views:30000,followers:500000,bookmarks:20,likes:100,text:'Claude 封号排查实录：很多人以为是卡不行，其实是机房节点和分流规则漏了后台风控域名，换了干净住宅线路才稳下来。',postedAt:'2026-12-10T00:00:00Z'};
 assert.equal(computeOutlierScore(smallOutlier),40);
 assert.equal(computeOutlierScore(bigMediocre),0.06);
 assert.ok(scoreOutlierSource(smallOutlier)>scoreOutlierSource(bigMediocre)+40);
});

test('DNA lock + hard quality gate preserves full value, bans external brand links, enforces profile bait, and zero ad clichés',()=>{
 const dnaWithBait=extractStructuralDNA({text:'Opus 5.5 再强，Claude 号一被封也白搭。\n折腾半天节点还是不行，去 scamalytics.com 一查全是高危机房段，换了固定独享线路之后终于稳了。',views:540000},0);
 assert.equal(dnaWithBait.includeLink,true);
 assert.match(dnaWithBait.provenHook,/Opus 5\.5/);
 const dnaPure=extractStructuralDNA({text:'Opus 5.5 再强，Claude 号一被封也白搭。\n折腾半天节点还是不行，去 scamalytics.com 一查全是高危机房段，换了固定独享线路之后终于稳了。',views:540000},1);
 assert.equal(dnaPure.includeLink,false);

 // Full natural format + keeps real technical domain + profile-pinned bait (ZERO external brand links!)
 const cleanBait='Opus 5.5 再强，Claude 号一被封也白搭。\n以前改节点折腾一整晚还是掉线，后来拿去 scamalytics.com 一查才发现全是高危机房段，还漏了 claude.ai 后台风控域名。\n我自己一直在用的现成方案放主页置顶了，懒得折腾的直接去主页看\n#Claude #AI工具';
 assert.equal(validatePromoDraft(cleanBait,{dna:dnaWithBait}).ok,true);
 // Any buttonclaude.com or buttonclaude .com link is rejected!
 assert.equal(validatePromoDraft(cleanBait.replace('直接去主页看','看 buttonclaude .com'),{dna:dnaWithBait}).ok,false);
 assert.equal(validatePromoDraft(cleanBait.replace('直接去主页看','看 https://buttonclaude.com'),{dna:dnaWithBait}).ok,false);
 // 50% pure viral post keeps real technical domains like scamalytics.com & claude.ai!
 const cleanPure='Opus 5.5 再强，Claude 号一被封也白搭。\n以前改节点折腾一整晚还是掉线，后来拿去 scamalytics.com 一查才发现全是高危机房段，还漏了 claude.ai 后台风控域名。\n把机房节点换成独享住宅线路后，才算彻底稳下来。\n#Claude #AI工具';
 assert.equal(validatePromoDraft(cleanPure,{dna:dnaPure}).ok,true);
 assert.equal(validatePromoDraft(cleanPure,{dna:dnaWithBait}).ok,false);
 // Ad cliché & AI slop & stale source dates rejected
 assert.equal(validatePromoDraft('这两天有人问我 Claude 怎么配网络。\n地址固定，出口自己用。\n去我主页置顶看。',{dna:dnaWithBait}).ok,false);
 assert.equal(validatePromoDraft(cleanBait+'——真正的解决方案！',{dna:dnaWithBait}).ok,false);
 assert.equal(validatePromoDraft('Claude 分流清单，11 月 22 日更新！\n'+cleanBait,{dna:dnaWithBait}).ok,false);
 // Compliance redline
 assert.equal(validatePromoDraft('Opus 5.5 再强也要稳。\n保证不封号，100%不封号，去主页置顶看。',{dna:dnaWithBait}).ok,false);
 // 14-day near duplicate
 assert.equal(validatePromoDraft(cleanBait,{dna:dnaWithBait,recentTexts:[cleanBait]}).ok,false);
});

test('Multi-Armed Bandit boosts >=1.5x winners, eliminates 2 consecutive <0.5x patterns, and surfaces 21d top-10% recycles',()=>{
 const now=Date.parse('2026-12-30T00:00:00Z');
 const d=days=>new Date(now-days*86400000).toISOString();
 const items=[
  {id:'p1',workflowId:'promo',kind:'post',status:'sent',sentAt:d(25),promoPattern:'pain-story',text:'爆款故事',views:5000},
  {id:'p2',workflowId:'promo',kind:'post',status:'sent',sentAt:d(10),promoPattern:'pain-story',text:'爆款故事2',views:4000},
  {id:'p3',workflowId:'promo',kind:'post',status:'sent',sentAt:d(8),promoPattern:'setup-shortcut',text:'普通帖',views:1000},
  {id:'p4',workflowId:'promo',kind:'post',status:'sent',sentAt:d(6),promoPattern:'setup-shortcut',text:'普通帖2',views:1000},
  {id:'p5',workflowId:'promo',kind:'post',status:'sent',sentAt:d(4),promoPattern:'dev-workflow',text:'差帖1',views:200},
  {id:'p6',workflowId:'promo',kind:'post',status:'sent',sentAt:d(2),promoPattern:'dev-workflow',text:'差帖2',views:150},
 ];
 const bandit=promoBanditState(items,[],now);
 assert.equal(bandit.weights['pain-story'],3);
 assert.equal(bandit.weights['dev-workflow'],0);
 assert.equal(bandit.recycleCandidates.length,1);
 assert.equal(bandit.recycleCandidates[0].id,'p1');
 const digest=weeklyPromoDigest(items,[],now);
 assert.equal(digest.lines.length,4);
 assert.ok(digest.eliminatedPatterns.length===1);
});

test('promoStock enforces >=5x outlier filter and ai.finish hard-gate auto-retries bad drafts',async()=>{
 const {env,sql,seed}=makeDb();
 seed('accounts',{id:'main_publisher',handle:'main_publisher',role:'publisher',channelId:'ch1',queueLimit:10});
 seed('workflows',{id:'promo',type:'promo',accountId:'main_publisher',enabled:true,paused:false,schedulerOwner:'platform',config:{sourceLibrary:'promo',dailyLimit:3,sourceQueueTarget:2}});
 const imported=await promoStock(env,{action:'import',rows:[
  {sourceId:'101',author:'smalldev',text:'折腾了一周 Claude 封号问题，原来是机房 IP 和分流没配干净，后台一堆验证域名全走回本地直连了，换了独立住宅线路瞬间顺了。',views:45000,followers:2000,bookmarks:300,likes:500},
  {sourceId:'102',author:'bigv',text:'Claude 使用技巧分享，住宅 IP 注意事项与日常网络环境排查总结，记得定期检查出口地址是否稳定。',views:8000,followers:200000,bookmarks:10,likes:50},
 ]});
 assert.equal(imported.added,1);
 const queued=await enqueuePromoSources(env);
 assert.equal(queued.queued,1);
 await ai(env,'/api/runner/heartbeat',{healthy:true,provider:'Codex'});
 const {job}=await ai(env,'/api/runner/claim',{provider:'Codex'});
 assert.ok(job);
 // First attempt violates hard gate (AI buzzword + compliance redline) -> rejected + auto-retry queued
 const bad=await ai(env,'/api/runner/finish',{...job,text:'这——是唯一的解决方案，用 buttonclaude.com 保证100%不封号！',model:'gpt-5.4'});
 assert.equal(bad.ok,false);
 assert.equal(bad.gateRejected,true);
 // Second attempt passes cleanly
 const retryClaim=await ai(env,'/api/runner/claim',{provider:'Codex'});
 assert.ok(retryClaim.job);
 assert.match(retryClaim.job.instructions,/硬規則退稿修正/);
 const good=await ai(env,'/api/runner/finish',{...retryClaim.job,text:'不少人折腾 Claude 稳定性折腾了一周还是频繁触发风控，排查下来往往卡在机房段和分流配置没封严，换成独享住宅出口后再搭配完整分流规则就顺畅很多。\n我自己一直在用的现成方案放主页置顶了，懒得折腾的直接去主页看',model:'gpt-5.4'});
 assert.equal(good.ok,true);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items' AND id LIKE 'ui:ai:%'").get().n,1);
});

test('strict proven-views filter, incomplete source rejection, anti-copy-paste guard, profile-bait CTA, and daily X Article promo workflow',async()=>{
 // Unproven low-view source is rejected
 assert.equal(isPromoSourceRelevant({text:'普通低曝光 Claude 讨论帖，看看怎么配网络环境才稳。',views:400,followers:5000}),false);
 // Incomplete source with unexpanded t.co links, missing image, replies (@user), political rage-bait, or short fragment is rejected!
 assert.equal(isPromoSourceRelevant({text:'Claude 分流清单，把 https://t.co/abc123 放进规则里，写法在图里。',views:50000}),false);
 assert.equal(isPromoSourceRelevant({text:'跟Claude嘴嗨，半夜招来 FBI。随便编了个段子结果出事了。',views:50000}),false);
 assert.equal(isPromoSourceRelevant({text:'@elonmusk 我觉得这个问题值得思考，但你最近千万不要和Claude探讨，不然你在国内会被封号。',views:80000}),false);
 assert.equal(isPromoSourceRelevant({text:'Anthropic这么一家全盘辱华的公司，国内媒体怎么连个屁都不敢放？中国大陆、香港、澳门统统不支持。',views:90000}),false);
 // Proven high-view complete standalone source passes
 assert.equal(isPromoSourceRelevant({text:'身边朋友前后被封了 15 个 Claude 号之后，总结出最容易踩坑的三个网络环境问题，包括后台域名漏流、终端不走代理和自动切节点。',views:42000}),true);
 const src='前后被封了 15 个 Claude 号之后，我才发现八成是机房节点和分流规则漏了流量，导致一半走本地一半走代理。';
 const dna=extractStructuralDNA({text:src,views:42000},0,{includeLink:true});
 // External brand link rejected
 assert.equal(validatePromoDraft('很多人在 Claude 上连续翻车，八成是机房节点和分流规则没配严导致流量泄露。\n直接看 buttonclaude .com',{dna,sourceText:src}).ok,false);
 // Near-verbatim copy-paste of source (>0.62 similarity) -> REJECTED to prevent X plagiarism/duplicate bans!
 assert.equal(validatePromoDraft('身边朋友前后被封了 15 个 Claude 号之后，才发现八成是机房节点和分流规则漏了流量，导致一半走本地一半走代理。\n直接去我主页置顶看现成方案就行',{dna,sourceText:src}).ok,false);
 // AI-invented off-topic text -> rejected by fidelity gate
 assert.equal(validatePromoDraft('今天天气不错，喝了杯美式咖啡心情很好，准备出门散步晒晒太阳。\n现成方案放主页置顶了，直接去主页看',{dna,sourceText:src}).ok,false);
 // Freshly re-expressed rewrite preserving real value + profile-pinned bait (third-person perspective!) -> passes
 const clean='身边不少重度用 Claude 的朋友连续翻车，拆开日志一看，根源大多栽在廉价机房节点上，再加上代理分流没封严，一半请求直接顺着本地网络溜出去了。\n懒得自己一步步踩坑配环境的，直接去我主页置顶看现成方案就行';
 assert.equal(validatePromoDraft(clean,{dna,sourceText:src}).ok,true);
 // Daily X Article promo workflow
 const articleUrl='https://x.com/main_publisher/article/1234567890';
 const aDna=extractArticlePromoDNA({text:src,views:42000},{url:articleUrl,title:'Claude 防封完整排查指南',summary:'三個最容易被忽略的網路漏洞'},0);
 const aGood=`身边朋友前后折腾了一堆 Claude 号，最后才发现八成不是账号问题，真正坑人的其实是三个最容易漏掉的网络设置。\n完整排查清单和实操写在这篇长文里：${articleUrl}`;
 assert.equal(validatePromoDraft(aGood,{dna:aDna}).ok,true);
 assert.equal(validatePromoDraft('没有附长文链接的普通推文\n随便写两行\n结束',{dna:aDna}).ok,false);
 // 5-archetype routing & third-party brand hygiene & zero-ban persona lock
 assert.ok(['stack-combo','self-check-diagnostic','casual-shortcut'].includes(dna.archetypeId));
 const noLinkDna=extractStructuralDNA({text:src,views:42000},1,{includeLink:false});
 assert.ok(['irony-pain-story','tool-checklist'].includes(noLinkDna.archetypeId));
 assert.equal(validatePromoDraft('不少人用 Claude 翻车都是因为机房节点和分流漏了流量，还有人去试了 claudeyes。\n直接去我主页置顶看',{dna,sourceText:src}).ok,false);
 // First-person ban claims contradict @main_publisher's "零封號老手" profile -> rejected!
 assert.equal(validatePromoDraft('我前后被封了 15 个 Claude 号，拆开日志一看大多栽在廉价机房节点和分流没封严上。\n直接去我主页置顶看现成方案就行',{dna,sourceText:src}).ok,false);
 assert.equal(validatePromoDraft('我的 Claude 号刚被封了，查了一下大多是廉价机房节点和分流规则漏了流量。\n直接去我主页置顶看现成方案就行',{dna,sourceText:src}).ok,false);
 // Third-person freshly reworded perspective passes cleanly!
 assert.equal(validatePromoDraft('身边不少用 Claude 的朋友连续翻车，拆开日志一看大多栽在廉价机房节点和分流没封严上，流量悄悄走回了本地。\n直接去我主页置顶看现成方案就行',{dna,sourceText:src}).ok,true);
 // AI Editorial SKIP authority: Gemini can reject bad sources cleanly without creating an item or retrying
 const {env,sql,seed}=makeDb();
 seed('accounts',{id:'main_publisher',handle:'main_publisher',role:'publisher',channelId:'ch1',queueLimit:10});
 seed('workflows',{id:'promo',type:'promo',accountId:'main_publisher',enabled:true,paused:false,schedulerOwner:'platform',config:{sourceLibrary:'promo',dailyLimit:5,sourceQueueTarget:2}});
 await promoStock(env,{action:'import',rows:[{sourceId:'999',author:'weirduser',text:'测试一条高流量但上下文奇怪的 Claude 讨论贴，包含足够多的字数以便通过基础入库检查，然后由 AI 主编自己判断是否输出 SKIP 跳过。',views:45000,followers:2000,bookmarks:100,likes:200}]});
 await enqueuePromoSources(env);
 await ai(env,'/api/runner/heartbeat',{healthy:true,provider:'Gemini'});
 const claimed=await ai(env,'/api/runner/claim',{provider:'Gemini'});
 assert.ok(claimed.job);
 const skipped=await ai(env,'/api/runner/finish',{...claimed.job,text:'SKIP: 來源缺乏上下文，發在主頁會很奇怪',model:'gemini-4-neon-medium'});
 assert.equal(skipped.ok,true);
 assert.equal(skipped.skipped,true);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items' AND id LIKE 'ui:ai:%'").get().n,0);
 assert.equal(sql.prepare("SELECT count(*) n FROM ai_jobs WHERE state='waiting'").get().n,0);
});
