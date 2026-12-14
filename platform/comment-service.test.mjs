import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {commentAction,commentStatus,runComments,runNativeComments,resetCommentBoundary} from './comment-service.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){const out=[];for(const s of q)out.push(await s.run());return out;}};
 // Existing transport fixtures model drafts whose irregular wait has already elapsed.
 const seed=(kind,v)=>{
  sql.prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
  if(kind==='items'&&v.sourceItemId){
   const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items' AND id=?").get(v.sourceItemId).data);
   const timing={id:'x-comment-timing:'+v.accountId+':'+source.inboundId,generation:source.generation,dueAt:new Date(Date.now()-3600000).toISOString()};
   sql.prepare("INSERT OR REPLACE INTO objects VALUES('settings',?,?)").run(timing.id,JSON.stringify(timing));
  }
 };
 const env={DB,AI_SEAL:'fixture-seal',BUFFER_API_KEY:'fixture-buffer-key',LEGACY_COMMENTS_DISABLED:'verified'};
 seed('accounts',{id:'main_publisher',handle:'main_publisher',channelId:'c',organizationId:'o'});
 seed('workflows',{id:'x-comments',accountId:'main_publisher',enabled:true,paused:false,schedulerOwner:'platform',config:{quietHours:''}});
 return {env,sql,seed};
}
const connection={action:'comments-connect',accessToken:'fixture-official-user-token',userId:'42',providerAuthorized:true,billingAuthorized:true};
function network(t,mentions=[]){
 const calls=[];const original=globalThis.fetch;
 globalThis.fetch=async(url,options)=>{
  calls.push({url,options});
  const data=url.includes('users/me')?{data:{id:'42',username:'main_publisher'}}:url.includes('/mentions?')?{data:mentions}:url.endsWith('/tweets')?{data:{id:'999'}}:{data:{channel:{id:'c',name:'main_publisher',service:'twitter',organizationId:'o',isDisconnected:false},__schema:{queryType:{fields:[{name:'posts'}]},mutationType:{fields:[{name:'createPost'}]}}}};
  return {ok:true,json:async()=>data};
 };t.after(()=>{globalThis.fetch=original});return calls;
}
const mention=(id='123',extra={})=>({id,author_id:'100',in_reply_to_user_id:'42',text:'請回覆我',created_at:new Date(Date.now()+1000).toISOString(),referenced_tweets:[{type:'replied_to',id:'11'}],...extra});
test('no connection performs only Buffer read verification, never publishing or drafting',async t=>{
 const {env,sql}=setup(),calls=network(t);const result=await runComments(env);
 assert.equal(result.sent,0);assert.equal(result.workflows[0].code,'buffer-community-api-unavailable');assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,0);
 assert(calls.every(c=>c.url==='https://api.buffer.com'&&!JSON.parse(c.options.body).query.startsWith('mutation')));
});
test('explicit provider billing approval required before any official API call, secrets sealed and hidden',async t=>{
 const {env,sql}=setup(),calls=network(t);
 await assert.rejects(commentAction(env,{...connection,billingAuthorized:false}));assert.equal(calls.length,0);
 await commentAction(env,connection);assert(!sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get().value.includes(connection.accessToken));
 assert(!JSON.stringify(await commentStatus(env)).includes(connection.accessToken));
});
test('owner API and billing consent are sufficient; obsolete approval status is cleared by verification',async t=>{
 const {env,sql}=setup();network(t);await commentAction(env,connection);
 const privateValue=sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get().value;
 assert(!privateValue.includes('aiApprovalReference'));
 let status=(await commentStatus(env)).workflows[0];assert.equal(status.status,'ready');assert.equal(status.sendingAvailable,true);assert.equal(status.connection.aiApprovalProvided,undefined);
 sql.prepare("INSERT OR REPLACE INTO objects VALUES('settings','comments:x-comments',?)").run(JSON.stringify({id:'comments:x-comments',status:'blocked',code:'x-ai-approval-required',message:'尚缺 X 對 AI 自動回覆的書面批准。'}));
 status=(await commentStatus(env)).workflows[0];assert.equal(status.status,'ready');assert.equal(status.code,'x-connected');assert(!status.message.includes('批准'));assert(!JSON.stringify(status).includes('x-ai-approval-required'));assert(!status.automationRequirements.some(x=>x.includes('批准')));
 const verified=await commentAction(env,{action:'comments-verify'});assert.equal(verified.comment.status,'ready');assert(!verified.message.includes('批准'));
});
test('official inbound to AI job to actual reply fixture; repeat cannot double-send',async t=>{
 const {env,sql,seed}=setup(),messages=[mention()],calls=network(t,messages);
 await commentAction(env,connection);const first=await runComments(env);assert.equal(first.drafted,1);assert.equal(first.sent,0);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 seed('items',{id:'ui:ai:fixture',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'你好，一起加油',model:'fixture-model',status:'review'});
 const second=await runComments(env);assert.equal(second.sent,1);await runComments(env);
 const sends=calls.filter(c=>c.url.endsWith('/tweets'));assert.equal(sends.length,1);
 const request=JSON.parse(sends[0].options.body);assert.equal(request.reply.in_reply_to_tweet_id,'123');assert(request.text.includes('STOP'));
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
});
test('opt-out blocks pending send; old mentions, self, and mere mentions never draft',async t=>{
 const {env,sql,seed}=setup(),messages=[mention()],calls=network(t,messages);await commentAction(env,connection);await runComments(env);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 seed('items',{id:'draft',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'你好',model:'fixture-model'});
 messages.push(mention('124',{text:'@main_publisher STOP'}),mention('125',{author_id:'42'}),mention('126',{in_reply_to_user_id:'50'}),mention('127',{created_at:'2020-01-01T00:00:00Z'}));
 await runComments(env);assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,0);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
});
test('pause blocks all provider activity and cutover never activates workflow',async t=>{
 const {env,sql}=setup(),calls=network(t);await commentAction(env,{action:'comments-cutover'});
 assert.equal((await commentStatus(env)).workflows[0].enabled,false);const before=calls.length;await runComments(env);assert.equal(calls.length,before);
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,0);
});
test('send timeout is unknown and never retried',async t=>{
 const {env,sql,seed}=setup(),calls=network(t,[mention()]);await commentAction(env,connection);await runComments(env);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);seed('items',{id:'draft',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'hi',model:'fixture'});
 const upstream=globalThis.fetch;let attempts=0;globalThis.fetch=async(url,options)=>{if(url.endsWith('/tweets')){attempts++;throw Error('timeout secret should not leak');}return upstream(url,options);};
 await runComments(env);await runComments(env);assert.equal(attempts,1);
 assert.equal(JSON.parse(sql.prepare("SELECT json_patch(o.data, v.data) data FROM objects o JOIN overrides v USING(kind,id) WHERE o.id=?").get(source.id).data).status,'unknown');
});
test('arbitrary replies need opt-in; verified owner invitation is eligible',async t=>{
 const {env,sql}=setup();network(t,[mention('123',{text:'hello'})]);await commentAction(env,connection);await runComments(env);
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,0);
 const upstream=globalThis.fetch;globalThis.fetch=async(url,o)=>url.includes('/mentions?')?{ok:true,json:async()=>({data:[mention('124',{text:'hello'})],includes:{tweets:[{id:'11',author_id:'42',text:'Reply to receive an automated response'}]}})}:upstream(url,o);
 await runComments(env);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
});
test('boundary reset excludes pending drafts after resume',async t=>{
 const {env,sql,seed}=setup(),calls=network(t,[mention()]);await commentAction(env,connection);await runComments(env);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 seed('items',{id:'draft',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'hi',model:'fixture'});
 await resetCommentBoundary(env,'x-comments');await runComments(env);
 assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,0);
});
test('insert-before-draft crash recovers without duplicate job',async t=>{
 const {env,sql}=setup();network(t,[mention()]);await commentAction(env,connection);await runComments(env);
 sql.exec('DELETE FROM ai_jobs');await runComments(env);await runComments(env);
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
});
test('401,403,429 halt subsequent scheduled network calls until explicit verify',async t=>{
 const {env}=setup();network(t);await commentAction(env,connection);const upstream=globalThis.fetch;
 for(const status of [401,403,429]){
  let calls=0;globalThis.fetch=async()=>{calls++;return {ok:false,status}};
  await runComments(env);await runComments(env);assert.equal(calls,1);
  globalThis.fetch=upstream;await commentAction(env,{action:'comments-verify'});
 }
});
test('pagination preserves high watermark and defers sends until opt-outs checked',async t=>{
 const {env,sql}=setup();network(t);await commentAction(env,connection);const upstream=globalThis.fetch;let page=0;
 globalThis.fetch=async(url,o)=>{
  if(!url.includes('/mentions?'))return upstream(url,o);
  page++;if(page===1)return {ok:true,json:async()=>({data:[mention('200')],meta:{next_token:'next'}})};
  assert(url.includes('pagination_token=next'));assert(!url.includes('since_id=200'));
  return {ok:true,json:async()=>({data:[mention('100')]})};
 };
 await runComments(env);
 let cursor=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-cursor:x-comments'").get().data);assert.equal(cursor.sinceId,null);
 await runComments(env);cursor=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-cursor:x-comments'").get().data);
 assert.equal(cursor.sinceId,'200');assert.equal(cursor.nextToken,null);assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,2);
});
test('quiet hours, daily cap and interval suppress sends; success counts one item',async t=>{
 const {env,sql,seed}=setup(),calls=network(t,[mention()]);await commentAction(env,connection);await runComments(env);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 seed('items',{id:'draft',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'hi',model:'fixture'});
 const flow=config=>seed('workflows',{id:'x-comments',accountId:'main_publisher',enabled:true,schedulerOwner:'platform',config});
 flow({quietHours:'00:00–00:00 UTC'});await runComments(env);
 flow({quietHours:'',dailyLimit:0});await runComments(env);
 seed('settings',{id:'x-dispatch:main_publisher:other',at:new Date(Date.now()-1200000).toISOString()});
 flow({quietHours:'',intervalSeconds:3600});await runComments(env);assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,0);
 flow({quietHours:'',intervalSeconds:60});await runComments(env);
 assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,1);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items' AND json_extract(json_patch(o.data,coalesce(v.data,'{}')),'$.status')='sent'").get().n,1);
});

