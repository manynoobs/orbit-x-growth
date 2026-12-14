import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {runner} from './runner.js';
import {ai,fallback} from './ai.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){sql.exec('BEGIN');try{const out=[];for(const s of q)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 const seed=(kind,v)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 const env={DB,AI_SEAL:'test seal',DEEPSEEK_DAILY_LIMIT:'1'};
 seed('workflows',{id:'draft-review',enabled:true,paused:false,schedulerOwner:'platform',accountId:'main_publisher'});
 seed('accounts',{id:'main_publisher',rules:[{find:'舊',replace:'新'}],rulesVersion:1});
 return {env,sql,seed};
}
const record={root_id:'123',root:{body:'原帖'},draft:{text:'舊稿',source_body:'來源'},status:'sent',replies:[{id:'456',parent:'123',body:'完整直接留言',handle:'public'},{id:'789',parent:'456',body:'nested'}]};
test('review import forces review, preserves direct evidence, and is idempotent',async()=>{
 const {env,sql}=setup();await runner(env,'/api/runner/reviews',{records:[record]});
 let row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 assert.equal(row.status,'review');assert.equal(row.directReplies.length,1);assert.equal(row.directReplies[0].body,'完整直接留言');
 row.text='人工修改';row.status='approved';sql.prepare("UPDATE objects SET data=? WHERE kind='items'").run(JSON.stringify(row));
 await runner(env,'/api/runner/reviews',{records:[record]});
 assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data).text,'人工修改');
});
test('draft requires healthy heartbeat; stale finish fails; output is ready without editorial approval',async()=>{
 const {env,sql}=setup();await runner(env,'/api/runner/reviews',{records:[record]});
 await runner(env,'/api/runner/enqueue-reviews',{});assert.equal(sql.prepare('SELECT count(*) AS n FROM ai_jobs').get().n,0);
 await runner(env,'/api/runner/reviews',{records:[{...record,root_id:'456',replies:record.replies.map(r=>({...r,parent:'456'})),draft:{text:''}}]});
 await runner(env,'/api/runner/enqueue-reviews',{});await runner(env,'/api/runner/enqueue-reviews',{});
 assert.equal(sql.prepare('SELECT count(*) AS n FROM ai_jobs').get().n,1);
 assert.equal((await ai(env,'/api/runner/claim',{})).job,null);
 await ai(env,'/api/runner/heartbeat',{healthy:true});const {job}=await ai(env,'/api/runner/claim',{});
 assert.equal(job.input.directReplies[0].body,'完整直接留言');
 await assert.rejects(ai(env,'/api/runner/finish',{...job,lease:'wrong',text:'舊'}),e=>e.status===409);
 await ai(env,'/api/runner/finish',{...job,text:'舊稿'});
 const draft=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id=?").get('ui:ai:'+job.id).data);
 assert.equal(draft.status,'ready');assert.equal(draft.text,'新稿');assert.equal(draft.publishedId,undefined);
});
test('collect leasing respects pause and cannot double claim or finish stale lease',async()=>{
 const {env,sql,seed}=setup();seed('runs',{id:'r',workflowId:'draft-review',type:'collect',status:'waiting',at:'2026-01-01'});
 sql.prepare("INSERT INTO overrides VALUES('workflows','draft-review',?)").run('{"paused":true}');
 assert.equal((await runner(env,'/api/runner/claim-control',{})).job,null);
 sql.prepare('DELETE FROM overrides').run();const {job}=await runner(env,'/api/runner/claim-control',{});
 assert.equal(job.id,'r');assert.equal((await runner(env,'/api/runner/claim-control',{})).job,null);
 await assert.rejects(runner(env,'/api/runner/finish-control',{id:'r',lease:'wrong'}),e=>e.status===409);
 await runner(env,'/api/runner/finish-control',{id:'r',lease:job.lease});
 assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='r'").get().data).status,'success');
});
test('Codex failure invokes configured fallback even with heartbeat, monthly USD budget stops subsequent calls',async()=>{
 const {env,sql}=setup();await ai(env,'/api/ai/settings',{fallback:true,key:'fixture-deepseek-key',monthlyBudgetUsd:0.04});
 await runner(env,'/api/runner/reviews',{records:[record]});await ai(env,'/api/ai/draft',{itemId:'review:123'});
 await ai(env,'/api/runner/heartbeat',{healthy:true});const {job}=await ai(env,'/api/runner/claim',{});await ai(env,'/api/runner/finish',{...job,error:true});
 let calls=0;const original=globalThis.fetch;globalThis.fetch=async()=>{calls++;return {ok:true,json:async()=>({choices:[{message:{content:'待審備援'}}]})}};
 try{await fallback(env);assert.equal(calls,1);env.DB.prepare("UPDATE private_settings SET value=(SELECT value FROM private_settings WHERE name LIKE 'ds-month:%') WHERE name='ds-monthly-budget'").run();await ai(env,'/api/ai/draft',{itemId:'review:123'});sql.prepare("UPDATE private_settings SET value='2020-01-01' WHERE name='codex-heartbeat'").run();await fallback(env);assert.equal(calls,1)}finally{globalThis.fetch=original}
 assert.equal(sql.prepare("SELECT count(*) AS n FROM objects WHERE kind='items' AND json_extract(data,'$.status')='sent'").get().n,0);
});

