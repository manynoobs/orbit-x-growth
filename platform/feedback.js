// Read-only provider feedback. Docs: https://developers.buffer.com/guides/post-metrics.md
// Personal keys require insightsRead; metricsUpdatedAt is daily network ingestion, not fetch time.
// Raw API uses metrics fields (MCP calls this includeMetrics); never substitute likes/video views.
import {scopedBuffer} from './buffer-links.js';
const HOUR=3600000, MIN_AGE=12*HOUR, MAX_AGE=18*HOUR, LOOKBACK=28*24*HOUR;
const time=v=>Date.parse(v)||0;
const iso=v=>new Date(v).toISOString();
const error=message=>{throw Object.assign(Error(message),{status:400});};
const scope=(r,o)=>r.accountId===o.accountId&&r.workflowId===o.workflowId;
const providerId=i=>i.bufferPostId||i.publishedId||(i.id?.startsWith('buffer:')?i.id.slice(7):null);
export const FEEDBACK_POLICY={minAgeHours:12,maxAgeHours:18,minSamples:4,minTotalSamples:12,minGain:10,highWeight:2,lowWeight:0.5,maxCandidates:2000,maxGeneration:3,maxFamilyVariants:6,variantsPerParent:2};
const resolvePolicy=opts=>opts?.policy&&typeof opts.policy==='object'?{...FEEDBACK_POLICY,...opts.policy}:FEEDBACK_POLICY;
export const FEEDBACK_QUERY='id channelId sentAt metrics{type name value unit} metricsUpdatedAt';
const clean=text=>String(text||'').replace(/^\s*[关關]必回\s*$/gm,'').replace(/#[^\s]+/g,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function grams(text){const t=clean(text);return new Set(t.length<3?[t]:Array.from({length:t.length-2},(_,i)=>t.slice(i,i+3)));}
export function nearDuplicate(a,b){const x=clean(a),y=clean(b);if(!x||!y)return false;if(x===y)return true;const A=grams(a),B=grams(b);let overlap=0;for(const g of A)if(B.has(g))overlap++;return overlap/Math.max(1,Math.min(A.size,B.size))>=0.8;}
function groupBy(rows,key){
 const groups=new Map();
 for(const row of rows){const id=key(row);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(row);}
 return groups;
}
function samples(items,observations,opts,minAge=MIN_AGE,maxAge=MAX_AGE){
 const now=opts.now??Date.now(), map=new Map(items.filter(i=>scope(i,opts)&&(!i.kind||i.kind==='post')).map(i=>[i.id,i])), best=new Map();
 for(const o of observations){const i=map.get(o.itemId);if(!i||!scope(o,opts)||!['buffer','x-public'].includes(o.source)||o.metric!=='impressions'||o.value===null||!Number.isSafeInteger(o.value)||o.value<0)continue;
  const at=time(o.measuredAt),published=time(i.sentAt||i.publishedAt),assigned=time(o.assignedAt),age=at-published;
  if(!published||!assigned||assigned>at||at>now||o.source==='buffer'&&(!time(o.fetchedAt)||at>time(o.fetchedAt))||published<now-LOOKBACK||age<minAge||age>maxAge)continue;
  // Prefer the observation closest to 12h. Never let repeated refreshes multiply samples.
  const previous=best.get(o.itemId);if(!previous||at<time(previous.measuredAt))best.set(o.itemId,{...o,rootId:i.feedbackRootId||i.id,generation:i.feedbackGeneration||0,ageHours:age/HOUR});
 }
 return [...best.values()];
}
export function feedbackSummary(items,observations,opts){
 const policy=resolvePolicy(opts);
 const matched=samples(items,observations,opts);
 const scoped=items.filter(i=>scope(i,opts)&&(!i.kind||i.kind==='post'));
 const groups=groupBy(scoped,i=>i.feedbackRootId||i.id);
 const sorted=[...matched].sort((a,b)=>a.value-b.value);
 const ranks=new Map(sorted.map((row,index)=>[row.itemId,index]));
 const byRoot=groupBy(sorted,row=>row.rootId);
 const families=[...groups].map(([rootId,members])=>{
  const root=members.find(i=>i.id===rootId)||members[0],rows=byRoot.get(rootId)||[];
  const peerCount=sorted.length-rows.length;
  // Upper median of the other families, skipping our own ranks in this sorted list.
  let rank=Math.floor(peerCount/2);
  for(const row of rows){if(ranks.get(row.itemId)>rank)break;rank++;}

  const generation=Math.max(0,...rows.map(r=>r.generation)),latest=rows.filter(r=>r.generation===generation);
  const baseline=Math.log1p(sorted[rank]?.value||0);
  const score=latest.length?latest.reduce((s,r)=>s+Math.log1p(r.value),0)/latest.length:null;
  const ready=matched.length>=policy.minTotalSamples&&peerCount>=policy.minSamples&&rows.length>0;
  const ratio=ready?Math.exp(score-baseline):null;
  const previous=rows.filter(r=>r.generation===generation-1);
  const previousScore=previous.length?previous.reduce((s,r)=>s+Math.log1p(r.value),0)/previous.length:null;
  const declining=ready&&generation>0&&previousScore!==null&&score<previousScore+Math.log(0.75);
  const gain=score===null?0:Math.expm1(score)-Math.expm1(baseline);
  const status=!ready?'insufficient':declining?'stopped':ratio>=1.5&&gain>=policy.minGain?'high':ratio<=0.67?'low':'observing';
  return {rootId,sourceText:root.text||'',sourceUrl:root.url||root.externalLink||null,variantCount:members.filter(i=>i.id!==rootId).length,missing:members.filter(i=>['sent','published'].includes(i.status)&&!rows.some(o=>o.itemId===i.id)).length,label:String(root.text||rootId).split(/\n/)[0].slice(0,60),samples:rows.length,latestImpressions:score==null?null:Math.round(Math.expm1(score)),ready,status,weight:status==='high'?policy.highWeight:['low','stopped'].includes(status)?policy.lowWeight:1,ratio,generation,score,zeroSamples:rows.filter(r=>r.value===0).length};
 });
 const published=items.filter(i=>scope(i,opts)&&(!i.kind||i.kind==='post')&&['sent','published'].includes(i.status)&&time(i.sentAt||i.publishedAt)>=(opts.now??Date.now())-LOOKBACK&&time(i.sentAt||i.publishedAt)<=(opts.now??Date.now()));
 const measured=new Set(matched.map(o=>o.itemId)),mature=published.filter(i=>(opts.now??Date.now())-time(i.sentAt||i.publishedAt)>=MIN_AGE),unmeasured=mature.filter(i=>!measured.has(i.id));
 const coverage={published:published.length,mature:mature.length,measured:matched.length,pending:unmeasured.filter(i=>(opts.now??Date.now())-time(i.sentAt||i.publishedAt)<=MAX_AGE).length,missed:unmeasured.filter(i=>(opts.now??Date.now())-time(i.sentAt||i.publishedAt)>MAX_AGE).length};
 return {accountId:opts.accountId,workflowId:opts.workflowId,metric:'impressions',sampleWindowHours:[12,18],historicalSampleCount:samples(items,observations,opts,24*HOUR,30*HOUR).length,sampleCount:matched.length,ready:matched.length>=policy.minTotalSamples,families,directions:[],coverage,missing:unmeasured.length,sources:[...new Set(matched.map(o=>o.source))],policy};
}
export function familyVariantPlan(items,observations,opts){
 const policy=resolvePolicy(opts);
 const summary=feedbackSummary(items,observations,opts),matched=samples(items,observations,opts),scoped=items.filter(i=>scope(i,opts)),plans=[];
 for(const family of [...summary.families].sort((a,b)=>(b.ratio||0)-(a.ratio||0)||a.rootId.localeCompare(b.rootId))){
  if(family.status!=='high'||family.generation>=policy.maxGeneration)continue;
  const members=scoped.filter(i=>(i.feedbackRootId||i.id)===family.rootId),variants=members.filter(i=>i.id!==family.rootId);
  // Finish measuring every generated sibling before starting another generation.
  if(variants.some(i=>!matched.some(o=>o.itemId===i.id)))continue;
  const parents=matched.filter(o=>o.rootId===family.rootId&&o.generation===family.generation).sort((a,b)=>b.value-a.value||a.itemId.localeCompare(b.itemId));
  const parent=parents[0];if(!parent)continue;
  const children=members.filter(i=>i.feedbackParentId===parent.itemId);
  const count=Math.min(policy.variantsPerParent-children.length,policy.maxFamilyVariants-variants.length);
  for(let n=0;n<count;n++)plans.push({rootId:family.rootId,parentId:parent.itemId,generation:family.generation+1,ordinal:Math.max(0,...children.map(i=>i.feedbackOrdinal||0),children.length)+n+1});
 }
 return plans;
}
export function selectFeedbackCandidates(candidates,observations,opts){
 const summary=feedbackSummary(opts.historyItems||candidates,observations,opts),count=Math.max(0,Math.min(100,Number(opts.count)||0));
 const eligible=candidates.filter(i=>scope(i,opts)&&['approved','waiting','ready'].includes(i.status)&&!providerId(i));
 const weights=new Map(summary.families.map(f=>[f.rootId,f.weight])),root=i=>i.feedbackRootId||i.id;
 const learned=summary.families.some(f=>f.ready&&f.weight!==1),selected=[],picked=new Map(),excluded=opts.excludeTexts||[];
 const groups=new Map();for(const i of eligible){const id=root(i);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(i);}
 const counts=new Map(),candidateIds=new Set(eligible.map(i=>i.id)),now=opts.now??Date.now();
 for(const i of opts.historyItems||[]){const at=time(i.allocatedAt||i.sentAt||i.dueAt);if(scope(i,opts)&&!candidateIds.has(i.id)&&['sent','published','scheduled','dispatching','sending','waiting'].includes(i.status)&&at>=now-24*HOUR&&at<=now)counts.set(root(i),(counts.get(root(i))||0)+1);}
 const order=new Map([...groups.keys()].map((id,n)=>[id,n]));
 while(selected.length<count&&groups.size){
  // Every family has positive weight; allocations carry across small refill calls.
  const id=learned?[...groups.keys()].sort((a,b)=>((counts.get(a)||0)+(picked.get(a)||0)+1)/(weights.get(a)||1)-((counts.get(b)||0)+(picked.get(b)||0)+1)/(weights.get(b)||1)||order.get(a)-order.get(b))[0]:root(eligible.find(i=>groups.get(root(i))?.includes(i)));
  const rows=groups.get(id),item=rows.shift();if(!rows.length)groups.delete(id);
  if([...excluded,...selected.map(i=>i.text)].some(t=>nearDuplicate(t,item.text)))continue;
  selected.push(item);picked.set(id,(picked.get(id)||0)+1);
 }
 return {items:selected,summary,allocation:Object.fromEntries(picked)};
}
async function scopedItems(env,opts){
 if(!opts.accountId||!opts.workflowId)error('需要 accountId 和 workflowId');
 const rows=await env.DB.prepare("SELECT data FROM (SELECT o.id,json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items') WHERE json_extract(data,'$.accountId')=? AND json_extract(data,'$.workflowId')=? ORDER BY coalesce(json_extract(data,'$.sentAt'),json_extract(data,'$.createdAt'),'') DESC,id LIMIT 2000").bind(opts.accountId,opts.workflowId).all();return rows.results.map(r=>JSON.parse(r.data));
}
const key=opts=>JSON.stringify([opts.accountId,opts.workflowId]);
async function load(env,kind,opts){const r=await env.DB.prepare('SELECT data FROM objects WHERE kind=? AND id=?').bind(kind,key(opts)).first();return r?JSON.parse(r.data):{};}
// Compare-and-swap retries merge against the newest row, never a stale source snapshot.
async function update(env,kind,opts,change){
 for(let attempt=0;attempt<8;attempt++){
  const row=await env.DB.prepare('SELECT data FROM objects WHERE kind=? AND id=?').bind(kind,key(opts)).first(),previous=row?.data??null;
  const value=change(previous?JSON.parse(previous):{}),data=JSON.stringify(value);
  if(data===previous)return value;
  const result=previous===null
   ?await env.DB.prepare('INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)').bind(kind,key(opts),data).run()
   :await env.DB.prepare('UPDATE objects SET data=? WHERE kind=? AND id=? AND data=?').bind(data,kind,key(opts),previous).run();
  if(result.meta?.changes===1)return value;
 }
 throw Error('feedback-write-contention');
}
async function enroll(env,items,opts){
 return update(env,'feedback_assignments',opts,existing=>{
  const assignments=Object.fromEntries(Object.entries(existing).map(([id,a])=>[id,{...a}]));
  for(const i of items)if(!assignments[i.id])assignments[i.id]={feedbackRootId:i.feedbackRootId||i.id,feedbackParentId:i.feedbackParentId||null,feedbackGeneration:i.feedbackGeneration||0,assignedAt:iso(opts.now??Date.now())};
  return Object.fromEntries(Object.entries(assignments).sort((a,b)=>time(b[1].assignedAt)-time(a[1].assignedAt)).slice(0,2000));
 });
}
const compact=o=>Object.fromEntries(['itemId','accountId','workflowId','externalId','source','metric','value','measuredAt','fetchedAt','reason','direction','feedbackRootId','feedbackParentId','feedbackGeneration','assignedAt'].filter(k=>o[k]!==undefined).map(k=>[k,o[k]]));
async function persist(env,items,incoming,opts,provider){
 return update(env,'feedback',opts,state=>({
  ...state,observations:mergeObservations(items,state.observations||[],incoming,opts).map(compact),
  ...(provider&&time(provider.at)>=time(state.provider?.at)?{provider}:{})
 }));
}
export async function readFeedback(env,opts){const [items,state]=await Promise.all([scopedItems(env,opts),load(env,'feedback',opts)]);return {items,observations:state.observations||[],provider:state.provider||{status:'not-collected'},summary:feedbackSummary(items,state.observations||[],opts)};}
function tweet(item){try{const u=new URL(item.url||item.externalLink);if(!['x.com','twitter.com','www.x.com','www.twitter.com'].includes(u.hostname))return null;const m=u.pathname.match(/^\/[^/]+\/status\/(\d+)\/?$/);return m?.[1]||null;}catch{return null;}}
export async function feedbackTargets(env,opts){
 const {items,observations}=await readFeedback(env,opts);await enroll(env,items,opts);
 const now=opts.now??Date.now(),done=new Set(samples(items,observations,opts).map(o=>o.itemId));
 return {accountId:opts.accountId,workflowId:opts.workflowId,targets:items.filter(i=>(!i.kind||i.kind==='post')&&['sent','published'].includes(i.status)&&tweet(i)&&!done.has(i.id)&&now-time(i.sentAt||i.publishedAt)>=MIN_AGE&&now-time(i.sentAt||i.publishedAt)<=MAX_AGE).sort((a,b)=>time(a.sentAt||a.publishedAt)-time(b.sentAt||b.publishedAt)).slice(0,20).map(i=>({itemId:i.id,externalId:tweet(i),url:i.url||i.externalLink,publishedAt:i.sentAt||i.publishedAt,deadlineAt:iso(time(i.sentAt||i.publishedAt)+MAX_AGE)}))};
}
export async function ingestFeedback(env,body){
 const opts={accountId:body.accountId,workflowId:body.workflowId,now:Date.now()};
 if(!Array.isArray(body.observations)||body.observations.length>100)error('observations 最多 100 筆');
 const [items,assignments]=await Promise.all([scopedItems(env,opts),load(env,'feedback_assignments',opts)]),map=new Map(items.map(i=>[i.id,i]));
 const incoming=[];
 for(const o of body.observations){const item=map.get(o.itemId),assignment=assignments[o.itemId];
  if(!item||!assignment||o.source!=='x-public'||o.metric!=='impressions'||o.externalId!==tweet(item)||!tweet(item)||!Number.isSafeInteger(o.value)||o.value<0||!time(o.measuredAt)||time(o.measuredAt)>opts.now||time(o.measuredAt)<time(assignment.assignedAt))error('量測來源、貼文或時間不符');
  incoming.push({...compact(o),accountId:opts.accountId,workflowId:opts.workflowId,...assignment});
 }
 const {observations}=await persist(env,items,incoming,opts);return {processed:incoming.length,summary:feedbackSummary(items,observations,opts)};
}
function mergeObservations(items,old,incoming,opts){
 // One comparable snapshot per post; an unavailable reading cannot overwrite real zero.
 const best=samples(items,[...old,...incoming],opts),done=new Set(best.map(o=>o.itemId));
 const other=new Map([...old,...incoming].filter(o=>!done.has(o.itemId)).map(o=>[o.itemId,o]));
 return [...best,...other.values()].filter(o=>time(o.measuredAt||o.fetchedAt)>=(opts.now??Date.now())-LOOKBACK).slice(-2000);
}
const eligible=(i,now)=>(!i.kind||i.kind==='post')&&['sent','published'].includes(i.status)&&time(i.sentAt||i.publishedAt)>0&&now-time(i.sentAt||i.publishedAt)>=MIN_AGE&&now-time(i.sentAt||i.publishedAt)<=MAX_AGE;
export async function collectFeedback(env,opts){
 const now=opts.now??Date.now(),at=iso(now),items=await scopedItems(env,opts),assignments=await enroll(env,items,opts),state=await load(env,'feedback',opts);
 const done=new Set(samples(items,state.observations||[],{...opts,now}).map(o=>o.itemId));
 const targets=items.filter(i=>providerId(i)&&eligible(i,now)&&!done.has(i.id)).sort((a,b)=>time(a.sentAt||a.publishedAt)-time(b.sentAt||b.publishedAt));
 if(!targets.length)return {cached:true,...state,summary:feedbackSummary(items,state.observations||[],{...opts,now})};
 if(opts.allowProvider===false)return {deferred:true,cached:true,...state,summary:feedbackSummary(items,state.observations||[],{...opts,now})};
 const row=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='accounts' AND o.id=?").bind(opts.accountId).first(),account=row&&JSON.parse(row.data);
 if(!account?.organizationId||!account?.channelId||account.active===false||account.role&&account.role!=='publisher'){
  const result=await persist(env,items,[],{...opts,now},{status:'unavailable',reason:'account-not-connected',at});return {...result,summary:feedbackSummary(items,result.observations,{...opts,now})};
 }
 // Fixed UTC buckets: delayed ticks cannot push the next attempt past the narrow sample window.
 const claimId='feedback:'+key(opts),bucket=iso(Math.floor(now/HOUR)*HOUR);
 const claim=await env.DB.prepare("INSERT INTO objects(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE coalesce(json_extract(objects.data,'$.bucket'),'')<?").bind(claimId,JSON.stringify({bucket,attemptedAt:at}),bucket).run();
 if(claim.meta?.changes!==1)return {cached:true,...state,summary:feedbackSummary(items,state.observations||[],{...opts,now})};
 let provider,incoming=[];
 // At most 40 exact IDs, 20 aliases/request (Buffer permits 30). No pagination can hide an old delayed post.
 const selected=targets.slice(0,40);
 try{
  const scoped=await scopedBuffer(env,account);
  for(let start=0;start<selected.length;start+=20){
   const batch=selected.slice(start,start+20),variables=Object.fromEntries(batch.map((i,n)=>['p'+n,{id:providerId(i)}]));
   const query='query Feedback('+batch.map((_,n)=>'$p'+n+':PostInput!').join(',')+'){'+batch.map((_,n)=>'p'+n+':post(input:$p'+n+'){'+FEEDBACK_QUERY+'}').join(' ')+'}';
   const response=await fetch('https://api.buffer.com',{method:'POST',headers:{Authorization:'Bearer '+scoped.BUFFER_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(20000)});
   const data=await response.json();if(!response.ok||data.errors?.length)throw Error(response.status===429?'provider-rate-limited':data.errors?.some(e=>/scope|permission|insights|unauthor/i.test(e.message))?'metrics-scope-unavailable':'provider-unavailable');
   if(!data.data)throw Error('provider-unavailable');
   for(const [n,i] of batch.entries()){
    const p=data.data['p'+n];if(p&&(p.channelId!==account.channelId||p.id!==providerId(i)))throw Error('channel-mismatch');
    const metric=p?.metrics?.find(m=>m.type==='impressions'&&m.unit==='count'),value=Number.isSafeInteger(metric?.value)&&metric.value>=0?metric.value:null;
    incoming.push({itemId:i.id,accountId:opts.accountId,workflowId:opts.workflowId,source:'buffer',metric:'impressions',value,measuredAt:p?.metricsUpdatedAt||null,fetchedAt:at,reason:!p?'publication-not-returned':value===null?'impressions-unavailable':null,...assignments[i.id]});
   }
  }
  const measured=samples(items,incoming,{...opts,now}).length;
  provider={status:measured?'available':'unavailable',reason:measured?null:incoming.some(o=>o.value!==null)?'measurement-outside-window':'impressions-unavailable',partial:targets.length>selected.length,at,requested:selected.length,measured};
 }catch(e){
  provider={status:'unavailable',reason:['metrics-scope-unavailable','channel-mismatch','provider-rate-limited'].includes(e.message)?e.message:'provider-unavailable',at};
  // Failed calls are missing data, never synthetic zeroes. Keep any already verified page.
  const seen=new Set(incoming.map(o=>o.itemId));
  for(const i of selected)if(!seen.has(i.id))incoming.push({itemId:i.id,accountId:opts.accountId,workflowId:opts.workflowId,source:'buffer',metric:'impressions',value:null,measuredAt:null,fetchedAt:at,reason:provider.reason,...assignments[i.id]});
 }
 const result=await persist(env,items,incoming,{...opts,now},provider);return {...result,summary:feedbackSummary(items,result.observations,{...opts,now})};
}

// Hourly Worker entry point. Historical sent items stay eligible after their workflow stops.
export async function collectPlatformFeedback(env,{now=Date.now()}={}){
 const rows=(await env.DB.prepare("SELECT o.kind,o.id,json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind IN ('accounts','workflows')").all()).results||[];
 const accounts=rows.filter(r=>r.kind==='accounts').map(r=>({...JSON.parse(r.data),id:r.id})).filter(a=>!a.archived&&a.active!==false&&(!a.role||a.role==='publisher')&&a.organizationId&&a.channelId);
 const accountIds=new Set(accounts.map(a=>a.id)),groups=new Map();
 for(const r of rows.filter(r=>r.kind==='workflows')){const w=JSON.parse(r.data);if(accountIds.has(w.accountId)&&w.enabled&&!w.paused&&w.schedulerOwner==='platform'&&!['draft-review','collect','replies','x-comments'].includes(w.type||w.id))groups.set(key({accountId:w.accountId,workflowId:r.id}),{accountId:w.accountId,workflowId:r.id});}
 const recent=(await env.DB.prepare("SELECT DISTINCT json_extract(data,'$.accountId') accountId,json_extract(data,'$.workflowId') workflowId FROM (SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items') WHERE json_extract(data,'$.kind')='post' AND json_extract(data,'$.status') IN ('sent','published') AND coalesce(json_extract(data,'$.sentAt'),json_extract(data,'$.publishedAt'),'')>=? AND coalesce(json_extract(data,'$.sentAt'),json_extract(data,'$.publishedAt'),'')<=?").bind(iso(now-MAX_AGE),iso(now)).all()).results||[];
 for(const g of recent)if(accountIds.has(g.accountId)&&g.workflowId)groups.set(key(g),g);
 const claims=(await env.DB.prepare("SELECT id,data FROM objects WHERE kind='settings' AND id LIKE 'feedback:%'").all()).results||[],attempted=new Map(claims.map(r=>[r.id.slice(9),time(JSON.parse(r.data).attemptedAt)]));
 // Oldest-attempt-first rotation prevents new accounts from starving behind the first page.
 const ordered=[...groups.values()].sort((a,b)=>(attempted.get(key(a))||0)-(attempted.get(key(b))||0)||key(a).localeCompare(key(b))),results=[];
 // Up to 40 external requests/tick. Still enroll every group, including groups awaiting tomorrow's window.
 let attemptedCount=0,deferred=0;
 for(const g of ordered){try{const r=await collectFeedback(env,{...g,now,allowProvider:attemptedCount<20});if(r.deferred)deferred++;else if(!r.cached)attemptedCount++;results.push({...g,cached:!!r.cached,deferred:!!r.deferred,provider:r.provider||{status:'not-collected'},sampleCount:r.summary?.sampleCount||0});}catch(e){attemptedCount++;results.push({...g,error:e.message});}}
 return {processed:results.length-deferred,deferred,accounts:results};
}

// One cheap read for the dashboard and refill: unrelated settings/items are never scanned.
export async function readFeedbackState(env,items,{now=Date.now()}={}){
 const rows=(await env.DB.prepare("SELECT id,data FROM objects WHERE kind='feedback'").all()).results||[],accounts=[],byItem={},observations=[];
 const itemMap=new Map(items.map(i=>[i.id,i])),states=new Map(rows.map(r=>[r.id,r]));
 for(const i of items)if(i.accountId&&i.workflowId&&(!i.kind||i.kind==='post')&&!['x-comments','draft-review','collect','replies'].includes(i.workflowId)&&['sent','published'].includes(i.status)&&time(i.sentAt||i.publishedAt)>=now-LOOKBACK&&!states.has(key(i)))states.set(key(i),{id:key(i),data:'{}'});
 for(const row of states.values()){let accountId,workflowId;try{[accountId,workflowId]=JSON.parse(row.id);}catch{continue;}
  const state=JSON.parse(row.data),opts={accountId,workflowId,now},summary=feedbackSummary(items,state.observations||[],opts);
  accounts.push({...summary,provider:state.provider||{status:'not-collected'}});
  const comparable=new Map(samples(items,state.observations||[],opts).map(o=>[o.itemId,o]));
  for(const o of state.observations||[]){if(!itemMap.has(o.itemId)||!scope(itemMap.get(o.itemId),opts)||!scope(o,opts))continue;observations.push(o);const sample=comparable.get(o.itemId);byItem[o.itemId]={impressions:sample?sample.value:null,historicalImpressions:!sample&&Number.isSafeInteger(o.value)&&o.value>=0?o.value:null,ageHours:time(o.measuredAt)&&time(itemMap.get(o.itemId).sentAt||itemMap.get(o.itemId).publishedAt)?(time(o.measuredAt)-time(itemMap.get(o.itemId).sentAt||itemMap.get(o.itemId).publishedAt))/HOUR:null,source:o.source,measuredAt:o.measuredAt||null,comparable:!!sample,reason:sample?null:o.reason||(o.value===null?'impressions-unavailable':'measurement-outside-window')};}
 }
 return {windowHours:[12,18],status:accounts.some(a=>a.sampleCount)?'available':'unavailable',accounts,byItem,observations};
}
