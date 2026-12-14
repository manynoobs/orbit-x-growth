import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {familyVariantPlan,feedbackSummary,selectFeedbackCandidates,collectFeedback,feedbackTargets,ingestFeedback,readFeedbackState,nearDuplicate,collectPlatformFeedback} from './feedback.js';
const now=Date.parse('2026-12-04T00:00:00Z'),at=hours=>new Date(now+hours*3600000).toISOString(),opts={accountId:'a',workflowId:'social30',now};
const item=(id,extra={})=>({id,accountId:'a',workflowId:'social30',kind:'post',status:'sent',sentAt:at(-13),text:'認識朋友 '+id,url:'https://x.com/me/status/'+id,...extra});
const obs=(id,value,extra={})=>({itemId:id,accountId:'a',workflowId:'social30',direction:'friend-introduction',assignedAt:at(-14),source:'x-public',metric:'impressions',measuredAt:at(-1),value,...extra});
function setup(){const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));let calls=0;
const DB={prepare(q){calls++;let args=[];return {bind(...a){args=a;return this;},async all(){return {results:sql.prepare(q).all(...args)};},async first(){return sql.prepare(q).get(...args);},async run(){const r=sql.prepare(q).run(...args);return {meta:{changes:r.changes}};}};}};
const seed=(kind,id,data)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,id,JSON.stringify(data));return {sql,env:{DB,BUFFER_API_KEY:'test-only'},seed,calls:()=>calls};}
test('12h comparable snapshots only, actual zero survives; stale and missing never become zero',()=>{
 const items=['zero','missing','young','stale','old','cross','future','unassigned'].map(id=>item(id));
 items.find(i=>i.id==='old').sentAt=at(-100);
 const observations=[obs('zero',0),obs('missing',null),obs('young',999,{measuredAt:at(-2)}),obs('stale',999,{measuredAt:at(6)}),obs('old',999),obs('cross',999,{accountId:'b'}),obs('future',999,{measuredAt:at(1)}),obs('unassigned',999,{assignedAt:at(1)})];
 const result=feedbackSummary(items,observations,opts);assert.equal(result.sampleCount,1);assert.equal(result.families.find(d=>d.rootId==='zero').zeroSamples,1);assert.equal(result.missing,7);assert.equal(result.ready,false);
});
const baseline=()=>({history:Array.from({length:12},(_,n)=>item('base'+n)),observations:Array.from({length:12},(_,n)=>obs('base'+n,100))});
test('families use post identity, legacy directions are ignored, seed requires sufficient scoped baseline',()=>{
 const {history,observations}=baseline();history.push(item('seed'));observations.push(obs('seed',1000));
 const plan=familyVariantPlan(history,observations,opts);assert.deepEqual(plan,[{rootId:'seed',parentId:'seed',generation:1,ordinal:1},{rootId:'seed',parentId:'seed',generation:1,ordinal:2}]);
 assert.equal(familyVariantPlan(history,observations.slice(4),opts).length,0);
 assert.equal(familyVariantPlan(history,observations.map(o=>({...o,accountId:'other'})),opts).length,0);
 assert.equal(familyVariantPlan(history,observations.map(o=>({...o,workflowId:'other'})),opts).length,0);
 assert.deepEqual(familyVariantPlan(history,observations.map(o=>({...o,direction:undefined})),opts),plan);
 assert.equal(feedbackSummary(history,observations,opts).families.length,13);
});
test('family variants wait for measurement, continue good offspring, stop decline and obey finite generation/total bounds',()=>{
 const {history,observations}=baseline();history.push(item('seed'));observations.push(obs('seed',1000));
 const v=(id,g,p='seed')=>item(id,{feedbackRootId:'seed',feedbackParentId:p,feedbackGeneration:g});
 history.push(v('v1',1),v('v2',1));assert.equal(familyVariantPlan(history,observations,opts).length,0);
 observations.push(obs('v1',1100),obs('v2',1000));assert.equal(familyVariantPlan(history,observations,opts)[0].generation,2);
 const declining=observations.map(o=>['v1','v2'].includes(o.itemId)?{...o,value:500}:o);
 assert.equal(feedbackSummary(history,declining,opts).families.find(f=>f.rootId==='seed').status,'stopped');assert.equal(familyVariantPlan(history,declining,opts).length,0);
 history.push(v('v3',2,'v1'),v('v4',2,'v1'));observations.push(obs('v3',1200),obs('v4',1200));assert.equal(familyVariantPlan(history,observations,opts)[0].generation,3);
 history.push(v('v5',3,'v3'),v('v6',3,'v3'));observations.push(obs('v5',1500),obs('v6',1500));assert.equal(familyVariantPlan(history,observations,opts).length,0);
});
test('low evidence preserves order, family preference preserves exploration across small refills and deduplicates',()=>{
 const {history,observations}=baseline();history.push(item('high'),item('low'));observations.push(obs('high',1000),obs('low',0));
 const candidates=[item('l',{status:'ready',feedbackRootId:'low',text:'清晨散步看花開'}),item('h',{status:'ready',feedbackRootId:'high',text:'工作途中遇見朋友'}),item('new',{status:'ready',text:'今晚想吃什麼料理'})];
 assert.equal(selectFeedbackCandidates(candidates,[],{...opts,historyItems:history,count:1}).items[0].id,'l');
 assert.equal(selectFeedbackCandidates(candidates,observations,{...opts,historyItems:history,count:1}).items[0].id,'h');
 history.push(item('allocated',{status:'scheduled',sentAt:null,allocatedAt:at(-1),feedbackRootId:'high'}));
 assert.equal(selectFeedbackCandidates(candidates,observations,{...opts,historyItems:history,count:1}).items[0].id,'new');
 history.push(item('allocated-new',{status:'scheduled',sentAt:null,allocatedAt:at(-1),feedbackRootId:'new'}));
 assert.equal(selectFeedbackCandidates(candidates,observations,{...opts,historyItems:history,count:1}).items[0].id,'h');
 assert.ok(nearDuplicate('早安，朋友們。关必回 #蓝V','早安朋友們！关必回 #不同'));
 assert.equal(selectFeedbackCandidates([item('1',{status:'approved',text:'早安，朋友們。'}),item('2',{status:'approved',text:'早安朋友們！'})],[],{...opts,count:2}).items.length,1);
});
test('Buffer reads exact impressions/count and ingestion timestamp, bounded batch cached across five-minute ticks',async()=>{
 const s=setup();s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});for(const id of ['1','2','3'])s.seed('items',id,item(id,{bufferPostId:'buffer'+id}));
 // Assign before the measurement, never retroactively classify an outcome.
 await feedbackTargets(s.env,{...opts,now:now-2*3600000});let requests=0;const previous=globalThis.fetch;
 globalThis.fetch=async(url,init)=>{requests++;const body=JSON.parse(init.body);assert.match(body.query,/metrics\{type name value unit\}/);assert.equal(body.variables.p0.id,'buffer1');return Response.json({data:{p0:{id:'buffer1',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:0},{type:'views',unit:'count',value:999}],metricsUpdatedAt:at(-1)},
 p1:{id:'buffer2',channelId:'channel',metrics:[{type:'reactions',unit:'count',value:99},{type:'views',unit:'count',value:123}],metricsUpdatedAt:at(-1)},
 p2:{id:'buffer3',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:999}],metricsUpdatedAt:at(-20)}}});};
 try{const r=await collectFeedback(s.env,opts);assert.equal(r.summary.sampleCount,1);assert.equal(r.observations.find(o=>o.itemId==='1').value,0);assert.equal(r.observations.find(o=>o.itemId==='2').value,null);assert.equal(r.observations.find(o=>o.itemId==='3').measuredAt,at(-20));await collectFeedback(s.env,{...opts,now:now+300000});assert.equal(requests,1);
 const before=s.calls(),view=await readFeedbackState(s.env,[item('1'),item('2'),item('3')],{now});assert.equal(s.calls()-before,1);assert.equal(view.byItem['1'].impressions,0);assert.equal(view.byItem['2'].impressions,null);assert.equal(view.accounts.length,1);
 }finally{globalThis.fetch=previous;}
});
test('missing Buffer metrics scope is explicit unavailable, cached, preserves posts and schedules',async()=>{
 const s=setup();s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});s.seed('items','1',item('1',{bufferPostId:'buffer1'}));const before=s.sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data,previous=globalThis.fetch;globalThis.fetch=async()=>Response.json({errors:[{message:'insightsRead scope missing'}]});try{const r=await collectFeedback(s.env,opts);assert.equal(r.provider.reason,'metrics-scope-unavailable');assert.equal(r.summary.sampleCount,0);assert.equal(s.sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data,before);}finally{globalThis.fetch=previous;}
});
test('trusted public X ingest binds exact tweet/account/workflow and fixed assignment, idempotent',async()=>{
 const s=setup(),clock=Date.now();const sent=new Date(clock-13*3600000).toISOString();s.seed('items','123',item('123',{sentAt:sent}));
 const targets=await feedbackTargets(s.env,{accountId:'a',workflowId:'social30',now:clock-10000});assert.equal(targets.targets[0].externalId,'123');
 const body={accountId:'a',workflowId:'social30',observations:[{itemId:'123',externalId:'123',value:0,measuredAt:new Date(clock).toISOString(),source:'x-public',metric:'impressions'}]};
 await ingestFeedback(s.env,body);const r=await ingestFeedback(s.env,body);assert.equal(r.summary.sampleCount,1);assert.equal((await feedbackTargets(s.env,{accountId:'a',workflowId:'social30'})).targets.length,0);
 await assert.rejects(ingestFeedback(s.env,{...body,accountId:'b'}));await assert.rejects(ingestFeedback(s.env,{...body,observations:[{...body.observations[0],externalId:'456'}]}));
});
test('atomic concurrent Reader snapshots retain both items and the closest qualified sample without text',async()=>{
 const s=setup(),clock=Date.now(),sent=new Date(clock-14*3600000).toISOString(),measured=new Date(clock-3600000).toISOString();
 for(const id of ['111','222'])s.seed('items',id,item(id,{sentAt:sent}));
 await feedbackTargets(s.env,{accountId:'a',workflowId:'social30',now:clock-2*3600000});
 const body=(id,value,at=measured)=>({accountId:'a',workflowId:'social30',observations:[{itemId:id,externalId:id,source:'x-public',metric:'impressions',value,measuredAt:at,text:'MUST NOT STORE'}]});
 await Promise.all([ingestFeedback(s.env,body('111',7)),ingestFeedback(s.env,body('222',0)),ingestFeedback(s.env,body('111',99,new Date(clock).toISOString()))]);
 const state=JSON.parse(s.sql.prepare("SELECT data FROM objects WHERE kind='feedback'").get().data);
 assert.equal(state.observations.length,2);assert.equal(state.observations.find(o=>o.itemId==='111').value,7);assert.equal(state.observations.find(o=>o.itemId==='222').value,0);
 assert.ok(!JSON.stringify(state).includes('MUST NOT STORE'));assert.ok(!s.sql.prepare("SELECT data FROM objects WHERE kind='feedback_assignments'").get().data.includes('text'));
 const writes=s.sql.prepare('SELECT total_changes() n').get().n;
 await feedbackTargets(s.env,{accountId:'a',workflowId:'social30'});
 assert.equal(s.sql.prepare('SELECT total_changes() n').get().n,writes);
});