test('fallback disabled by default zero monthly budget and usage settles conservative reservation',async()=>{
 const {env,sql}=setup();await ai(env,'/api/ai/settings',{fallback:true,key:'fixture-deepseek-key'});
 await runner(env,'/api/runner/reviews',{records:[record]});await ai(env,'/api/ai/draft',{itemId:'review:123'});
 let calls=0;const original=globalThis.fetch;globalThis.fetch=async()=>{calls++;return {ok:true,json:async()=>({usage:{prompt_tokens:100,completion_tokens:10},choices:[{message:{content:'待審'}}]})}};
 try{
  await fallback(env);assert.equal(calls,0);
  await ai(env,'/api/ai/settings',{fallback:true,monthlyBudgetUsd:1});await fallback(env);assert.equal(calls,1);
  const status=await ai(env,'/api/ai/status',{});assert.equal(status.monthlyReservedUsd,0.000042);assert.equal(status.monthlyBudgetUsd,1);
 }finally{globalThis.fetch=original}
});

test('dynamic sources keep provenance and imported rules reach drafting instructions',async()=>{
 const {env,sql,seed}=setup();
 seed('workflows',{id:'promo',enabled:true,paused:false,schedulerOwner:'platform',accountId:'main_publisher',config:{generationRules:[{source:'topic.md',text:'只能使用真實產品事實'}]}});
 const body={records:[{root_id:'432',root:{body:'完整來源'},root_url:'https://x.com/public/status/432',query:'AI'}],workflowId:'promo',accountId:'main_publisher'};
 await runner(env,'/api/runner/sources',body);await runner(env,'/api/runner/sources',body);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items'").get().n,1);
 const row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 assert.equal(row.evidence[0].query,'AI');assert.equal(row.sourceText,'完整來源');
 await runner(env,'/api/runner/enqueue-reviews',{});
 const payload=JSON.parse(sql.prepare('SELECT payload FROM ai_jobs').get().payload);
 assert.match(payload.instructions,/只能使用真實產品事實/);
 assert.equal(payload.input.source,'完整來源');
});

