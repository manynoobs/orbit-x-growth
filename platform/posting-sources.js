import {readCollection} from './ops.js';
import {draft} from './ai.js';
import {publicationEnabled} from './queue-planner.js';
import {isFriendshipPost,hasSocialViews} from './social-stock.js';
import {readFeedbackState} from './feedback.js';
import {MIN_ARTICLE_HOOK_VIEWS,isPromoSourceRelevant,scoreOutlierSource,classifyPromoPattern,extractStructuralDNA,extractArticlePromoDNA,promoBanditState} from './promo-engine.js';
const active=new Set(['ready','waiting','scheduled','sending','dispatching','unknown']);
const uncertain=new Set(['sending','dispatching','unknown']);
function countsAsStock(item,now){
 if(!active.has(item.status)||!item.text?.trim())return false;
 if(!uncertain.has(item.status))return true;
 const updated=Date.parse(item.dispatchAt||item.updatedAt||item.createdAt);
 return updated<=now&&updated>now-15*60000;
}
const rootId=url=>String(url||'').match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[A-Za-z0-9_]+\/status\/(\d+)(?:[/?#]|$)/)?.[1];
const bodyKey=text=>String(text||'').normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+|[#＃][\p{L}\p{N}_]+/gu,'').replace(/[^\p{L}\p{N}]+/gu,'');
const sourceKeys=(url,text)=>[rootId(url)&&'id:'+rootId(url),bodyKey(text)&&'body:'+bodyKey(text)].filter(Boolean);
const norm=s=>String(s||'').replace(/^@/,'').toLowerCase();
const CORE_TAGS=new Set(['蓝v互关','蓝v交友','蓝v新人','浇朋友','互关','互粉','蓝v互粉','蓝v活人','出摊','交朋友','扩列','蓝v','活人互关','蓝v抱团','互关互赞']);
const TIME_BOUND=/星期[一二三四五六日天]|周[一二三四五六日]|禮拜[一二三四五六日天]|礼拜[一二三四五六日天]|今晚|昨晚|明晚|晚安|出晚[摊攤]|出夜[摊攤]|夜宵[摊攤]|半夜|凌晨/u;
const HOOK_SIGNAL=/[?？]|留言|评[论論]|報到|报到|打[个個]招呼|认[识識]一下|交[个個]朋友|出[摊攤]|活人|坐[坐下]|聊[聊两兩]/u;
const NEW_BLUE_V_SIGNAL=/[蓝藍]\s*v\s*新人|新人[报報]到|刚[开開]通|剛開通|第一天|刚[买買][蓝藍]|剛買藍|刚[拿上][到车車]|剛[拿上][到車]|新[号號]|冲[5千百五]00|衝[5千百五]00|[蓝藍][标標]/iu;

export function scoreSocialSource(source,now=Date.now(),opts={}){
 const views=Math.max(0,Number(source?.views)||0);
 const replies=Math.max(0,Number(source?.replies)||0);
 const likes=Math.max(0,Number(source?.likes)||0);
 const reposts=Math.max(0,Number(source?.reposts)||0);
 const text=String(source?.text||'');
 const body=text.replace(/https?:\/\/\S+|[#＃][\p{L}\p{N}_]+/gu,'').trim();
 // Reach & reply-weighted engagement density (replies weigh highest for X distribution).
 let score=Math.log1p(views)*2.2;
 const engagement=(replies*5+reposts*2.5+likes*1.2)/Math.sqrt(Math.max(views,100));
 score+=Math.min(18,engagement*1.4);
 // Reward airy low-density layout and natural conversation triggers.
 const lines=body.split(/\n+/).map(l=>l.trim()).filter(Boolean);
 if(/\n\s*\n/.test(body)||lines.length>=3)score+=1.8;
 if(HOOK_SIGNAL.test(body))score+=1.5;
 if(body.length>=25&&body.length<=180)score+=1.0;
 else if(body.length>360&&!/\n\s*\n/.test(body))score-=2.5;
 // Penalize hardcoded weekday/late-night posts that break when scheduled in daytime slots.
 if(TIME_BOUND.test(body))score-=4.0;
 // Explosive Day-1 New Blue-V Launch Boost: strongly prioritize proven "藍V新人/第一天" originals.
 if(opts?.launchBoost==='new-blue-v-day1'){
  if(NEW_BLUE_V_SIGNAL.test(text))score+=12.0;
  if(/互[关關]|回[关關]|打[个個]招呼|交[个個]朋友/u.test(body))score+=3.0;
 }
 // Freshness boost for recently posted viral originals.
 const posted=Date.parse(source?.postedAt||'');
 if(Number.isFinite(posted)&&posted<=now){
  const ageHours=(now-posted)/3600000;
  if(ageHours<=48)score+=3.5;
  else if(ageHours<=168)score+=2.0;
  else if(ageHours<=720)score+=0.8;
 }
 return Math.round(score*1000)/1000;
}

function rankTags(sources){
 const counts=new Map(),canonical=new Map();
 for(const s of sources){
  const seen=new Set();
  for(const m of String(s.text||'').matchAll(/#([\p{L}\p{N}_]+)/gu)){
   const tag=m[1],lower=tag.toLowerCase();
   if(seen.has(lower)||tag.length>18)continue;
   seen.add(lower);
   if(!canonical.has(lower))canonical.set(lower,tag);
   counts.set(lower,(counts.get(lower)||0)+1);
  }
 }
 return [...counts.entries()]
  .sort((a,b)=>((CORE_TAGS.has(b[0])?1000:0)+b[1])-((CORE_TAGS.has(a[0])?1000:0)+a[1])||a[0].localeCompare(b[0]))
  .slice(0,30)
  .map(([lower])=>canonical.get(lower));
}
// Only workflows explicitly choosing the shared social corpus receive drafts.
// Source ownership stays shared; every inventory row and AI job is account scoped.
export async function enqueuePostingSources(env){
 const token=crypto.randomUUID(),now=Date.now();
 const lock=await env.DB.prepare("INSERT INTO private_settings(name,value) VALUES('posting-source-refill',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE json_extract(private_settings.value,'$.until')<?").bind(JSON.stringify({token,until:now+300000}),now).run();
 if(lock.meta?.changes!==1)return {queued:0,reason:'refill-busy'};
 try{return await refill(env);}finally{await env.DB.prepare("DELETE FROM private_settings WHERE name='posting-source-refill' AND json_extract(value,'$.token')=?").bind(token).run();}
}
async function refill(env){
 const [items,workflows,accounts,jobs]=await Promise.all([
  readCollection(env,'items'),readCollection(env,'workflows'),readCollection(env,'accounts'),
  env.DB.prepare("SELECT item_id,state,json_extract(payload,'$.item.accountId') accountId,json_extract(payload,'$.item.workflowId') workflowId FROM ai_jobs WHERE state IN ('waiting','running')").all()
 ]);
 const plans=[],now=Date.now();
 for(const workflow of workflows){
  const account=accounts.find(a=>a.id===workflow.accountId);
  if(workflow.config?.sourceLibrary!=='social'||!publicationEnabled(workflow,account))continue;
  const target=Math.min(30,Math.max(1,Number(workflow.config.sourceQueueTarget)||account.queueLimit||10));
  const stock=items.filter(i=>i.accountId===account.id&&i.workflowId===workflow.id&&i.kind==='post'&&countsAsStock(i,now)).length+(jobs.results||[]).filter(j=>j.accountId===account.id&&j.workflowId===workflow.id).length;
  if(stock<target)plans.push({workflow,account,needed:target-stock});
 }
 if(!plans.length)return {queued:0};
 // Full source provenance is needed only when inventory actually needs refilling.
 const [library,provenance]=await Promise.all([
  env.DB.prepare("SELECT data FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social' ORDER BY COALESCE(json_extract(data,'$.capturedAt'),'') DESC,id").all(),
  env.DB.prepare("SELECT json_extract(payload,'$.item.sourceUrl') sourceUrl,json_extract(payload,'$.input.source') sourceText FROM ai_jobs").all()
 ]);
 const sources=(library.results||[]).map(r=>JSON.parse(r.data))
  .filter(s=>hasSocialViews(s)&&isFriendshipPost(s.text)&&rootId(s.url)&&!s.excluded&&!s.withdrawn&&!['rejected','excluded'].includes(s.status))
  .map(s=>({source:s,score:scoreSocialSource(s,now)}))
  .sort((a,b)=>b.score-a.score||String(b.source.capturedAt||'').localeCompare(String(a.source.capturedAt||''))||String(a.source.id).localeCompare(String(b.source.id)))
  .map(entry=>entry.source);
 const tags=rankTags(sources);
 const blocked=new Set([
  ...items.filter(i=>i.kind==='post'&&(i.text?.trim()||i.excluded||i.withdrawn)).flatMap(i=>sourceKeys(i.sourceUrl,i.sourceText)),
  ...(provenance.results||[]).flatMap(j=>sourceKeys(j.sourceUrl,j.sourceText))
 ]);
 const reserved=new Map();
 for(const item of items.filter(i=>i.sourceLibraryId&&!i.text?.trim()))for(const key of sourceKeys(item.sourceUrl,item.sourceText)){
  if(!reserved.has(key))reserved.set(key,new Set());reserved.get(key).add(item.id);
 }
 let queued=0;
 for(const plan of plans){
  const {workflow,account}=plan;let {needed}=plan;
  const launchCfg=workflow.config?.launchBoost;
  const launchTotal=launchCfg?.enabled?Math.min(30,Math.max(1,Number(launchCfg.totalPosts)||15)):0;
  let existingCount=launchTotal?items.filter(i=>i.accountId===account.id&&i.workflowId===workflow.id&&i.kind==='post'&&!i.excluded&&!i.withdrawn).length+(jobs.results||[]).filter(j=>j.accountId===account.id&&j.workflowId===workflow.id).length:0;
  const launchOpts=launchTotal&&existingCount<launchTotal?{launchBoost:launchCfg.theme||'new-blue-v-day1'}:{};
  const usedAuthors=new Set();
  const eligible=sources.filter(source=>{
   const sourceId=rootId(source.url),id='source:'+account.id+':'+workflow.id+':'+sourceId,keys=sourceKeys(source.url,source.text);
   return !keys.some(k=>blocked.has(k)||[...(reserved.get(k)||[])].some(owner=>owner!==id))&&norm(source.author)!==norm(account.handle||account.id);
  }).sort((a,b)=>scoreSocialSource(b,now,launchOpts)-scoreSocialSource(a,now,launchOpts)||String(b.capturedAt||'').localeCompare(String(a.capturedAt||''))||String(a.id).localeCompare(String(b.id)));
  while(needed&&queued<2&&eligible.length){
   // Prefer an author not yet picked in this batch when scores are close; fall back cleanly if all share one author.
   const inLaunch=launchTotal>0&&existingCount<launchTotal;
   const stepOpts=inLaunch?launchOpts:{};
   const topScore=scoreSocialSource(eligible[0],now,stepOpts);
   let pickIndex=eligible.findIndex(s=>!usedAuthors.has(norm(s.author))&&scoreSocialSource(s,now,stepOpts)>=topScore-3);
   if(pickIndex<0)pickIndex=0;
   const [source]=eligible.splice(pickIndex,1);
   const sourceId=rootId(source.url);
   const id='source:'+account.id+':'+workflow.id+':'+sourceId,keys=sourceKeys(source.url,source.text);
   if(keys.some(k=>blocked.has(k)||[...(reserved.get(k)||[])].some(owner=>owner!==id)))continue;
   const launchFields=inLaunch?{launchPostNumber:existingCount+1,launchTheme:launchCfg.theme||'new-blue-v-day1'}:{};
   const item={id,accountId:account.id,workflowId:workflow.id,kind:'post',status:'review',text:'',schedulerOwner:'platform',sourceText:source.text,sourceUrl:source.url,sourceLibraryId:source.id,sourceViews:source.views,sourceScore:scoreSocialSource(source,now,stepOpts),sourceTags:tags,...launchFields,
    evidence:[{source:'social-library',id:sourceId,libraryId:source.id,body:source.text,url:source.url}],createdAt:new Date().toISOString()};
   await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(id,JSON.stringify(item)).run();
   // A previous attempt (including failure) is never silently redrafted.
   await draft(env,{itemId:id,automatic:true});
   for(const key of keys)blocked.add(key);
   if(source.author)usedAuthors.add(norm(source.author));
   if(inLaunch)existingCount++;
   needed--;queued++;
  }
 }
 return {queued};
}

// Separate Outlier-driven organic ButtonClaude promo refill (strictly isolated from social corpus).
export async function enqueuePromoSources(env){
 const token=crypto.randomUUID(),now=Date.now();
 const lock=await env.DB.prepare("INSERT INTO private_settings(name,value) VALUES('promo-source-refill',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE json_extract(private_settings.value,'$.until')<?").bind(JSON.stringify({token,until:now+300000}),now).run();
 if(lock.meta?.changes!==1)return {queued:0,reason:'promo-refill-busy'};
 try{return await refillPromo(env,now);}finally{await env.DB.prepare("DELETE FROM private_settings WHERE name='promo-source-refill' AND json_extract(value,'$.token')=?").bind(token).run();}
}

async function refillPromo(env,now){
 const [items,workflows,accounts,jobs]=await Promise.all([
  readCollection(env,'items'),readCollection(env,'workflows'),readCollection(env,'accounts'),
  env.DB.prepare("SELECT item_id,state,json_extract(payload,'$.item.accountId') accountId,json_extract(payload,'$.item.workflowId') workflowId FROM ai_jobs WHERE state IN ('waiting','running')").all()
 ]);
 const plans=[];
 for(const workflow of workflows){
  const account=accounts.find(a=>a.id===workflow.accountId);
  const wtype=workflow.type||workflow.id;
  if(!['promo','promo-article'].includes(wtype)||!publicationEnabled(workflow,account))continue;
  if(wtype==='promo'&&workflow.config?.sourceLibrary!=='promo')continue;
  if(wtype==='promo-article'){
   const articles=Array.isArray(workflow.config?.articles)?workflow.config.articles.filter(a=>a&&typeof a.url==='string'&&/^https:\/\/(?:x\.com|twitter\.com)\//i.test(a.url.trim())):[];
   if(!articles.length)continue;
  }
  const target=Math.min(12,Math.max(1,Number(workflow.config?.sourceQueueTarget)||(wtype==='promo-article'?2:6)));
  const stock=items.filter(i=>i.accountId===account.id&&i.workflowId===workflow.id&&i.kind==='post'&&countsAsStock(i,now)).length+(jobs.results||[]).filter(j=>j.accountId===account.id&&j.workflowId===workflow.id).length;
  if(stock<target)plans.push({workflow,account,wtype,needed:target-stock});
 }
 if(!plans.length)return {queued:0};
 const [library,provenance,feedback]=await Promise.all([
  env.DB.prepare("SELECT data FROM objects WHERE kind='library' AND json_extract(data,'$.library') IN ('promo-outliers','workbench','engine')").all(),
  env.DB.prepare("SELECT json_extract(payload,'$.item.sourceUrl') sourceUrl,json_extract(payload,'$.input.source') sourceText FROM ai_jobs WHERE id LIKE 'auto:promo-source:%'").all(),
  readFeedbackState(env,items,{now})
 ]);
 const bandit=promoBanditState(items,feedback.observations,now);
 // Only block sources actually sent/queued or actively attempted by the Outlier promo engine
 // (never let old legacy unapproved review stubs lock out 500K-2.1M view proven viral workbench hits).
 const blocked=new Set([
  ...items.filter(i=>['promo','promo-article'].includes(i.workflowId)&&i.kind==='post'&&(['sent','published','scheduled','waiting','ready','sending','dispatching'].includes(i.status)||i.id.startsWith('promo-source:'))).flatMap(i=>sourceKeys(i.sourceUrl,i.sourceText)),
  ...(provenance.results||[]).flatMap(j=>sourceKeys(j.sourceUrl,j.sourceText))
 ]);
 // Rank relevant Outliers by proven traffic + Outlier Score * Multi-Armed Bandit weight (eliminated patterns get weight 0).
 const candidates=(library.results||[]).map(r=>JSON.parse(r.data))
  .filter(isPromoSourceRelevant)
  .map(source=>{
   const patternId=source.patternId||classifyPromoPattern(source.text);
   const weight=bandit.weights[patternId]??1;
   const base=scoreOutlierSource(source,now);
   return {source,patternId,weight,score:weight<=0?-1:base*weight};
  })
  .filter(e=>e.score>0)
  .sort((a,b)=>b.score-a.score||String(b.source.capturedAt||'').localeCompare(String(a.source.capturedAt||''))||String(a.source.id).localeCompare(String(b.source.id)));
 const recentPromoCount=items.filter(i=>i.workflowId==='promo'&&i.kind==='post'&&i.id.startsWith('ui:ai:auto:promo-source:')&&Date.parse(i.createdAt||0)>=now-14*86400000).length;
 let queued=0,angleCounter=recentPromoCount;
 for(const plan of plans){
  const {workflow,account,wtype}=plan;let {needed}=plan;
  if(wtype==='promo-article'){
   const articles=(workflow.config?.articles||[]).filter(a=>a&&typeof a.url==='string'&&/^https:\/\/(?:x\.com|twitter\.com)\//i.test(a.url.trim()));
   const existingArticleCount=items.filter(i=>i.workflowId===workflow.id&&i.kind==='post').length;
   const hookPool=candidates.filter(e=>Number(e.source?.views||0)>=MIN_ARTICLE_HOOK_VIEWS);
   const pool=hookPool.length?hookPool:candidates;
   const usedAuthors=new Set();
   let idx=existingArticleCount;
   for(const entry of pool){
    if(!needed||queued>=3)break;
    const {source,patternId}=entry;
    const keys=sourceKeys(source.url,source.text);
    if(keys.some(k=>blocked.has(k))||norm(source.author)===norm(account.handle||account.id))continue;
    if(source.author&&usedAuthors.has(norm(source.author)))continue;
    const article=articles[idx%articles.length];
    const sid=rootId(source.url)||String(source.id).replace(/[^a-zA-Z0-9_-]/g,'');
    const id=`promo-source:${account.id}:${workflow.id}:${sid}`;
    if(items.some(i=>i.id===id))continue;
    const dna=extractArticlePromoDNA({...source,patternId},article,idx++);
    const item={id,accountId:account.id,workflowId:workflow.id,kind:'post',status:'review',text:'',schedulerOwner:'platform',
     sourceText:source.text,sourceUrl:source.url||null,sourceLibraryId:source.id,sourceViews:source.views||null,
     outlierScore:dna.outlierScore,promoPattern:patternId,promoDna:dna,articleUrl:article.url,
     evidence:[{source:'promo-article-hook',id:sid,libraryId:source.id,body:source.text,url:source.url||null}],createdAt:new Date(now).toISOString()};
    await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(id,JSON.stringify(item)).run();
    await draft(env,{itemId:id,automatic:true});
    for(const key of keys)blocked.add(key);
    if(source.author)usedAuthors.add(norm(source.author));
    needed--;queued++;
   }
   continue;
  }
  // First check 21-day top-10% evergreen recycle winners if not recycled in the last 21 days.
  for(const winner of bandit.recycleCandidates){
   if(!needed||queued>=2)break;
   const recycleId=`promo-source:${account.id}:${workflow.id}:recycle:${winner.id.replace(/[^a-zA-Z0-9_-]/g,'').slice(-18)}:${Math.floor(now/(21*86400000))}`;
   if(items.some(i=>i.id===recycleId))continue;
   const slotIdx=angleCounter++;
   const dna=extractStructuralDNA({text:winner.sourceText||winner.text,patternId:winner.patternId},slotIdx,{includeLink:slotIdx%2===0});
   const item={id:recycleId,accountId:account.id,workflowId:workflow.id,kind:'post',status:'review',text:'',schedulerOwner:'platform',
    sourceText:winner.sourceText||winner.text,sourceUrl:winner.sourceUrl||null,sourceLibraryId:winner.sourceLibraryId||null,
    promoPattern:dna.patternId,promoDna:dna,promoRecycledFrom:winner.id,
    evidence:[{source:'promo-recycle',id:winner.id,body:winner.sourceText||winner.text,url:winner.sourceUrl||null}],createdAt:new Date(now).toISOString()};
   await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(recycleId,JSON.stringify(item)).run();
   await draft(env,{itemId:recycleId,automatic:true});
   needed--;queued++;
  }
  const usedAuthors=new Set();
  for(const entry of candidates){
   if(!needed||queued>=2)break;
   const {source,patternId}=entry;
   const keys=sourceKeys(source.url,source.text);
   if(keys.some(k=>blocked.has(k))||norm(source.author)===norm(account.handle||account.id))continue;
   if(source.author&&usedAuthors.has(norm(source.author)))continue;
   const sid=rootId(source.url)||String(source.id).replace(/[^a-zA-Z0-9_-]/g,'');
   const id=`promo-source:${account.id}:${workflow.id}:${sid}`;
   if(items.some(i=>i.id===id))continue;
   const slotIdx=angleCounter++;
   const dna=extractStructuralDNA({...source,patternId},slotIdx,{includeLink:slotIdx%2===0});
   const item={id,accountId:account.id,workflowId:workflow.id,kind:'post',status:'review',text:'',schedulerOwner:'platform',
    sourceText:source.text,sourceUrl:source.url||null,sourceLibraryId:source.id,sourceViews:source.views||null,
    outlierScore:dna.outlierScore,promoPattern:patternId,promoDna:dna,
    evidence:[{source:'promo-outlier',id:sid,libraryId:source.id,body:source.text,url:source.url||null}],createdAt:new Date(now).toISOString()};
   await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(id,JSON.stringify(item)).run();
   await draft(env,{itemId:id,automatic:true});
   for(const key of keys)blocked.add(key);
   if(source.author)usedAuthors.add(norm(source.author));
   needed--;queued++;
  }
 }
 return {queued};
}