test('Reader arriving during a Buffer request cannot be erased, and older qualified zero wins',async()=>{
 const s=setup(),clock=Date.now(),sent=new Date(clock-14*3600000).toISOString(),at=h=>new Date(clock+h*3600000).toISOString();
 s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});
 for(const id of ['111','222'])s.seed('items',id,item(id,{sentAt:sent,bufferPostId:'b'+id}));
 await feedbackTargets(s.env,{accountId:'a',workflowId:'social30',now:clock-3*3600000});
 let release,started;const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;}),previous=globalThis.fetch;
 globalThis.fetch=async()=>{started();await gate;return Response.json({data:{p0:{id:'b111',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:100}],metricsUpdatedAt:at(-1)},p1:null}});};
 try{
  const pending=collectFeedback(s.env,{accountId:'a',workflowId:'social30',now:clock});await entered;
  await ingestFeedback(s.env,{accountId:'a',workflowId:'social30',observations:['111','222'].map(id=>({itemId:id,externalId:id,source:'x-public',metric:'impressions',value:0,measuredAt:at(-2)}))});
  release();const result=await pending;assert.equal(result.summary.sampleCount,2);assert.ok(result.observations.every(o=>o.value===0));
  assert.equal(result.provider.status,'available');assert.equal(result.observations.length,2);
 }finally{release();globalThis.fetch=previous;}
});

