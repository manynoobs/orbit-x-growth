import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {commentAction,commentStatus,runComments,resetCommentBoundary} from './comment-service.js';
import {cliOwnerAction,cliRunner,normalizeCliThreads} from './comment-cli.js';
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
const approval={action:'comments-cli-connect',userId:'42',providerAuthorized:true,unattendedAuthorized:true,aiRepliesAuthorized:true};
async function connected(){const f=setup();await cliOwnerAction(f.env,approval);const p=await cliRunner(f.env,'/api/runner/comments-cli/prepare');await cliRunner(f.env,'/api/runner/comments-cli/verified',{generation:p.generation,user:{id:'42',username:'main_publisher'}});f.sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows'").run('{"enabled":true,"paused":false}');f.seed('items',{id:'post',kind:'post',accountId:'main_publisher',status:'sent',publishedId:'buffer-object-id',url:'https://x.com/main_publisher/status/11',sentAt:new Date(Date.now()-3600000).toISOString()});f.seed('library',{id:'social:123',library:'social',sourceId:'123',author:'friend',text:'藍 V 交朋友，來互關',url:'https://x.com/friend/status/123',views:600,metadata:{blueVerified:true},capturedAt:new Date().toISOString()});return f;}
const threads=()=>[{rootId:'11',detail:[{id:'11',author:{id:'42'}},{id:'123'}],search:[{id:'123',author:{id:'100'},text:'@main_publisher 請回覆我',createdAt:new Date(Date.now()+1000).toISOString()}]}];
test('owner authorization required; connect stays paused and credentials never returned',async()=>{const {env}=setup();await assert.rejects(cliOwnerAction(env,{...approval,unattendedAuthorized:false}));await cliOwnerAction(env,approval);const status=(await commentStatus(env)).workflows[0];assert.equal(status.enabled,false);assert.equal(status.code,'cli-identity-required');assert.equal(status.sendingAvailable,false);});
test('only intersecting verified owner thread members survive, no fabricated parent',()=>{const p=normalizeCliThreads(threads(),['11'],'42');assert.equal(p.data.length,1);assert.equal(p.data[0].referenced_tweets,undefined);assert.equal(normalizeCliThreads(threads(),['11'],'99').data.length,0);const t=threads();t[0].detail.pop();assert.equal(normalizeCliThreads(t,['11'],'42').data.length,0);});
test('CLI ingest drafts and reserves one reply; receipt persists; never duplicate',async()=>{const {env,sql,seed}=await connected();const cycle=await cliRunner(env,'/api/runner/comments-cli/cycle');assert.deepEqual(cycle.rootIds,[]);assert.equal(cycle.mode,'social-originals');const body={...cycle,user:cycle.expected,threads:[]};let r=await cliRunner(env,'/api/runner/comments-cli/ingest',body);assert.equal(r.result.drafted,1);seed('items',{id:'draft',sourceItemId:'x-original:main_publisher:123',workflowId:'x-comments',accountId:'main_publisher',text:'活人在此',model:'fixture'});r=await cliRunner(env,'/api/runner/comments-cli/ingest',body);assert.equal(r.task.text,'活人在此');await cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...r.task});await assert.rejects(cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...r.task}));await cliRunner(env,'/api/runner/comments-cli/receipt',{...r.task,publishedId:'999'});assert.equal((await cliRunner(env,'/api/runner/comments-cli/ingest',body)).task,null);assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-dispatch:main_publisher:123'").get().data).status,'sent');});
test('pause and stale generations block; revocation has accurate blocked status',async()=>{const {env,sql}=await connected(),cycle=await cliRunner(env,'/api/runner/comments-cli/cycle');await resetCommentBoundary(env,'x-comments');await assert.rejects(cliRunner(env,'/api/runner/comments-cli/ingest',{...cycle,user:cycle.expected,threads:[]}));await cliOwnerAction(env,{action:'comments-cli-disconnect'});assert.equal((await commentStatus(env)).workflows[0].code,'cli-authorization-required');assert.equal((await runComments(env)).sent,0);});
test('provider failure halts subsequent reads and sends until owner reconnect',async()=>{const {env}=await connected(),p=await cliRunner(env,'/api/runner/comments-cli/prepare');await cliRunner(env,'/api/runner/comments-cli/failed',{generation:p.generation,reason:'account-restricted'});await assert.rejects(cliRunner(env,'/api/runner/comments-cli/prepare'));await assert.rejects(cliRunner(env,'/api/runner/comments-cli/cycle'));const status=(await commentStatus(env)).workflows[0];assert.equal(status.code,'cli-provider-halted');assert.equal(status.sendingAvailable,false);});
test('quiet hours and STOP block reserved sends; unknown cannot retry',async()=>{const {env,sql,seed}=await connected(),cycle=await cliRunner(env,'/api/runner/comments-cli/cycle'),body={...cycle,user:cycle.expected,threads:[]};await cliRunner(env,'/api/runner/comments-cli/ingest',body);seed('items',{id:'draft',sourceItemId:'x-original:main_publisher:123',workflowId:'x-comments',accountId:'main_publisher',text:'活人在此',model:'fixture'});const {task}=await cliRunner(env,'/api/runner/comments-cli/ingest',body);sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows'").run('{"config":{"quietHours":"00:00–00:00 UTC"}}');await assert.rejects(cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...task}));sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows'").run('{"config":{"quietHours":""}}');seed('settings',{id:'x-optout:main_publisher:friend'});await assert.rejects(cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...task}));assert.equal((await cliRunner(env,'/api/runner/comments-cli/ingest',body)).task,null);});
async function twoWriters(){
 const f=await connected();
 f.seed('accounts',{id:'archived_account',handle:'@archived_account'});
 f.seed('workflows',{id:'x-comments-archived_account',type:'x-comments',accountId:'archived_account',enabled:false,paused:true,schedulerOwner:'platform',config:{quietHours:''}});
 const scope={workflowId:'x-comments-archived_account',accountId:'archived_account'};
 await cliOwnerAction(f.env,{...approval,...scope,userId:'84',enableAfterVerify:true});
 return {...f,scope};
}
const halfThreads=()=>[{rootId:'22',detail:[{id:'22',author:{id:'84'}},{id:'123'}],search:[{id:'123',author:{id:'100'},text:'@archived_account 請回覆我',createdAt:new Date(Date.now()+1000).toISOString()}]}];
test('per-writer plan respects individual authorization, pause and failed identity',async()=>{
 const {cliPlan,cliTickDue}=await import('./comment-cli.js');
 const {env,sql,scope}=await twoWriters();
 assert.equal(await cliTickDue(env),true);
 assert.deepEqual((await cliPlan(env)).workflows.map(w=>w.accountId).sort(),['archived_account','main_publisher']);
 const p=await cliRunner(env,'/api/runner/comments-cli/prepare',scope);
 assert.equal(p.accountId,'archived_account');assert.deepEqual(p.expected,{id:'84',username:'archived_account'});
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/verified',{...scope,generation:p.generation,user:{id:'42',username:'main_publisher'}}));
 assert.equal(await cliTickDue(env,scope),false);
 await cliOwnerAction(env,{...approval,...scope,userId:'84',enableAfterVerify:true});
 const reconnected=await cliRunner(env,'/api/runner/comments-cli/prepare',scope);
 p.generation=reconnected.generation;
 await cliRunner(env,'/api/runner/comments-cli/verified',{...scope,generation:p.generation,user:p.expected});
 sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows' AND id=?").run('{"paused":true}',scope.workflowId);
 assert.equal(await cliTickDue(env,scope),false);
 assert.deepEqual((await cliPlan(env)).workflows.map(w=>w.accountId),['main_publisher']);
 assert.equal((await cliPlan(env,{accountId:'archived_account'})).run,false);
 await assert.rejects(cliOwnerAction(env,{...approval,...scope,accountId:'main_publisher'}));
 await assert.rejects(cliOwnerAction(env,{...approval,...scope,providerAuthorized:false}));
 await cliOwnerAction(env,{action:'comments-cli-disconnect',...scope});
 assert.equal(await cliTickDue(env),true);
});
test('two writers isolate thread identity, operations, receipts and dedup for the same inbound ID',async()=>{
 const {env,seed,sql,scope}=await twoWriters();
 const p=await cliRunner(env,'/api/runner/comments-cli/prepare',{accountId:'archived_account'});
 await cliRunner(env,'/api/runner/comments-cli/verified',{...scope,generation:p.generation,user:p.expected});
 seed('items',{id:'half-post',kind:'post',accountId:'archived_account',status:'sent',url:'https://x.com/archived_account/status/22'});
 const lin=await cliRunner(env,'/api/runner/comments-cli/cycle');
 const half=await cliRunner(env,'/api/runner/comments-cli/cycle',scope);
 assert.deepEqual(lin.rootIds,[]);assert.deepEqual(half.rootIds,[]);
 assert.equal(normalizeCliThreads(halfThreads(),['22'],'84').data.length,0);
 assert.equal(normalizeCliThreads(halfThreads(),['22'],'84','archived_account').data.length,1);
 const spoof=halfThreads();spoof[0].search[0].text='@archived_account_extra 請回覆我';
 assert.equal(normalizeCliThreads(spoof,['22'],'84','archived_account').data.length,0);
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/ingest',{...half,user:lin.expected,threads:[]}));
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/ingest',{...lin,...scope,user:half.expected,threads:[]}));
 const bodies=[{...lin,user:lin.expected,threads:[]},{...half,user:half.expected,threads:[]}];
 const tasks=[];
 for(const [i,body] of bodies.entries()){
  if(i===1)sql.prepare("UPDATE objects SET data=json_set(data,'$.at',?) WHERE kind='settings' AND id='x-dispatch:main_publisher:123'").run(new Date(Date.now()-1200000).toISOString());
  const r=await cliRunner(env,'/api/runner/comments-cli/ingest',body);assert.equal(r.result.drafted,1);
  seed('items',{id:'draft-'+body.accountId,sourceItemId:'x-original:'+body.accountId+':123',workflowId:body.workflowId,accountId:body.accountId,text:'活人在此',model:'fixture'});
  tasks.push((await cliRunner(env,'/api/runner/comments-cli/ingest',body)).task);
  assert(tasks[i]);
  await assert.rejects(cliRunner(env,'/api/runner/comments-cli/authorize',{...bodies[1-i],...tasks[i]}));
  await cliRunner(env,'/api/runner/comments-cli/authorize',{...bodies[i],...tasks[i]});
  await assert.rejects(cliRunner(env,'/api/runner/comments-cli/receipt',{...tasks[i],workflowId:bodies[1-i].workflowId,publishedId:'999'}));
  await assert.rejects(cliRunner(env,'/api/runner/comments-cli/receipt',{...tasks[i],accountId:bodies[1-i].accountId,publishedId:'999'}));
  await cliRunner(env,'/api/runner/comments-cli/receipt',{...bodies[i],...tasks[i],publishedId:String(999+i)});
  assert.equal((await cliRunner(env,'/api/runner/comments-cli/ingest',bodies[i])).task,null);
  assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id=?").get('x-dispatch:'+bodies[i].accountId+':123').data).status,'sent');
 }
 assert.notEqual(tasks[0].id,tasks[1].id);
 // Reassigning a workflow cannot reuse the old writer's authorization.
 seed('workflows',{id:'x-comments',accountId:'archived_account',schedulerOwner:'platform',commentTransport:'twitter-cli',enabled:true});
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/prepare'));
});

test('generic future writer is supported and reader identities remain excluded',async()=>{
 const {env,seed}=setup();
 seed('accounts',{id:'future',handle:'futurewriter'});
 seed('workflows',{id:'future-comments',type:'x-comments',accountId:'future',schedulerOwner:'platform'});
 await cliOwnerAction(env,{...approval,workflowId:'future-comments',accountId:'future'});
 assert.equal((await cliRunner(env,'/api/runner/comments-cli/prepare',{workflowId:'future-comments'})).expected.username,'futurewriter');
 seed('accounts',{id:'reader',handle:'reader',role:'reader'});
 seed('workflows',{id:'reader-comments',type:'x-comments',accountId:'reader'});
 await assert.rejects(cliOwnerAction(env,{...approval,workflowId:'reader-comments'}));
});
test('only verified other-account originals are selected; old inbound jobs cannot send',async()=>{
 const {env,seed,sql}=await connected(),cycle=await cliRunner(env,'/api/runner/comments-cli/cycle'),body={...cycle,user:cycle.expected,threads:[]};
 const cursor=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-cursor:x-comments'").get().data);
 seed('items',{id:'x-inbound:main_publisher:old',workflowId:'x-comments',accountId:'main_publisher',generation:cursor.generation,inboundId:'900',authorId:'old',status:'automatic-pending'});
 seed('items',{id:'old-draft',sourceItemId:'x-inbound:main_publisher:old',workflowId:'x-comments',accountId:'main_publisher',text:'old',model:'fixture'});
 const base=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='social:123'").get().data);
 for(const [id,patch] of [['124',{metadata:{blueVerified:false}}],['125',{author:'main_publisher'}],['126',{author:'legacy_reader'}],['127',{kind:'reply'}],['128',{text:'hello'}]]){
  const author=patch.author||base.author;seed('library',{...base,...patch,id:'social:'+id,sourceId:id,url:'https://x.com/'+author+'/status/'+id});
 }
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/ingest',{...body,threads:threads()}));
 const r=await cliRunner(env,'/api/runner/comments-cli/ingest',body);assert.equal(r.result.drafted,1);assert.equal(r.task,null);
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
 const selected=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='x-original:main_publisher:123'").get().data);assert.equal(selected.sourceLibraryId,'social:123');assert.deepEqual(selected.directReplies,[]);
 await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,1);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE id LIKE 'x-dispatch:%'").get().n,0);
});

test('failed and excluded pending sources cannot starve the next original; archive lookup is bounded',async()=>{
 const {env,seed,sql}=await connected(),cycle=await cliRunner(env,'/api/runner/comments-cli/cycle'),body={...cycle,user:cycle.expected,threads:[]};
 const base=JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='social:123'").get().data);
 await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 sql.prepare("UPDATE ai_jobs SET state='failed'").run();
 for(let i=124;i<425;i++){
  seed('library',{...base,id:'social:'+i,sourceId:String(i),url:'https://x.com/friend/status/'+i});
  if(i<424)seed('settings',{id:'x-dispatch:main_publisher:'+i,status:'sent'});
 }
 let calls=0;const prepare=env.DB.prepare;env.DB.prepare=(...args)=>{calls++;return prepare(...args)};
 await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 assert(calls<45,'archive lookup issued '+calls+' queries');
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,2);
 assert(sql.prepare("SELECT 1 FROM objects WHERE id='x-original:main_publisher:424'").get());
 seed('library',{...base,id:'social:424',sourceId:'424',url:'https://x.com/friend/status/424',excluded:true});
 seed('library',{...base,id:'social:425',sourceId:'425',url:'https://x.com/friend/status/425'});
 await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 assert(sql.prepare("SELECT 1 FROM objects WHERE id='x-original:main_publisher:425'").get());
 assert.equal(sql.prepare('SELECT count(*) n FROM ai_jobs').get().n,3);
});