function nativeWriters(){
 const fixture=setup(),{seed}=fixture;
 const writers=['main_publisher','archived_account'].map((id,index)=>{
  const workflow={id:'native-'+id,accountId:id,commentTransport:'twitter-cli',enabled:true,schedulerOwner:'platform',config:{quietHours:''}};
  const account={id,handle:id},cursor={id:'x-cursor:'+workflow.id,generation:'generation-'+id,startAt:new Date(Date.now()-3600000).toISOString()};
  const inboundId=String(200+index),itemId='x-inbound:'+id+':'+inboundId;
  seed('accounts',account);seed('workflows',workflow);seed('settings',cursor);
  seed('items',{id:itemId,workflowId:workflow.id,accountId:id,generation:cursor.generation,inboundId,authorId:'100',status:'automatic-pending'});
  seed('items',{id:'draft-'+id,sourceItemId:itemId,workflowId:workflow.id,accountId:id,text:'hello',model:'fixture'});
  return {workflow,account,c:{providerAuthorized:true,billingAuthorized:true,userId:String(42+index)}};
 });
 return {...fixture,writers};
}
test('native writers atomically share the gap and final rolling slot when interleaved',async()=>{
 for(const history of [0,399]){
  const {env,sql,seed,writers}=nativeWriters();
  for(let i=0;i<history;i++)seed('settings',{id:'x-dispatch:main_publisher:history-'+i,at:new Date(Date.now()-1200000).toISOString(),status:i%2?'sent':'unknown'});
  let arrived=0,release;const both=new Promise(resolve=>{release=resolve}),writes=[];
  const results=await Promise.all(writers.map(({workflow,account,c})=>runNativeComments(env,workflow,account,c,{
   connected:async()=>{if(++arrived===2)release();await both;return true},
   request:async(_token,_path,write)=>{if(!write)return {data:[]};writes.push(account.id);return {deferred:true}},
  })));
  assert.equal(arrived,2);assert.equal(writes.length,1);assert(results.every(r=>r.status==='ready'));
  assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='settings' AND id LIKE 'x-dispatch:%'").get().n,history+1);
  assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE json_extract(data,'$.transport')='twitter-cli'").get().n,1);
 }
});
test('native shared budget includes old main_publisher attempts and tagged second-writer attempts',async()=>{
 for(const prior of ['legacy-gap','legacy-cap','native-gap']){
  const {env,seed,writers}=nativeWriters();let writes=0;
  const count=prior==='legacy-cap'?400:1;
  for(let i=0;i<count;i++)seed('settings',{id:'x-dispatch:'+(prior==='native-gap'?'archived_account':'main_publisher')+':history-'+i,status:'unknown',at:new Date(Date.now()-(prior==='legacy-cap'?120000:1000)).toISOString(),...(prior==='native-gap'?{transport:'twitter-cli'}:{})});
  const {workflow,account,c}=writers[prior==='native-gap'?0:1];
  await runNativeComments(env,workflow,account,c,{connected:async()=>true,request:async(_token,_path,write)=>{if(write)writes++;return {data:[]}}});
  assert.equal(writes,0,prior);
 }
});