test('fixed hourly boundaries retry stale metrics, while no Buffer target and measured posts cost zero calls',async()=>{
 const s=setup(),previous=globalThis.fetch;let requests=0;
 s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});
 s.seed('items','1',item('1',{bufferPostId:'b1',sentAt:at(-13)}));
 await feedbackTargets(s.env,{...opts,now:now-2*3600000});
 globalThis.fetch=async()=>{requests++;return Response.json({data:{p0:{id:'b1',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:0}],metricsUpdatedAt:requests===1?at(-20):at(1)}}});};
 try{
  await collectFeedback(s.env,{...opts,now:now+59*60000});await collectFeedback(s.env,{...opts,now:now+59.5*60000});assert.equal(requests,1);
  const result=await collectFeedback(s.env,{...opts,now:now+3600000});assert.equal(requests,2);assert.equal(result.summary.sampleCount,1);
  await collectFeedback(s.env,{...opts,now:now+2*3600000});assert.equal(requests,2);
  s.seed('items','x',item('x',{workflowId:'public'}));await collectFeedback(s.env,{...opts,workflowId:'public'});assert.equal(requests,2);
 }finally{globalThis.fetch=previous;}
});

test('empty, failed, old, future and unknown ingestion metrics never appear as measured impressions',async()=>{
 const s=setup(),previous=globalThis.fetch;
 s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});
 for(const id of ['1','2','3','4','5'])s.seed('items',id,item(id,{bufferPostId:'b'+id}));
 await feedbackTargets(s.env,{...opts,now:now-2*3600000});
 globalThis.fetch=async()=>Response.json({data:{p0:null,p1:{id:'b2',channelId:'channel',metrics:[],metricsUpdatedAt:at(-1)},p2:{id:'b3',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:8}],metricsUpdatedAt:at(-20)},p3:{id:'b4',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:9}],metricsUpdatedAt:at(1)},p4:{id:'b5',channelId:'channel',metrics:[{type:'impressions',unit:'count',value:10}],metricsUpdatedAt:null}}});
 try{
  const result=await collectFeedback(s.env,opts);assert.equal(result.summary.sampleCount,0);assert.equal(result.summary.missing,5);assert.equal(result.summary.coverage.pending,5);
  const view=await readFeedbackState(s.env,['1','2','3','4','5'].map(id=>item(id)),{now});assert.ok(Object.values(view.byItem).every(m=>m.impressions===null&&!m.comparable));
  globalThis.fetch=async()=>{throw Error('offline');};const failed=await collectFeedback(s.env,{...opts,now:now+3600000});assert.equal(failed.provider.reason,'provider-unavailable');assert.ok(failed.observations.every(o=>o.value===null));
 }finally{globalThis.fetch=previous;}
});

