import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {enqueuePostingSources} from './posting-sources.js';
import {ai} from './ai.js';
import {readCollection} from './ops.js';
import {readySlotPlan} from './queue-planner.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){sql.exec('BEGIN');try{const out=[];for(const s of q)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 const seed=(kind,v)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 const env={DB};
 for(const id of ['main_publisher','archived_account']){
  seed('accounts',{id,handle:id,role:'publisher',channelId:'channel:'+id,queueLimit:2});
  seed('workflows',{id:'posting:'+id,type:'buffer-hourly',accountId:id,enabled:true,schedulerOwner:'platform',config:{sourceLibrary:'social',timezone:'UTC',scheduleSlots:['11:'+ (id==='main_publisher'?'00':'30')],generationRules:[{text:'沿用已設定規則'}]}});
 }
 for(let n=1;n<=8;n++)seed('library',{id:'social:'+n,library:'social',views:600,text:`真實原帖${n}。认识有趣的朋友。\n\n#蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关`,author:'public',sourceId:String(n),url:'https://x.com/public/status/'+n,capturedAt:'2026-12-01'});
 return {env,sql,seed};
}
test('shared real sources feed isolated jobs, finish without review, and retain staggered configured slots',async()=>{
 const {env,sql}=setup();assert.equal((await enqueuePostingSources(env)).queued,2);assert.equal((await enqueuePostingSources(env)).queued,2);
 assert.equal((await enqueuePostingSources(env)).queued,0);
 const jobs=sql.prepare('SELECT * FROM ai_jobs ORDER BY id').all();
 const urls=id=>new Set(jobs.map(j=>JSON.parse(j.payload)).filter(p=>p.item.accountId===id).map(p=>p.item.sourceUrl));
 assert.ok([...urls('main_publisher')].every(url=>!urls('archived_account').has(url)));
 for(const job of jobs){
  const payload=JSON.parse(job.payload),accountId=payload.item.accountId;
  assert.equal(payload.item.workflowId,'posting:'+accountId);
  assert.equal(payload.item.kind,'post');assert.equal(payload.item.parentUrl,undefined);
  assert.equal(payload.item.sourceLibraryId,'social:'+payload.item.sourceUrl.split('/').at(-1));
  assert.equal(payload.input.allowedHashtags.length,5);
  assert.match(payload.instructions,/沿用已設定規則/);assert.match(payload.instructions,/不得補點子/);
  assert.match(payload.instructions,/SKIP/);
 }
 await ai(env,'/api/runner/heartbeat',{healthy:true});
 for(let n=0;n<jobs.length;n++){
  const {job}=await ai(env,'/api/runner/claim',{});
  assert.ok(job);
  await ai(env,'/api/runner/finish',{...job,text:job.input.source,model:'fixture-model'});
 }
 const items=await readCollection(env,'items'),workflows=await readCollection(env,'workflows'),accounts=await readCollection(env,'accounts');
 assert.equal(items.filter(i=>i.status==='ready').length,4);
 const plan=readySlotPlan(items,workflows,accounts,new Map([['main_publisher',[]],['archived_account',[]]]),{now:Date.parse('2026-12-03T10:10:00Z')});
 assert.equal(plan.length,4);
 for(const p of plan){
  const item=items.find(i=>i.id===p.id),minute=new Date(p.dueAt).getUTCMinutes();
  assert.equal(new Date(p.dueAt).getUTCHours(),11);
  assert.ok(item.accountId==='main_publisher'?minute<=15:minute>=15&&minute<=45);
  assert.equal(p.spreadScheduledAt,p.dueAt);
 }
 assert.equal(new Set(plan.map(p=>p.dueAt)).size,4);
 assert.equal((await enqueuePostingSources(env)).queued,0);
 // Sent inventory frees space; the same account uses a new source, never redrafts a used one.
 sql.prepare("UPDATE objects SET data=json_set(data,'$.status','sent') WHERE kind='items' AND id LIKE 'ui:ai:%'").run();
 assert.equal((await enqueuePostingSources(env)).queued,2);assert.equal((await enqueuePostingSources(env)).queued,2);
 const all=sql.prepare('SELECT payload FROM ai_jobs').all().map(r=>JSON.parse(r.payload));
 for(const id of ['main_publisher','archived_account'])assert.equal(new Set(all.filter(p=>p.item.accountId===id).map(p=>p.item.sourceUrl)).size,4);
 assert.equal(new Set(all.map(p=>p.item.sourceUrl)).size,8);
 assert.equal((await enqueuePostingSources(env)).queued,0);
});
test('refill respects workflow/account pause and opt-in, excludes invalid sources, recovers interrupted source insertion',async()=>{
 const {env,sql,seed}=setup();
 sql.prepare("UPDATE objects SET data=json_set(data,'$.config.sourceLibrary','off') WHERE kind='workflows' AND id='posting:main_publisher'").run();
 sql.prepare("INSERT INTO overrides VALUES('accounts','archived_account','{\"paused\":true}')").run();
 assert.equal((await enqueuePostingSources(env)).queued,0);
 sql.prepare('DELETE FROM overrides').run();
 seed('library',{id:'social:invalid',library:'social',views:600,text:'No real post URL',url:'https://example.com'});
 seed('items',{id:'source:archived_account:posting:archived_account:1',accountId:'archived_account',workflowId:'posting:archived_account',kind:'post',sourceText:'durably imported original',sourceUrl:'https://x.com/public/status/1',text:'',status:'review'});
 assert.equal((await enqueuePostingSources(env)).queued,2);
 assert.equal(sql.prepare("SELECT count(*) n FROM ai_jobs WHERE item_id='source:archived_account:posting:archived_account:1'").get().n,1);
 assert.equal((await enqueuePostingSources(env)).queued,0);
});
test('parallel cron ticks serialize reservations and all previous job states block cross-account originals and copies',async()=>{
 const {env,sql,seed}=setup();
 for(const [n,state] of [[1,'waiting'],[2,'failed'],[3,'done']])sql.prepare('INSERT INTO ai_jobs(id,item_id,state,created,payload) VALUES(?,?,?,?,?)').run('old:'+n,'old:'+n,state,'2026-12-01',JSON.stringify({item:{accountId:'main_publisher',workflowId:'other-posting',kind:'post',sourceUrl:'https://x.com/public/status/'+n},input:{source:`真實原帖${n}。认识有趣的朋友。\n\n#蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关`}}));
 seed('library',{id:'social:copy',library:'social',views:600,text:'真實原帖1。认识有趣的朋友。 #别的标签',author:'public',url:'https://x.com/public/status/99',capturedAt:'2026-12-03'});
 const results=await Promise.all([enqueuePostingSources(env),enqueuePostingSources(env)]);
 assert.equal(results.reduce((n,r)=>n+r.queued,0),2);
 assert.ok(results.some(r=>r.reason==='refill-busy'));
 await enqueuePostingSources(env);
 const fresh=sql.prepare("SELECT payload FROM ai_jobs WHERE id NOT LIKE 'old:%'").all().map(r=>JSON.parse(r.payload));
 assert.equal(fresh.length,4);assert.equal(new Set(fresh.map(p=>p.item.sourceUrl)).size,4);
 assert.ok(fresh.every(p=>![1,2,3,99].includes(Number(p.item.sourceUrl.split('/').at(-1)))));
 assert.equal((await enqueuePostingSources(env)).queued,0);
});
test('existing Buffer-origin scheduled and waiting inventory counts as stock and full stock avoids source provenance reads',async()=>{
 const {env,sql,seed}=setup();
 for(let n=0;n<90;n++)seed('items',{id:'buffer:'+n,workflowId:'posting:main_publisher',accountId:'main_publisher',kind:'post',text:'原有庫存'+n,status:n<6?'scheduled':'waiting',dueAt:'2026-12-04T11:00:00Z',batch:'posts.json',bufferPostId:n<6?'remote:'+n:undefined,evidence:[{source:'buffer',id:'remote:'+n}]});
 assert.equal((await enqueuePostingSources(env)).queued,2);
 const jobs=sql.prepare('SELECT payload FROM ai_jobs').all().map(r=>JSON.parse(r.payload));assert.ok(jobs.every(p=>p.item.accountId==='archived_account'));
 let reads=0;const prepare=env.DB.prepare;
 env.DB.prepare=q=>{if(q.includes("kind='library'")||q.includes("$.input.source"))reads++;return prepare(q)};
 assert.equal((await enqueuePostingSources(env)).queued,0);assert.equal(reads,0);
});
test('stale uncertain rows stop consuming stock while confirmed future posts remain stock and uncertain sources stay blocked',async()=>{
 const {env,sql,seed}=setup(),stale='2026-12-01T00:00:00.000Z';
 for(const [n,status] of [[1,'unknown'],[2,'dispatching'],[3,'sending']])seed('items',{id:'uncertain:'+n,accountId:'main_publisher',workflowId:'posting:main_publisher',kind:'post',status,text:'仍需人工確認的稿件',sourceUrl:'https://x.com/public/status/'+n,sourceText:`真實原帖${n}。认识有趣的朋友。`,createdAt:stale,updatedAt:stale});
 seed('items',{id:'confirmed:future',accountId:'main_publisher',workflowId:'posting:main_publisher',kind:'post',status:'scheduled',text:'已確認的未來貼文',dueAt:'2099-12-01T11:00:00.000Z'});
 assert.equal((await enqueuePostingSources(env)).queued,2);
 assert.equal((await enqueuePostingSources(env)).queued,1);
 const created=sql.prepare("SELECT payload FROM ai_jobs WHERE item_id LIKE 'source:%'").all().map(r=>JSON.parse(r.payload));
 assert.equal(created.filter(p=>p.item.accountId==='main_publisher').length,1);
 assert.ok(created.every(p=>![1,2,3].includes(Number(p.item.sourceUrl.split('/').at(-1)))));
});
test('single publisher keeps ordered sources and refill uses at most two jobs per invocation',async()=>{
 const {env,sql}=setup();sql.prepare("UPDATE objects SET data=json_set(data,'$.paused',json('true')) WHERE kind='workflows' AND id='posting:archived_account'").run();
 assert.equal((await enqueuePostingSources(env)).queued,2);
 const ids=sql.prepare('SELECT payload FROM ai_jobs ORDER BY id').all().map(r=>JSON.parse(r.payload).item.sourceLibraryId);
 assert.deepEqual(ids,['social:1','social:2']);assert.equal((await enqueuePostingSources(env)).queued,0);
});
test('low and missing views cannot feed originals, aggregate hashtags or already queued generation',async()=>{
 const {env,sql}=setup();
 sql.prepare("UPDATE objects SET data=json_set(data,'$.views',299,'$.text','交個朋友 #低流量獨有') WHERE kind='library' AND id='social:1'").run();
 sql.prepare("UPDATE objects SET data=json_remove(json_set(data,'$.text','交個朋友 #缺數字獨有'),'$.views') WHERE kind='library' AND id='social:2'").run();
 assert.equal((await enqueuePostingSources(env)).queued,2);
 const jobs=sql.prepare('SELECT id,payload FROM ai_jobs ORDER BY id').all();
 for(const job of jobs){const p=JSON.parse(job.payload);assert.ok(!['social:1','social:2'].includes(p.item.sourceLibraryId));assert.ok(!p.input.allowedHashtags.includes('低流量獨有'));assert.ok(!p.input.allowedHashtags.includes('缺數字獨有'));}
 await ai(env,'/api/runner/heartbeat',{healthy:true});
 const {job}=await ai(env,'/api/runner/claim',{});
 const claimed=JSON.parse(sql.prepare('SELECT payload FROM ai_jobs WHERE id=?').get(job.id).payload);
 sql.prepare("UPDATE objects SET data=json_set(data,'$.views',299) WHERE kind='library' AND id=?").run(claimed.item.sourceLibraryId);
 await assert.rejects(ai(env,'/api/runner/finish',{...job,text:'交友完成稿'}),{status:409});
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items' AND id LIKE 'ui:ai:%'").get().n,0);
 // Unclaimed jobs are rejected before the runner receives an old low-view source.
 sql.prepare("UPDATE objects SET data=json_remove(data,'$.views') WHERE kind='library'").run();
 assert.equal((await ai(env,'/api/runner/claim',{})).job,null);
});