test('actual reply waits for a persistent irregular time across repeated polls',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-05T10:00:00Z')});
 const {env,sql,seed}=setup(),calls=network(t,[mention()]);
 await commentAction(env,connection);await runComments(env);
 const source=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items'").get().data);
 seed('items',{id:'timed-draft',sourceItemId:source.id,workflowId:'x-comments',accountId:'main_publisher',text:'hello',model:'fixture'});
 sql.prepare("DELETE FROM objects WHERE id LIKE 'x-comment-timing:%'").run();
 await runComments(env);
 const timing=()=>JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-comment-timing:main_publisher:123'").get().data);
 const due=timing().dueAt;
 assert(Date.parse(due)>=Date.now()+90000&&Date.parse(due)<=Date.now()+510000);
 t.mock.timers.tick(30000);await runComments(env);assert.equal(timing().dueAt,due);
 assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,0);
 t.mock.timers.tick(Date.parse(due)-Date.now());await runComments(env);
 assert.equal(calls.filter(c=>c.url.endsWith('/tweets')).length,1);
});

test('timing differs by writer and inbound; known own posts defer persisted replies',async t=>{
 const {commentDue,commentDelaySeconds}=await import('./comment-timing.js');
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-05T10:00:00Z')});
 const {env,seed}=setup(),account={id:'main_publisher'},item={inboundId:'123',generation:'g'};
 const delay=commentDelaySeconds(account.id,item.inboundId);
 assert.notEqual(delay,commentDelaySeconds('archived_account',item.inboundId));
 assert.notEqual(delay,commentDelaySeconds(account.id,'124'));
 const first=await commentDue(env,account,item,null,60);
 seed('items',{id:'other-post',kind:'post',accountId:'future-publisher',status:'scheduled',dueAt:new Date(first).toISOString()});
 assert.ok(await commentDue(env,account,item,null,60)>=first+90000);
 seed('items',{id:'own-post',kind:'post',accountId:account.id,status:'scheduled',dueAt:new Date(first).toISOString()});
 const shifted=await commentDue(env,account,item,null,60);
 assert(shifted>=first+300000);
 t.mock.timers.tick(10000);assert.equal(await commentDue(env,account,item,null,60),shifted);
 // Overdue work must also avoid a post added since the previous poll.
 t.mock.timers.tick(shifted-Date.now()+600000);
 seed('items',{id:'new-post',kind:'post',accountId:account.id,status:'sent',sentAt:new Date().toISOString()});
 assert(await commentDue(env,account,item,null,60)>=Date.now()+300000);
});

