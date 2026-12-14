import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {enqueueFamilyVariants} from './variants.js';
import {ai} from './ai.js';
const now=Date.parse('2026-12-04T00:00:00Z'),at=h=>new Date(now+h*3600000).toISOString();
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){return Promise.all(q.map(s=>s.run()))}};
 const seed=(kind,value)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,value.id,JSON.stringify(value));
 function family(accountId='a',workflowId='social30'){
  seed('accounts',{id:accountId,role:'publisher',active:true,channelId:'channel-'+accountId});
  seed('workflows',{id:workflowId,type:'social30',accountId,enabled:true,schedulerOwner:'platform'});
  const observations=[];
  for(let n=0;n<13;n++){
   const id=accountId+'-'+n,text=n===12?'喝杯咖啡，和早起的朋友打聲招呼。':'日常來源第'+n+'篇';
   seed('items',{id,accountId,workflowId,kind:'post',status:'sent',schedulerOwner:'platform',sentAt:at(-13),sourceText:text+' 願意認識就互相關注。',text,sourceUrl:'https://x.com/source/status/'+n});
   observations.push({itemId:id,accountId,workflowId,source:'x-public',metric:'impressions',value:n===12?1000:100,assignedAt:at(-14),measuredAt:at(-1)});
  }
  seed('feedback',{id:JSON.stringify([accountId,workflowId]),observations});
 }
 const patch=(kind,id,data)=>sql.prepare('INSERT INTO overrides VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').run(kind,id,JSON.stringify(data));
 return {env:{DB},sql,seed,family,patch};
}
test('enqueue creates only real jobs once across concurrent calls, later ticks, failure and expired claims',async()=>{
 const {env,sql,family}=setup();family();
 const results=await Promise.all([enqueueFamilyVariants(env,{now}),enqueueFamilyVariants(env,{now})]);
 assert.equal(results.reduce((n,r)=>n+r.queued,0),2);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,2);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items'").get().n,13);
 assert.equal((await enqueueFamilyVariants(env,{now:now+600000})).queued,0);
 await ai(env,'/api/runner/heartbeat',{healthy:true});const {job}=await ai(env,'/api/runner/claim',{});
 await ai(env,'/api/runner/finish',{...job,error:true});
 sql.prepare("UPDATE ai_jobs SET state='running',until_at=? WHERE state='waiting'").run('2000-01-01T00:00:00.000Z');
 assert.equal((await enqueueFamilyVariants(env,{now:now+1200000})).queued,0);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,2);
 const {job:retry}=await ai(env,'/api/runner/claim',{});assert.ok(retry);assert.notEqual(retry.id,job.id);
});
test('enqueue uses publicationEnabled and explicit publisher, including override pauses',async()=>{
 for(const [kind,patch] of [
  ['accounts',{active:false}],['accounts',{paused:true}],['accounts',{role:'reader'}],['accounts',{role:'writer'}],['accounts',{channelId:null}],
  ['workflows',{paused:true}],['workflows',{enabled:false}],['workflows',{schedulerOwner:'external'}],['workflows',{config:{paused:true}}],['workflows',{config:{enabled:false}}],['workflows',{config:{draftOnly:true}}],['workflows',{type:'draft-review'}]
 ]){
  const s=setup();s.family();s.patch(kind,kind==='accounts'?'a':'social30',patch);
  assert.equal((await enqueueFamilyVariants(s.env,{now})).queued,0,JSON.stringify([kind,patch]));
  assert.equal(s.sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,0);
 }
});
test('each publisher family stays scoped and no job is planned from another account observations',async()=>{
 const {env,sql,family,patch}=setup();family();family('b','social-b');
 const result=await enqueueFamilyVariants(env,{now});assert.equal(result.queued,4);
 for(const row of sql.prepare('SELECT payload FROM ai_jobs').all()){
  const data=JSON.parse(row.payload);assert.equal(data.item.feedbackRootId,data.item.accountId+'-12');assert.equal(data.input.family.rootId,data.item.feedbackRootId);
  assert.equal(data.input.family.parentId,data.item.feedbackParentId);assert.equal(data.item.feedbackGeneration,1);
 }
 patch('accounts','a',{paused:true});assert.equal((await enqueueFamilyVariants(env,{now:now+60000})).queued,0);
});
test('successful ready variants remain normal inventory and cannot create new unmeasured generations',async()=>{
 const {env,sql,family}=setup();family();await enqueueFamilyVariants(env,{now});
 await ai(env,'/api/runner/heartbeat',{healthy:true});
 for(const text of ['咖啡還冒著熱氣，今天也想遇見幾位聊得來的新朋友。','醒來看見晴天，慢慢把今天的第一句問候送給大家。']){
  const {job}=await ai(env,'/api/runner/claim',{});assert.ok(job);assert.equal((await ai(env,'/api/runner/finish',{...job,text,model:'gpt-5.4'})).ok,true);
 }
 const ready=sql.prepare("SELECT data FROM objects WHERE kind='items' AND json_extract(data,'$.status')='ready'").all().map(r=>JSON.parse(r.data));
 assert.equal(ready.length,2);assert.deepEqual(ready.map(i=>i.feedbackOrdinal).sort(),[1,2]);assert.ok(ready.every(i=>i.feedbackRootId==='a-12'&&!i.dueAt&&!i.parentId&&!i.parentUrl));
 assert.equal((await enqueueFamilyVariants(env,{now:now+600000})).queued,0);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,2);
});

test('a wave of winning posts does not fill the whole daily queue',async()=>{
 const {env,sql,family}=setup();family();
 const key=JSON.stringify(['a','social30']);
 const data=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='feedback' AND id=?").get(key).data);
 data.observations.slice(-5).forEach(r=>r.value=1000);
 sql.prepare("UPDATE objects SET data=? WHERE kind='feedback' AND id=?").run(JSON.stringify(data),key);
 assert.equal((await enqueueFamilyVariants(env,{now})).queued,4);
 assert.equal((await enqueueFamilyVariants(env,{now:now+3600000})).queued,0);
});