test('collector outcomes retain actual zero and partial counts and never store raw errors',async()=>{
 const {env,sql,seed}=setup();seed('runs',{id:'zero',workflowId:'draft-review',type:'collect',status:'waiting',at:'2026-01-01'});
 const {job}=await runner(env,'/api/runner/claim-control',{});
 await runner(env,'/api/runner/finish-control',{id:job.id,lease:job.lease,counts:{collected:0,imported:0}});
 let row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='zero'").get().data);
 assert.match(row.message,/取得來源 0 則；新增來源 0 則/);assert.equal(row.counts.drafted,undefined);assert.equal(row.lease,undefined);assert.equal(row.until,undefined);
 seed('runs',{id:'partial',workflowId:'draft-review',type:'collect',status:'waiting',at:'2026-01-02'});
 const claimed=await runner(env,'/api/runner/claim-control',{});
 await runner(env,'/api/runner/finish-control',{id:'partial',lease:claimed.job.lease,error:'secret-token',reason:'secret-token',counts:{collected:2,imported:1}});
 row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='partial'").get().data);
 assert.equal(row.status,'failed');assert.equal(row.counts.imported,1);assert.doesNotMatch(JSON.stringify(row),/secret-token/);
});

test('scheduled collector results are scoped to configured workflows and slots, idempotent, and allow pause after start',async()=>{
 const {env,sql,seed}=setup();
 const at=new Date(Date.now()-3600000),day=at.toISOString().slice(0,10),slotTime=at.toISOString().slice(11,16),slot='draft-review:'+day+':'+slotTime;
 sql.prepare("UPDATE objects SET data=json_set(data,'$.config',json(?)) WHERE kind='workflows' AND id='draft-review'").run(JSON.stringify({timezone:'UTC',scheduleSlots:[slotTime]}));
 const body={workflowId:'draft-review',slot,status:'success',counts:{collected:0,imported:0}};
 assert.equal((await runner(env,'/api/runner/collector-result',body)).duplicate,false);
 assert.equal((await runner(env,'/api/runner/collector-result',{...body,status:'failed'})).duplicate,true);
 let row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='runs'").get().data);
 assert.equal(row.status,'success');assert.equal(row.scheduledAt,day+'T'+slotTime+':00.000Z');assert.equal(row.counts.collected,0);
 await assert.rejects(runner(env,'/api/runner/collector-result',{...body,workflowId:'missing'}),e=>e.status===409);
 await assert.rejects(runner(env,'/api/runner/collector-result',{...body,slot:slot+'invalid'}),e=>e.status===409);
 await assert.rejects(runner(env,'/api/runner/collector-result',{...body,counts:{collected:-1}}),e=>e.status===400);
 seed('workflows',{id:'buffer-hourly',type:'buffer-hourly',schedulerOwner:'platform',config:{timezone:'UTC',scheduleSlots:[slotTime]}});
 await assert.rejects(runner(env,'/api/runner/collector-result',{...body,workflowId:'buffer-hourly',slot:'buffer-hourly:'+day+':'+slotTime}),e=>e.status===409);
 sql.prepare("DELETE FROM objects WHERE kind='runs'").run();
 sql.prepare("INSERT INTO overrides VALUES('workflows','draft-review',?)").run('{"paused":true,"enabled":false}');
 await runner(env,'/api/runner/collector-result',{...body,status:'failed',reason:'interrupted'});
 row=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='runs'").get().data);assert.match(row.message,/收集已中止/);
});

test('review import reports newly inserted count and preserves successful health on empty import',async()=>{
 const {env,sql}=setup();
 assert.equal((await runner(env,'/api/runner/reviews',{records:[record]})).imported,1);
 assert.equal((await runner(env,'/api/runner/reviews',{records:[record]})).imported,0);
 const health=sql.prepare("SELECT data FROM objects WHERE kind='settings' AND id='cloud-review-import'").get().data;
 await runner(env,'/api/runner/reviews',{records:[]});
 assert.equal(sql.prepare("SELECT data FROM objects WHERE kind='settings' AND id='cloud-review-import'").get().data,health);
 assert.equal(JSON.parse(health).received,1);
});

test('minimalist dashboard never exposes private leases and renders clean flow slider controls',()=>{
 const source=readFileSync(new URL('./public/app.js',import.meta.url),'utf8');
 assert.doesNotMatch(source,/private-lease/);
 assert.match(source,/function sliderCard\(w\)/);
 assert.match(source,/data-slider-form/);
});