test('platform collection includes stopped workflows, excludes readers/inactive accounts, and separates post families',async()=>{
 const s=setup(),previous=globalThis.fetch;let calls=0;
 for(const [id,extra] of [['a',{}],['inactive',{active:false}],['reader',{role:'reader'}]])s.seed('accounts',id,{id,handle:'main_publisher',role:'publisher',organizationId:'org',channelId:'channel',...extra});
 s.seed('workflows','stopped',{accountId:'a',enabled:false,paused:true,type:'social30'});
 for(const [id,w,a] of [['1','stopped','a'],['2','promo','a'],['3','social30','inactive'],['4','social30','reader']])s.seed('items',id,item(id,{accountId:a,workflowId:w,bufferPostId:'b'+id,text:w==='promo'?'自動排程省時':'認識朋友'}));
 // Enrollment takes place on the hourly tick before posts reach the measurement window.
 await collectPlatformFeedback(s.env,{now:now-2*3600000});
 globalThis.fetch=async(_,init)=>{calls++;const {variables}=JSON.parse(init.body);return Response.json({data:{p0:{id:variables.p0.id,channelId:'channel',metrics:[{type:'impressions',unit:'count',value:0}],metricsUpdatedAt:at(-1)}}});};
 try{
  const result=await collectPlatformFeedback(s.env,{now});assert.equal(calls,2);assert.equal(result.accounts.length,2);assert.equal(result.deferred,0);assert.ok(result.accounts.every(a=>a.accountId==='a'&&a.sampleCount===1));
  const states=s.sql.prepare("SELECT data FROM objects WHERE kind='feedback'").all().map(r=>JSON.parse(r.data));assert.deepEqual(new Set(states.flatMap(s=>s.observations.map(o=>o.feedbackRootId))),new Set(['1','2']));
 }finally{globalThis.fetch=previous;}
});