function cliConfig(sql){return JSON.parse(sql.prepare("SELECT value FROM private_settings WHERE name='x-cli:x-comments'").get().value);}
function expireRecovery(sql){const c=cliConfig(sql);c.retryAt=Date.now()-1;sql.prepare("UPDATE private_settings SET value=? WHERE name='x-cli:x-comments'").run(JSON.stringify(c));}
test('legacy unclassified failure cools down then requires whoami before new work',async()=>{
 const {cliPlan}=await import('./comment-cli.js');
 const {env,sql}=await connected(),p=await cliRunner(env,'/api/runner/comments-cli/prepare');
 const failure=await cliRunner(env,'/api/runner/comments-cli/failed',{generation:p.generation});
 assert.equal(failure.halted,false);assert(failure.retryAt>Date.now());
 assert.equal((await cliPlan(env)).run,false);
 assert.equal((await commentStatus(env)).workflows[0].code,'cli-recovering');
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/prepare'));
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/cycle'));
 const first=cliConfig(sql);await cliRunner(env,'/api/runner/comments-cli/failed',{generation:p.generation});assert.deepEqual(cliConfig(sql),first);
 expireRecovery(sql);assert.equal((await cliPlan(env)).run,true);
 await cliRunner(env,'/api/runner/comments-cli/prepare');
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/cycle'));
 await cliRunner(env,'/api/runner/comments-cli/verified',{generation:p.generation,user:p.expected});
 assert.equal((await commentStatus(env)).workflows[0].code,'cli-connected');
 const cycle=await cliRunner(env,'/api/runner/comments-cli/cycle');
 await cliRunner(env,'/api/runner/comments-cli/ingest',{...cycle,user:p.expected,threads:[]});
 assert.equal(cliConfig(sql).recoveryAttempts,0);
});
test('repeated failures back off within a fixed budget and never clear explicit pause',async()=>{
 const {cliPlan}=await import('./comment-cli.js');
 const {env,sql}=await connected(),p=await cliRunner(env,'/api/runner/comments-cli/prepare');
 for(let n=1;n<=6;n++){
  const before=Date.now(),r=await cliRunner(env,'/api/runner/comments-cli/failed',{generation:p.generation});
  assert.equal(cliConfig(sql).recoveryAttempts,n);
  assert.equal(r.halted,false);
  assert(r.retryAt>=before+Math.min(1800000,60000*2**(n-1)));expireRecovery(sql);
  await cliRunner(env,'/api/runner/comments-cli/verified',{generation:p.generation,user:p.expected});
 }
 assert.equal((await cliPlan(env)).run,true);
 const f=await connected(),q=await cliRunner(f.env,'/api/runner/comments-cli/prepare');
 await cliRunner(f.env,'/api/runner/comments-cli/failed',{generation:q.generation});expireRecovery(f.sql);
 f.sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows'").run('{"paused":true,"enabled":false}');
 assert.equal((await cliPlan(f.env)).run,false);
 await cliRunner(f.env,'/api/runner/comments-cli/verified',{generation:q.generation,user:q.expected});
 assert.equal((await cliPlan(f.env)).run,false);await assert.rejects(cliRunner(f.env,'/api/runner/comments-cli/cycle'));
});
test('recovery never retries an unknown send and stale failures cannot affect new authorization',async()=>{
 const {env,sql,seed}=await connected(),cycle=await cliRunner(env,'/api/runner/comments-cli/cycle'),body={...cycle,user:cycle.expected,threads:[]};
 await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 seed('items',{id:'draft',sourceItemId:'x-original:main_publisher:123',workflowId:'x-comments',accountId:'main_publisher',text:'活人在此',model:'fixture'});
 const {task}=await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 await cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...task});
 await cliRunner(env,'/api/runner/comments-cli/receipt',task);
 await cliRunner(env,'/api/runner/comments-cli/failed',{generation:cycle.generation});expireRecovery(sql);
 await cliRunner(env,'/api/runner/comments-cli/verified',{generation:cycle.generation,user:cycle.expected});
 assert.equal((await cliRunner(env,'/api/runner/comments-cli/ingest',body)).task,null);
 assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id=?").get(task.id).data).status,'unknown');
 await cliOwnerAction(env,approval);
 await assert.rejects(cliRunner(env,'/api/runner/comments-cli/failed',{generation:cycle.generation}));
 assert.equal(cliConfig(sql).halted,undefined);
});