test('successive attempts retain configured gap plus differing delays and reset by generation',async t=>{
 const {commentDue,commentDelaySeconds}=await import('./comment-timing.js');
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-05T10:00:00Z')});
 const {env,seed}=setup(),account={id:'main_publisher'},item={inboundId:'123',generation:'old'};
 seed('settings',{id:'x-comment-timing:main_publisher:123',generation:'old',dueAt:new Date(Date.now()-60000).toISOString()});
 const due=await commentDue(env,account,item,new Date().toISOString(),3600);
 assert.equal(due,Date.now()+(3600+commentDelaySeconds(account.id,'123'))*1000);
 const reset=await commentDue(env,account,{...item,generation:'new'},null,60);
 assert.equal(reset,Date.now()+commentDelaySeconds(account.id,'123')*1000);
});

test('legacy_reader reader never enters the automatic publishing or reply scheduler',async()=>{
 const {publicationEnabled}=await import('./queue-planner.js');
 const {env,sql,seed}=setup(),account={id:'legacy_reader',handle:'legacy_reader',role:'reader',channelId:'unused'};
 seed('accounts',account);
 seed('workflows',{id:'x-comments',accountId:account.id,type:'x-comments',enabled:true,schedulerOwner:'platform'});
 assert.equal(publicationEnabled({id:'post',enabled:true,schedulerOwner:'platform'},account),false);
 assert.equal((await runComments(env)).workflows.length,0);
 const result=await runNativeComments(env,{},account,{providerAuthorized:true,billingAuthorized:true},{request:()=>assert.fail('reader used as a writer')});
 assert.equal(result.sent,0);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='settings' AND id LIKE 'x-comment-timing:%'").get().n,0);
});