test('platform hourly quota rotates across growing accounts instead of starving later IDs',async()=>{
 const s=setup(),previous=globalThis.fetch;let requests=0;
 for(let n=0;n<23;n++){const id='account'+String(n).padStart(2,'0');s.seed('accounts',id,{id,handle:'main_publisher',role:'publisher',organizationId:'org',channelId:'channel'});s.seed('items',String(n),item(String(n),{accountId:id,bufferPostId:'b'+n}));}
 globalThis.fetch=async()=>{requests++;return Response.json({errors:[{message:'insightsRead unavailable'}]});};
 try{
  const first=await collectPlatformFeedback(s.env,{now});assert.equal(requests,20);assert.equal(first.deferred,3);
  const second=await collectPlatformFeedback(s.env,{now:now+3600000});assert.equal(requests,40);assert.equal(second.deferred,3);
  const claims=s.sql.prepare("SELECT data FROM objects WHERE kind='settings' AND id LIKE 'feedback:%'").all();assert.equal(claims.length,23);
 }finally{globalThis.fetch=previous;}
});

test('dashboard reports uncovered history even before a provider snapshot exists',async()=>{
 const s=setup();const view=await readFeedbackState(s.env,[item('1'),item('2',{sentAt:at(-40)}),item('3',{sentAt:at(-10)})],{now});
 assert.equal(view.accounts[0].missing,2);assert.deepEqual(view.accounts[0].coverage,{published:3,mature:2,measured:0,pending:1,missed:1});
});

test('targeted Buffer reads have a strict two-request bound and report deferred post coverage',async()=>{
 const s=setup(),previous=globalThis.fetch;let requests=0;
 s.seed('accounts','a',{id:'a',handle:'main_publisher',organizationId:'org',channelId:'channel'});
 for(let n=0;n<45;n++)s.seed('items',String(n),item(String(n),{bufferPostId:'b'+n}));
 await feedbackTargets(s.env,{...opts,now:now-2*3600000});
 globalThis.fetch=async(_,init)=>{requests++;const {query,variables}=JSON.parse(init.body);assert.equal(Object.keys(variables).length,20);assert.equal((query.match(/:post\(/g)||[]).length,20);return Response.json({data:Object.fromEntries(Object.entries(variables).map(([key,input])=>[key,{id:input.id,channelId:'channel',metrics:[{type:'impressions',unit:'count',value:0}],metricsUpdatedAt:at(-1)}]))});};
 try{const r=await collectFeedback(s.env,opts);assert.equal(requests,2);assert.equal(r.provider.partial,true);assert.equal(r.summary.sampleCount,40);assert.equal(r.summary.coverage.pending,5);assert.equal(r.summary.missing,5);}finally{globalThis.fetch=previous;}
});

test('one view against a zero baseline does not create a family experiment',()=>{
 const {history,observations}=baseline();
 history.push(item('one'));const evidence=observations.map(r=>({...r,value:0}));evidence.push(obs('one',1));
 assert.equal(familyVariantPlan(history,evidence,opts).length,0);
});

test('12–18h boundaries exclude legacy 24h evidence and replies from the live baseline',()=>{
 const {history,observations}=baseline();
 history.push(item('early',{sentAt:at(-12)}),item('late',{sentAt:at(-18)}),item('legacy',{sentAt:at(-25)}),item('reply',{kind:'reply'}));
 observations.push(obs('early',500,{measuredAt:at(0)}),obs('late',500,{measuredAt:at(0)}),obs('legacy',99999),obs('reply',99999));
 const summary=feedbackSummary(history,observations,opts);
 assert.deepEqual(summary.sampleWindowHours,[12,18]);assert.equal(summary.sampleCount,14);assert.equal(summary.historicalSampleCount,1);
 assert.equal(summary.families.find(f=>f.rootId==='legacy').status,'insufficient');assert.ok(!summary.families.some(f=>f.rootId==='reply'));
 const short=feedbackSummary(history,observations.filter(o=>['early','late'].includes(o.itemId)),opts);
 assert.ok(short.families.every(f=>f.weight===1));
});
test('stronger weights allocate 2:1:0.5 over repeated refills while retaining exploration',()=>{
 const {history,observations}=baseline();history.push(item('high'),item('low'));observations.push(obs('high',1000),obs('low',0));
 const candidates=[item('h',{status:'ready',feedbackRootId:'high',text:'工作途中遇見朋友'}),item('new',{status:'ready',text:'今晚想吃什麼料理'}),item('l',{status:'ready',feedbackRootId:'low',text:'清晨散步看花開'})],counts={high:0,new:0,low:0};
 for(let n=0;n<70;n++){
  const chosen=selectFeedbackCandidates(candidates,observations,{...opts,historyItems:history,count:1}).items[0],root=chosen.feedbackRootId||chosen.id;
  counts[root]++;history.push({...chosen,id:'allocation'+n,feedbackRootId:root,status:'scheduled',sentAt:null,allocatedAt:at(-1)});
 }
 assert.deepEqual(counts,{high:41,new:20,low:9}); // Existing high/low originals each already consumed one allocation.
 const summary=feedbackSummary(history,observations,opts);assert.equal(summary.families.find(f=>f.rootId==='high').weight,2);assert.equal(summary.families.find(f=>f.rootId==='low').weight,0.5);
});
test('old snapshots remain visible as historical evidence without entering 12h scoring',async()=>{
 const s=setup(),legacy=item('old',{sentAt:at(-25)});s.seed('feedback',JSON.stringify(['a','social30']),{observations:[obs('old',50)]});
 const view=await readFeedbackState(s.env,[legacy],{now});assert.equal(view.accounts[0].sampleCount,0);assert.equal(view.accounts[0].historicalSampleCount,1);
 assert.equal(view.byItem.old.impressions,null);assert.equal(view.byItem.old.historicalImpressions,50);assert.equal(view.byItem.old.ageHours,24);assert.equal(view.byItem.old.comparable,false);
});

test('readFeedbackState skips reply items and non-posting workflows',async()=>{
 const s=setup();
 const reply={id:'r1',accountId:'a',workflowId:'x-comments',kind:'reply',status:'sent',sentAt:at(-2)};
 const view=await readFeedbackState(s.env,[reply],{now});
 assert.equal(view.accounts.length,0);
});
