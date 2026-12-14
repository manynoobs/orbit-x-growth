import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {action, processQueue, readCollection} from './ops.js';
import {addBufferLink} from './buffer-links.js';
// Every request is stubbed; this suite never reaches Buffer.
globalThis.fetch=async()=>({ok:true,json:async()=>({data:{posts:{edges:[],pageInfo:{hasNextPage:false}}}})});
const emptyQueue=()=>({ok:true,json:async()=>({data:{posts:{edges:[],pageInfo:{hasNextPage:false}}}})});
function setup() {
  const sql=new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id)); CREATE TABLE overrides(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id)); CREATE TABLE buffer_links(id TEXT PRIMARY KEY,provider_id TEXT UNIQUE,name TEXT,organizations TEXT,sealed_key TEXT);');
  const DB={prepare(query) { let args=[]; return {bind(...v){args=v;return this;},async all(){return {results:sql.prepare(query).all(...args)};},async first(){return sql.prepare(query).get(...args);},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}};},async batch(statements){sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());sql.exec('COMMIT');return results;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={DB,LEGACY_BUFFER_ACCOUNT:'account'}; const seed=(kind,data)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,data.id,JSON.stringify(data));
  seed('accounts',{id:'account',handle:'account',bufferConnectionId:'legacy',channelId:'channel',organizationId:'org'});
  seed('workflows',{id:'flow',enabled:true,schedulerOwner:'platform',configVersion:1,config:{keywords:['old']}});
  seed('workflows',{id:'legacy',enabled:true});
  seed('items',{id:'ui:one',accountId:'account',workflowId:'flow',kind:'post',text:'原文',status:'approved',schedulerOwner:'platform'});
  return {env,seed,sql};
}
const future=ms=>new Date(Date.now()+ms).toISOString();
const preview=env=>action(env,{action:'schedule-preview',ids:['ui:one'],startAt:future(3600000),endAt:future(7200000)});
test('prepared historical low-view sources and family descendants never create a future Buffer post',async()=>{
 const {env,seed,sql}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('library',{id:'social:99',library:'social',views:'299',url:'https://x.com/public/status/99',text:'原帖交朋友'});
 seed('items',{id:'root',accountId:'account',workflowId:'flow',kind:'post',status:'sent',sourceUrl:'https://x.com/public/status/99',text:'已發過的正文'});
 seed('items',{id:'prepared',accountId:'account',workflowId:'flow',kind:'post',status:'waiting',schedulerOwner:'platform',text:'準備好之後仍須檢查',dueAt:future(3600000),feedbackRootId:'root'});
 const original=globalThis.fetch;let creates=0;
 globalThis.fetch=async(_url,options)=>{if(JSON.parse(options.body).query.startsWith('mutation'))creates++;return emptyQueue();};
 try{await processQueue(env);assert.equal(creates,0);}finally{globalThis.fetch=original;}
 const items=await readCollection(env,'items');assert.equal(items.find(i=>i.id==='prepared').status,'excluded');
 assert.equal(items.find(i=>i.id==='root').status,'sent');
 assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='root'").get().data).text,'已發過的正文');
});
test('ineligible legacy stock is excluded before allocation without retrying Buffer failures',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('workflows',{id:'posting-social',accountId:'account',enabled:true,schedulerOwner:'platform',config:{sourceLibrary:'social'}});
 seed('library',{id:'social:low',library:'social',views:299});
 for(const [id,status,sourceLibraryId] of [['low','ready','social:low'],['unmapped','waiting',null],['buffer-failed','failed','social:low'],['buffer-unknown','unknown','social:low']]){
  seed('items',{id,accountId:'account',workflowId:'posting-social',kind:'post',text:'原文',status,schedulerOwner:'platform',sourceLibraryId,dueAt:status==='waiting'?future(3600000):null,error:status==='failed'?'Buffer rejected':null});
 }
 const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return emptyQueue();};
 try{assert.equal((await processQueue(env)).processed,0);assert.equal(requests,0);}finally{globalThis.fetch=original;}
 const items=await readCollection(env,'items');
 for(const id of ['low','unmapped']){const row=items.find(i=>i.id===id);assert.equal(row.status,'excluded');assert.equal(row.error,undefined);assert.equal(row.dueAt,undefined);assert.match(row.reason,/600 views/);}
 assert.equal(items.find(i=>i.id==='buffer-failed').status,'failed');assert.equal(items.find(i=>i.id==='buffer-failed').error,'Buffer rejected');
 assert.equal(items.find(i=>i.id==='buffer-unknown').status,'unknown');
 await assert.rejects(action(env,{action:'schedule-preview',ids:['low'],startAt:future(3600000),endAt:future(7200000)}),{status:409});
});
test('an hourly social refill can schedule drafts arriving in successive ticks',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('workflows',{id:'buffer-hourly',accountId:'account',enabled:true,schedulerOwner:'platform',config:{sourceLibrary:'social'}});
 seed('library',{id:'social:600',library:'social',views:600});
 const queue=[],original=globalThis.fetch;
 globalThis.fetch=async(_url,options)=>{
  const {query,variables}=JSON.parse(options.body);
  if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:queue.map(node=>({node})),pageInfo:{hasNextPage:false}}}})};
  const {text,dueAt}=variables.input,post={id:'buf'+queue.length,text,dueAt,status:'scheduled'};
  queue.push(post);return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post}}})};
 };
 try{
  for(const n of [1,2]){
   seed('items',{id:'hourly:'+n,sourceLibraryId:'social:600',accountId:'account',workflowId:'buffer-hourly',kind:'post',status:'waiting',schedulerOwner:'platform',text:'正文'+n,dueAt:future(3600000*n)});
   assert.equal((await processQueue(env)).processed,1);
  }
  assert.equal(queue.length,2);
 }finally{globalThis.fetch=original;}
});
test('edit preserves source data and makes the post ready without approval',async()=>{
  const {env,sql}=setup(); await action(env,{action:'item-save',id:'ui:one',text:'改後'});
  const [item]=await readCollection(env,'items'); assert.equal(item.text,'改後');assert.equal(item.status,'ready');
  assert.equal(JSON.parse(sql.prepare("SELECT data FROM objects WHERE id='ui:one'").get().data).text,'原文');
  await assert.rejects(action(env,{action:'item-save',id:'ui:one',text:'',dueAt:future(10000)}),e=>e.status===400);
});
test('scheduled items cannot be edited, approved or excluded',async()=>{
 const {env,seed}=setup();seed('items',{id:'old',status:'scheduled',text:'locked'});
 for(const name of ['item-save','item-approve','item-exclude']) await assert.rejects(action(env,{action:name,id:'old',text:'x'}),e=>e.status===409);
});
test('scope settings are versioned and do not alter inventory',async()=>{
 const {env}=setup(); const result=await action(env,{action:'workflow-config',id:'flow',version:1,patch:{keywords:['new']}});
 assert.equal(result.workflow.configVersion,2);assert.deepEqual(result.workflow.config.keywords,['new']);
 assert.equal((await readCollection(env,'items'))[0].status,'approved');
 assert.equal((await readCollection(env,'settings'))[0].previous.keywords[0],'old');
 await assert.rejects(action(env,{action:'workflow-config',id:'flow',version:1,patch:{keywords:['stale']}}),e=>e.status===409);
 await assert.rejects(action(env,{action:'workflow-config',id:'flow',version:2,patch:{schedulerOwner:'platform'}}),e=>e.status===400);
});
test('legacy controls cannot falsely claim external changes',async()=>{
 const {env}=setup();await assert.rejects(action(env,{action:'pause',id:'legacy'}),e=>e.status===409);
 const result=await action(env,{action:'pause',id:'flow'});assert.equal(result.workflow.enabled,false);assert.equal(result.externalScheduleChanged,false);
});
test('preview disperses inside the requested window and confirmation queues without live upload',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('items',{id:'ui:two',accountId:'account',workflowId:'flow',kind:'post',text:'二',status:'approved',schedulerOwner:'platform'});
 const start=Date.now()+3600000,end=start+3600000;
 const p=await action(env,{action:'schedule-preview',ids:['ui:one','ui:two'],startAt:new Date(start).toISOString(),endAt:new Date(end).toISOString()});
 assert.ok(Date.parse(p.plans[0].dueAt)>start&&Date.parse(p.plans[0].dueAt)<start+1800000);assert.ok(Date.parse(p.plans[1].dueAt)>start+1800000&&Date.parse(p.plans[1].dueAt)<end);
 const result=await action(env,{action:'schedule-confirm',previewId:p.previewId});assert.equal(result.queued,2);
 await assert.rejects(action(env,{action:'schedule-confirm',previewId:p.previewId}),e=>e.status===409);
 assert.equal((await readCollection(env,'items'))[0].status,'waiting');
});
test('preview invalidated by edit and default write switch blocks confirmation',async()=>{
 const {env}=setup();const p=await preview(env);
 await assert.rejects(action(env,{action:'schedule-confirm',previewId:p.previewId}),e=>e.status===409);
 env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 await action(env,{action:'item-save',id:'ui:one',text:'changed'});
 await assert.rejects(action(env,{action:'schedule-confirm',previewId:p.previewId}),e=>e.status===409);
});
test('scheduler never touches imported inventory or disabled workflows',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('items',{id:'old',status:'waiting',workflowId:'flow',dueAt:future(60000)});
 assert.equal((await processQueue(env)).processed,0);
 const p=await preview(env);await action(env,{action:'schedule-confirm',previewId:p.previewId});await action(env,{action:'pause',id:'flow'});
 assert.equal((await processQueue(env)).processed,0);
});
test('scheduler verifies Buffer response and only one concurrent worker uploads',async()=>{
 const {env}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only'; const p=await preview(env);await action(env,{action:'schedule-confirm',previewId:p.previewId});
 let calls=0;const original=globalThis.fetch;globalThis.fetch=async(url,options)=>{if(JSON.parse(options.body).query.startsWith('query Posts')) return emptyQueue();calls++;const {input}=JSON.parse(options.body).variables;assert.equal(input.mode,'customScheduled');return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'buffer-one',text:input.text,status:'scheduled',dueAt:input.dueAt}}}})};};
 try {await Promise.all([processQueue(env),processQueue(env)]);assert.equal(calls,1);assert.equal((await readCollection(env,'items'))[0].bufferPostId,'buffer-one');}finally{globalThis.fetch=original;}
});
test('unknown upload is quarantined and never retried automatically',async()=>{
 const {env}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';const p=await preview(env);await action(env,{action:'schedule-confirm',previewId:p.previewId});
 const original=globalThis.fetch;let calls=0;globalThis.fetch=async(url,options)=>{if(JSON.parse(options.body).query.startsWith('query Posts')) return emptyQueue();calls++;throw Error('network');};
 try {await processQueue(env);await processQueue(env);assert.equal(calls,1);assert.equal((await readCollection(env,'items'))[0].status,'unknown');}finally{globalThis.fetch=original;}
});
test('withdraw waits for Buffer confirmation; sync verifies actual sent state',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 seed('items',{id:'ui:scheduled',accountId:'account',workflowId:'flow',status:'scheduled',schedulerOwner:'platform',text:'原文',bufferPostId:'buffer-id'});
 const original=globalThis.fetch;globalThis.fetch=async(url,options)=>({ok:true,json:async()=>JSON.parse(options.body).query.startsWith('query')?{data:{post:{id:'buffer-id',text:'原文',status:'sent',channelId:'channel',sentAt:'2026-12-03T00:00:00Z',externalLink:'https://x.com/example/status/1'}}}:{data:{deletePost:{__typename:'MutationError'}}}});
 try {await assert.rejects(action(env,{action:'withdraw',ids:['ui:scheduled']}),e=>e.status===409);assert.equal((await readCollection(env,'items')).find(i=>i.id==='ui:scheduled').status,'scheduled');const synced=await action(env,{action:'sync'});assert.equal(synced.updated,1);assert.equal(synced.items[0].status,'sent');}finally{globalThis.fetch=original;}
});
test('account identity verification and workflow copy persist real channel metadata',async()=>{
 const {env}=setup();env.BUFFER_API_KEY='test-only';env.LEGACY_BUFFER_ACCOUNT='newuser';const original=globalThis.fetch;
 globalThis.fetch=async()=>({ok:true,json:async()=>({data:{channels:[{id:'second',name:'newuser',service:'twitter',isDisconnected:false}]}})});
 try {
 await assert.rejects(action(env,{action:'account-add',handle:'wrong',bufferConnectionId:'legacy',channelId:'second',organizationId:'org-new'}),e=>e.status===409);
 const {account}=await action(env,{action:'account-update',id:'account',handle:'@newuser',bufferConnectionId:'legacy',channelId:'second',organizationId:'org-new',queueLimit:7});assert.equal(account.queueLimit,7);
 const {workflow}=await action(env,{action:'workflow-create',name:'新增流程',accountId:account.id,templateId:'flow'});assert.equal(workflow.enabled,false);assert.deepEqual(workflow.config.keywords,['old']);
 }finally{globalThis.fetch=original;}
});
test('buffer cutover requires verified legacy disable and only adopts pending inventory',async()=>{
 const {env,seed}=setup();seed('workflows',{id:'buffer-hourly',enabled:true});seed('items',{id:'imported',workflowId:'buffer-hourly',status:'approved',dueAt:future(60000)});seed('items',{id:'sent',workflowId:'buffer-hourly',status:'sent'});
 await assert.rejects(action(env,{action:'buffer-cutover',id:'buffer-hourly'}),e=>e.status===409);
 env.LEGACY_BUFFER_DISABLED='verified';const result=await action(env,{action:'buffer-cutover',id:'buffer-hourly'});assert.equal(result.adopted,1);assert.equal((await readCollection(env,'items')).find(i=>i.id==='imported').schedulerOwner,'platform');assert.equal((await readCollection(env,'items')).find(i=>i.id==='sent').schedulerOwner,undefined);
});
test('remote queue collision shifts preview and confirmation rejects newly occupied slot',async()=>{
 const {env}=setup();env.BUFFER_API_KEY='test-only';env.ALLOW_BUFFER_WRITES='enabled';const original=globalThis.fetch;
 try {const p=await preview(env);globalThis.fetch=async()=>({ok:true,json:async()=>({data:{posts:{edges:[{node:{id:'busy',status:'scheduled',dueAt:p.plans[0].dueAt,text:'別篇'}}],pageInfo:{hasNextPage:false}}}})});
 await assert.rejects(action(env,{action:'schedule-confirm',previewId:p.previewId}),e=>e.status===409);
 }finally{globalThis.fetch=original;}
});
test('unknown upload reconciliation requires a unique remote text/time match',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='test-only';const due=future(60000);seed('items',{id:'ui:unknown',accountId:'account',workflowId:'flow',status:'unknown',text:'unknown text',dueAt:due});
 const post={id:'found',channelId:'channel',text:'unknown text',dueAt:due,status:'scheduled'};const original=globalThis.fetch;
 globalThis.fetch=async(url,options)=>({ok:true,json:async()=>({data:JSON.parse(options.body).query.startsWith('query Posts')?{posts:{edges:[{node:post}],pageInfo:{hasNextPage:false}}}:{post}})});
 try{const result=await action(env,{action:'sync'});assert.equal(result.updated,1);assert.equal(result.items[0].bufferPostId,'found');}finally{globalThis.fetch=original;}
});
test('hourly refill reserves short campaign headroom and respects eight-hour cadence',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='test-only';env.ALLOW_BUFFER_WRITES='enabled';seed('workflows',{id:'buffer-hourly',schedulerOwner:'platform',enabled:true});seed('items',{id:'hourly-imported',accountId:'account',workflowId:'buffer-hourly',status:'waiting',schedulerOwner:'platform',text:'hourly',dueAt:future(3600000)});seed('workflows',{id:'social30',enabled:true,schedulerOwner:'platform'});seed('items',{id:'short',accountId:'account',workflowId:'social30',status:'waiting'});
 const original=globalThis.fetch;let creates=0;const queue=Array.from({length:8},(_,i)=>({id:`busy${i}`,status:'scheduled',text:`other${i}`,dueAt:future((i+2)*3600000)}));
 globalThis.fetch=async(url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:queue.map(node=>({node})),pageInfo:{hasNextPage:false}}}})};creates++;return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'created',text:input.text,status:'scheduled',dueAt:input.dueAt}}}})};};
 try {assert.equal((await processQueue(env)).processed,0);assert.equal(creates,0);await action(env,{action:'item-exclude',id:'short'});assert.equal((await processQueue(env)).processed,1);assert.equal(creates,1);seed('items',{id:'hourly-two',accountId:'account',workflowId:'buffer-hourly',status:'waiting',schedulerOwner:'platform',text:'two',dueAt:future(3600000)});assert.equal((await processQueue(env)).processed,0);assert.equal(creates,1);}finally{globalThis.fetch=original;}
});
test('bulk rules keep edited local text ready and reject stale previews',async()=>{
 const {env}=setup();const p=await action(env,{action:'bulk-rules-preview',ids:['ui:one'],rules:[{find:'原',replace:'新'}]});assert.equal(p.plans[0].before,'原文');assert.equal(p.plans[0].text,'新文');
 const done=await action(env,{action:'bulk-rules-confirm',previewId:p.previewId});assert.equal(done.applied,1);assert.equal(done.items[0].text,'新文');assert.equal(done.items[0].status,'ready');
 await assert.rejects(action(env,{action:'bulk-rules-confirm',previewId:p.previewId}),e=>e.status===409);
 const stale=await action(env,{action:'bulk-rules-preview',ids:['ui:one'],rules:[{find:'新',replace:'舊'}]});await action(env,{action:'item-save',id:'ui:one',text:'另外'});await assert.rejects(action(env,{action:'bulk-rules-confirm',previewId:stale.previewId}),e=>e.status===409);
});
test('bulk scheduled update uses editPost only and preserves original dueAt',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='test-only';env.ALLOW_BUFFER_WRITES='enabled';const due=future(3600000);seed('items',{id:'ui:remote',kind:'post',accountId:'account',workflowId:'flow',schedulerOwner:'platform',text:'原文',status:'scheduled',dueAt:due,bufferPostId:'remote'});
 const p=await action(env,{action:'bulk-rules-preview',ids:['ui:remote'],rules:[{find:'原',replace:'新'}]});const original=globalThis.fetch;let text='原文',edits=0;
 globalThis.fetch=async(url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('mutation')){assert.ok(query.includes('editPost'));assert.deepEqual(input,{id:'remote',text:'新文'});edits++;text=input.text;return {ok:true,json:async()=>({data:{editPost:{__typename:'PostActionSuccess'}}})};}return {ok:true,json:async()=>({data:{post:{id:'remote',text,channelId:'channel',status:'scheduled',dueAt:due}}})};};
 try {const done=await action(env,{action:'bulk-rules-confirm',previewId:p.previewId});assert.equal(done.applied,1);assert.equal(done.items[0].dueAt,due);assert.equal(edits,1);}finally{globalThis.fetch=original;}
});
test('uncertain edit remains unknown, sync accepts only expected edit text and dueAt',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='test-only';env.ALLOW_BUFFER_WRITES='enabled';const due=future(3600000);seed('items',{id:'ui:remote',kind:'post',accountId:'account',workflowId:'flow',schedulerOwner:'platform',text:'原文',status:'scheduled',dueAt:due,bufferPostId:'remote'});
 const p=await action(env,{action:'bulk-rules-preview',ids:['ui:remote'],rules:[{find:'原',replace:'新'}]});const original=globalThis.fetch;let text='原文';
 globalThis.fetch=async(url,options)=>{if(JSON.parse(options.body).query.startsWith('mutation'))throw Error('lost response');return {ok:true,json:async()=>({data:{post:{id:'remote',text,channelId:'channel',status:'scheduled',dueAt:due}}})};};
 try {const done=await action(env,{action:'bulk-rules-confirm',previewId:p.previewId});assert.equal(done.applied,0);assert.equal(done.items[0].status,'unknown');let synced=await action(env,{action:'sync'});assert.equal(synced.updated,0);text='新文';synced=await action(env,{action:'sync'});assert.equal(synced.items[0].status,'scheduled');assert.equal(synced.items[0].text,'新文');}finally{globalThis.fetch=original;}
});
test('source Buffer sent state wins over stale platform scheduled/text/url overlays',async()=>{
 const {env,seed}=setup();seed('items',{id:'imported-sent',status:'sent',text:'actual sent',sentAt:'2026-12-03T00:00:00Z',url:'https://x.com/real'});
 await env.DB.prepare('INSERT INTO overrides VALUES(?,?,?)').bind('items','imported-sent',JSON.stringify({status:'waiting',text:'stale text',url:'https://x.com/stale'})).run();
 const item=(await readCollection(env,'items')).find(i=>i.id==='imported-sent');assert.equal(item.status,'sent');assert.equal(item.text,'actual sent');assert.equal(item.url,'https://x.com/real');
});
test('90 waiting posts with full queue use bounded D1 reads and paginate Buffer',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 for(let i=0;i<90;i++)seed('items',{id:`pending:${i}`,accountId:'account',workflowId:'flow',schedulerOwner:'platform',status:'waiting',text:`post${i}`,dueAt:future((i+1)*3600000)});
 let operations=0;const originalPrepare=env.DB.prepare.bind(env.DB);env.DB.prepare=(...args)=>{operations++;return originalPrepare(...args);};
 const original=globalThis.fetch;let pages=0;
 globalThis.fetch=async(url,options)=>{const {query,variables}=JSON.parse(options.body);assert.ok(query.startsWith('query Posts'));pages++;const nodes=pages===1?Array.from({length:100},(_,i)=>({id:`sent${i}`,text:'past',status:'sent'})):Array.from({length:10},(_,i)=>({id:`queued${i}`,text:'busy',status:'scheduled',dueAt:future((i+1)*86400000)}));if(pages===2)assert.equal(variables.after,'cursor');return {ok:true,json:async()=>({data:{posts:{edges:nodes.map(node=>({node})),pageInfo:{hasNextPage:pages===1,endCursor:'cursor'}}}})};};
 try{assert.equal((await processQueue(env)).processed,0);assert.equal(pages,2);assert.ok(operations<10,`D1 operations ${operations}`);}finally{globalThis.fetch=original;}
});
test('cutover adopts 90 rows with one bulk SQL statement',async()=>{
 const {env,seed}=setup();env.LEGACY_BUFFER_DISABLED='verified';seed('workflows',{id:'buffer-hourly'});for(let i=0;i<90;i++)seed('items',{id:`pending:${i}`,workflowId:'buffer-hourly',status:'approved',dueAt:future(60000)});
 let operations=0;const original=env.DB.prepare.bind(env.DB);env.DB.prepare=(...args)=>{operations++;return original(...args);};const result=await action(env,{action:'buffer-cutover',id:'buffer-hourly'});assert.equal(result.adopted,90);assert.ok(operations<10);
});

test('reader account setup and collection require no Buffer configuration',async()=>{
 const {env,seed}=setup();const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('must not use Buffer')};
 try {
 const {account}=await action(env,{action:'account-add',handle:'reader',role:'reader'});assert.equal(account.channelId,null);assert.equal(account.role,'reader');
 seed('workflows',{id:'draft-review',type:'collect',config:{keywords:['recent']}});
 const {workflow}=await action(env,{action:'workflow-create',accountId:account.id,templateId:'draft-review',name:'Read recent'});
 await action(env,{action:'workflow-toggle',id:workflow.id,enabled:true});
 const result=await action(env,{action:'run-now',id:workflow.id});assert.equal(result.run.type,'collect');assert.equal(result.run.accountId,account.id);assert.deepEqual(result.run.config.keywords,['recent']);
 await assert.rejects(action(env,{action:'run-now',id:workflow.id}),e=>e.status===409);
 }finally{globalThis.fetch=original;}
});
test('account rules affect future configuration and pending preview stays account scoped',async()=>{
 const {env,seed}=setup();seed('items',{id:'other',kind:'post',accountId:'other',status:'review',text:'原文'});
 const result=await action(env,{action:'account-rules-save',id:'account',version:1,rules:[{find:'原',replace:'新'}]});assert.equal(result.existingItemsChanged,false);assert.equal(result.account.rulesVersion,2);
 assert.equal((await readCollection(env,'items')).find(i=>i.id==='ui:one').text,'原文');
 const preview=await action(env,{action:'bulk-rules-preview',accountId:'account'});assert.equal(preview.plans.length,1);assert.equal(preview.plans[0].text,'新文');
 await assert.rejects(action(env,{action:'bulk-rules-preview',accountId:'account',ids:['other']}),e=>e.status===409);
 await assert.rejects(action(env,{action:'account-rules-save',id:'account',version:1,rules:[]}),e=>e.status===409);
});
test('retry binds only explicit failed collection jobs and refuses unknown uploads',async()=>{
 const {env,seed}=setup();seed('workflows',{id:'reader-flow',accountId:'account',type:'collect',schedulerOwner:'platform',enabled:true});
 seed('runs',{id:'failed',workflowId:'reader-flow',type:'collect',status:'failed'});
 seed('runs',{id:'unknown',workflowId:'reader-flow',type:'collect',status:'unknown'});
 await assert.rejects(action(env,{action:'retry',id:'reader-flow',runId:'unknown'}),e=>e.status===409);
 await assert.rejects(action(env,{action:'retry',id:'reader-flow'}),e=>e.status===409);
 const result=await action(env,{action:'retry',id:'reader-flow',runId:'failed'});assert.equal(result.run.retryOf,'failed');assert.equal(result.run.status,'waiting');
 await assert.rejects(action(env,{action:'retry',id:'reader-flow',runId:'failed'}),e=>e.status===409);
});
test('confirmed local reservations and ambiguous slots are distinct even without Buffer preview',async()=>{
 const {env,seed}=setup();const start=Date.now()+3600000,end=start+120000;
 seed('items',{id:'ambiguous',accountId:'account',status:'unknown',dueAt:new Date(start+60000).toISOString()});
 await assert.rejects(action(env,{action:'schedule-preview',ids:['ui:one'],startAt:new Date(start).toISOString(),endAt:new Date(end).toISOString()}),e=>e.status===409);
});
test('withdraw verifies identity and remote absence before reopening inventory',async()=>{
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='stub';
 seed('items',{id:'remote',accountId:'account',workflowId:'flow',schedulerOwner:'platform',status:'scheduled',text:'remote text',bufferPostId:'post'});
 const original=globalThis.fetch;let deleted=false;
 globalThis.fetch=async(url,options)=>{const {query}=JSON.parse(options.body);return {ok:true,json:async()=>({data:query.startsWith('mutation')?(deleted=true,{deletePost:{__typename:'DeletePostSuccess',id:'post'}}):{post:deleted?null:{id:'post',channelId:'channel',status:'scheduled',text:'remote text'}}})};};
 try {const result=await action(env,{action:'withdraw',ids:['remote']});assert.equal(result.withdrawn,1);assert.equal(result.items[0].status,'held');assert.equal(deleted,true);}finally{globalThis.fetch=original;}
});
test('one lost receipt holds only its own slot and still respects Buffer capacity on retry',async()=>{
 const {env,seed,sql}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='stub';
 sql.prepare("UPDATE objects SET data=json_set(data,'$.queueLimit',2) WHERE kind='accounts' AND id='account'").run();
 for(let i=0;i<3;i++)seed('items',{id:'wait'+i,accountId:'account',workflowId:'flow',schedulerOwner:'platform',status:'waiting',text:'text'+i,dueAt:future((i+1)*3600000)});
 const original=globalThis.fetch,attempted=[],accepted=[];
 globalThis.fetch=async(url,options)=>{
  const {query,variables:{input}}=JSON.parse(options.body);
  if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:accepted.map(node=>({node})),pageInfo:{hasNextPage:false}}}})};
  attempted.push(input.text);if(input.text==='text0')throw Error('response lost');
  const post={id:'p'+attempted.length,status:'scheduled',text:input.text,dueAt:input.dueAt};accepted.push(post);
  return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post}}})};
 };
 try{
  assert.equal((await processQueue(env)).processed,1);assert.deepEqual(attempted,['text0','text1']);
  assert.equal((await processQueue(env)).processed,0);assert.deepEqual(attempted,['text0','text1']);
  accepted[0].status='sent';
  assert.equal((await processQueue(env)).processed,1);assert.deepEqual(attempted,['text0','text1','text2']);
  assert.equal((await readCollection(env,'items')).find(i=>i.id==='wait0').status,'unknown');
 }finally{globalThis.fetch=original;}
});

test('new publishers cannot fall back to the original Buffer account',async()=>{
 const {env}=setup();env.BUFFER_API_KEY='legacy-only';const original=globalThis.fetch;let called=false;globalThis.fetch=async()=>{called=true;return emptyQueue()};
 try{await assert.rejects(action(env,{action:'account-add',handle:'new_identity',role:'publisher',channelId:'new',organizationId:'neworg'}),e=>[409,503].includes(e.status));assert.equal(called,false);}finally{globalThis.fetch=original;}
});
test('publishers cannot share an explicitly linked Buffer account',async()=>{
 const {env}=setup();env.BUFFER_API_KEY='legacy-only';const original=globalThis.fetch;
 globalThis.fetch=async()=>({ok:true,json:async()=>({data:{channels:[{id:'new',name:'another',service:'twitter'}]}})});
 try{await assert.rejects(action(env,{action:'account-add',handle:'another',role:'publisher',bufferConnectionId:'legacy',channelId:'new',organizationId:'another-org'}),e=>e.status===409);}finally{globalThis.fetch=original;}
});
test('collection submit is atomically deduplicated across concurrent calls',async()=>{
 const {env,seed}=setup();seed('workflows',{id:'reader-flow',accountId:'account',type:'collect',schedulerOwner:'platform',enabled:true});
 const results=await Promise.allSettled([action(env,{action:'run-now',id:'reader-flow'}),action(env,{action:'run-now',id:'reader-flow'})]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await readCollection(env,'runs')).length,1);
});

test('hourly cadence stays on fixed UTC refill boundary after delayed prior execution',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';
 const originalNow=Date.now,originalFetch=globalThis.fetch;Date.now=()=>Date.parse('2026-12-03T08:17:00Z');
 seed('workflows',{id:'buffer-hourly',schedulerOwner:'platform',enabled:true,lastRefillAt:'2026-12-03T00:18:00Z'});
 seed('items',{id:'hourly',accountId:'account',workflowId:'buffer-hourly',schedulerOwner:'platform',status:'waiting',text:'fixed window',dueAt:'2026-12-03T09:00:00Z'});
 let calls=0;globalThis.fetch=async(url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('query Posts'))return emptyQueue();calls++;return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'created',text:input.text,status:'scheduled',dueAt:input.dueAt}}}})}};
 try{assert.equal((await processQueue(env)).processed,1);assert.equal(calls,1);}finally{Date.now=originalNow;globalThis.fetch=originalFetch;}
});
test('shared publisher queue capacity stops at limit across workflows',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';
 seed('workflows',{id:'second-flow',schedulerOwner:'platform',enabled:true});
 for(let i=0;i<3;i++)seed('items',{id:'capacity'+i,accountId:'account',workflowId:i===0?'flow':'second-flow',schedulerOwner:'platform',status:'waiting',text:'capacity'+i,dueAt:future((i+1)*3600000)});
 const original=globalThis.fetch;let calls=0;globalThis.fetch=async(url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:Array.from({length:9},(_,i)=>({node:{id:'remote'+i,status:'scheduled',dueAt:future((i+10)*3600000)}})),pageInfo:{hasNextPage:false}}}})};calls++;return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'created',text:input.text,status:'scheduled',dueAt:input.dueAt}}}})}};
 try{assert.equal((await processQueue(env)).processed,1);assert.equal(calls,1);}finally{globalThis.fetch=original;}
});

test('new encrypted Buffer link controls only its exact publisher and queue calls',async()=>{
 const {env,seed}=setup();env.AI_SEAL='test-seal';env.ALLOW_BUFFER_WRITES='enabled';
 const original=globalThis.fetch;const key='separate-provider-test-key';let mutations=0;
 globalThis.fetch=async(url,options)=>{
   assert.equal(options.headers.Authorization,'Bearer '+key);const {query,variables}=JSON.parse(options.body);
   if(query.includes('account {'))return {ok:true,json:async()=>({data:{account:{id:'separate-provider',organizations:[{id:'separate-org'}]}}})};
   if(query.startsWith('query Channels'))return {ok:true,json:async()=>({data:{channels:[{id:'separate-channel',name:'newpublisher',service:'twitter'}]}})};
   if(query.startsWith('query Posts'))return emptyQueue();
   mutations++;const input=variables.input;return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'created-new',text:input.text,status:'scheduled',dueAt:input.dueAt}}}})};
 };
 try{
   const link=await addBufferLink(env,{name:'new publisher',key});
   const {account}=await action(env,{action:'account-add',handle:'newpublisher',role:'publisher',bufferConnectionId:link.id,channelId:'separate-channel',organizationId:'separate-org'});
   assert.equal(account.bufferConnectionId,link.id);
   seed('items',{id:'separate-waiting',accountId:account.id,workflowId:'flow',schedulerOwner:'platform',status:'waiting',text:'new account only',dueAt:future(3600000)});
   assert.equal((await processQueue(env)).processed,1);assert.equal(mutations,1);
 }finally{globalThis.fetch=original;}
});
test('cutover proves preexisting Buffer entries without recreating or rescheduling them',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.LEGACY_BUFFER_DISABLED='verified';
 seed('workflows',{id:'buffer-hourly',accountId:'account'});const due=future(3600000);
 seed('items',{id:'existing',workflowId:'buffer-hourly',accountId:'account',kind:'post',status:'scheduled',bufferPostId:'keep-id',text:'keep text',dueAt:due});
 const original=globalThis.fetch;let requests=0;globalThis.fetch=async(url,options)=>{const {query}=JSON.parse(options.body);assert.ok(query.startsWith('query Posts('));requests++;return {ok:true,json:async()=>({data:{posts:{edges:[{node:{id:'keep-id',channelId:'channel',text:'keep text',status:'scheduled',dueAt:due}}],pageInfo:{hasNextPage:false}}}})}};
 try{const result=await action(env,{action:'buffer-cutover',id:'buffer-hourly'});assert.equal(result.adoptedRemote,1);assert.equal(requests,1);const item=(await readCollection(env,'items')).find(i=>i.id==='existing');assert.equal(item.bufferPostId,'keep-id');assert.equal(item.dueAt,due);assert.equal(item.schedulerOwner,'platform');}finally{globalThis.fetch=original;}
});

test('hourly refill completes five plus three across cron chunks for original and cloned accounts',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';
 seed('accounts',{id:'second',handle:'account',bufferConnectionId:'legacy',organizationId:'org2',channelId:'channel2',queueLimit:8});
 seed('workflows',{id:'buffer-hourly',accountId:'account',schedulerOwner:'platform',enabled:true});
 seed('workflows',{id:'clone-hourly',accountId:'second',type:'buffer-hourly',schedulerOwner:'platform',enabled:true});
 // Original has two old entries; each account needs eight additions.
 const queues={channel:Array.from({length:2},(_,i)=>({id:'old'+i,status:'scheduled',dueAt:future((i+40)*3600000)})),channel2:[]};
 for(const [accountId,workflowId] of [['account','buffer-hourly'],['second','clone-hourly']])for(let i=0;i<8;i++)seed('items',{id:accountId+i,accountId,workflowId,schedulerOwner:'platform',status:'waiting',kind:'post',text:accountId+i,dueAt:future((i+1+(accountId==='second'?10:0))*3600000)});
 const original=globalThis.fetch;let creates=0;
 globalThis.fetch=async(url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:queues[input.filter.channelIds[0]].map(node=>({node})),pageInfo:{hasNextPage:false}}}})};creates++;const post={id:'created'+creates,status:'scheduled',text:input.text,dueAt:input.dueAt};queues[input.channelId].push(post);return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post}}})}};
 try{
   assert.equal((await processQueue(env)).processed,5);assert.equal((await readCollection(env,'workflows')).find(w=>w.id==='buffer-hourly').lastRefillBucket,undefined);
   assert.equal((await processQueue(env)).processed,5);assert.equal(queues.channel.length,10);
   assert.equal((await processQueue(env)).processed,5);assert.equal((await processQueue(env)).processed,1);
   assert.equal(queues.channel2.length,8);assert.equal(creates,16);assert.equal((await processQueue(env)).processed,0);
   for(const w of (await readCollection(env,'workflows')).filter(w=>['buffer-hourly','clone-hourly'].includes(w.id)))assert.equal(typeof w.lastRefillBucket,'number');
 }finally{globalThis.fetch=original;}
});
test('thirty-item confirmation uses bounded D1 calls and commits preview with inventory atomically',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';
 const itemIds=[];for(let i=0;i<30;i++){const id='batch'+i;itemIds.push(id);seed('items',{id,accountId:'account',workflowId:'flow',kind:'post',status:'approved',schedulerOwner:'platform',text:'post'+i})}
 let calls=0;const prepare=env.DB.prepare.bind(env.DB);env.DB.prepare=(...args)=>{calls++;return prepare(...args)};
 const p=await action(env,{action:'schedule-preview',ids:itemIds,startAt:future(3600000),endAt:future(31*3600000)});const previewCalls=calls;calls=0;
 assert.equal((await action(env,{action:'schedule-confirm',previewId:p.previewId})).queued,30);assert.ok(calls<20);assert.ok(previewCalls<15);
 assert.equal((await readCollection(env,'items')).filter(i=>i.schedulePreviewId===p.previewId).length,30);
});
test('social policy permits optional CTA while guarding tags and HTML without changing sent history',async()=>{
 const {env,seed}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';
 seed('workflows',{id:'social',accountId:'account',schedulerOwner:'platform',enabled:true,config:{contentPolicy:'social-footer'}});
 const valid='原帖內容\n\n#交友 #日常 #生活 #分享 #有关必回';
 seed('items',{id:'policy',accountId:'account',workflowId:'social',kind:'post',status:'review',schedulerOwner:'platform',text:valid});
 assert.equal((await action(env,{action:'item-approve',id:'policy'})).item.status,'approved');
 for(const text of ['正文 #a #b #c #d #A','正文\n关必回\n#a #b #c #d #a','<b>正文</b>\n#a #b #c #d #e']){
   await action(env,{action:'item-save',id:'policy',text});await assert.rejects(action(env,{action:'item-approve',id:'policy'}),e=>e.status===409);
 }
 await action(env,{action:'item-save',id:'policy',text:valid});await action(env,{action:'item-approve',id:'policy'});
 for(const ending of ['', '\n很高兴认识你们。', '\n关必回']) {
   await action(env,{action:'item-save',id:'policy',text:'原帖內容'+ending+'\n\n#a #b #c #d #e'});
   assert.equal((await action(env,{action:'item-approve',id:'policy'})).item.status,'approved');
 }
 assert.equal((await action(env,{action:'bulk-rules-preview',ids:['policy'],rules:[{find:'关必回\n',replace:''}]})).plans.length,1);
 seed('items',{id:'bad-wait',accountId:'account',workflowId:'social',kind:'post',status:'waiting',schedulerOwner:'platform',text:'bad',dueAt:future(3600000)});
 seed('items',{id:'historic',workflowId:'social',kind:'post',status:'sent',text:'historic without footer'});
 assert.equal((await processQueue(env)).processed,0);assert.equal((await readCollection(env,'items')).find(i=>i.id==='bad-wait').status,'failed');assert.equal((await readCollection(env,'items')).find(i=>i.id==='historic').text,'historic without footer');
});

test('all real one-hundred and thirty social drafts satisfy the shared footer policy',async()=>{
 const {env,seed}=setup();seed('workflows',{id:'social-real',config:{contentPolicy:'social-footer'}});
 let checked=0;for(const file of ['posts.json','social30.json'])for(const row of JSON.parse(readFileSync(new URL('../'+file,import.meta.url),'utf8'))){
   const id='real'+checked++;seed('items',{id,workflowId:'social-real',kind:'post',status:'review',text:row.text});
   assert.equal((await action(env,{action:'item-approve',id})).item.status,'approved');
 }
 assert.equal(checked,130);
});
test('failed confirmation transaction leaves preview reusable and no partial assignments',async()=>{
 const {env}=setup();env.BUFFER_API_KEY='stub';env.ALLOW_BUFFER_WRITES='enabled';const p=await preview(env);
 const prepare=env.DB.prepare.bind(env.DB);let failOnce=true;
 env.DB.prepare=(query)=>{const statement=prepare(query);if(query.includes("SELECT 'items',json_extract")){const run=statement.run;statement.run=async()=>{if(failOnce){failOnce=false;throw Error('transaction interrupted')}return run()}}return statement};
 await assert.rejects(action(env,{action:'schedule-confirm',previewId:p.previewId}),/transaction interrupted/);
 assert.equal((await readCollection(env,'settings')).find(i=>i.id===p.previewId).confirmed,false);assert.equal((await readCollection(env,'items'))[0].status,'approved');
 assert.equal((await action(env,{action:'schedule-confirm',previewId:p.previewId})).queued,1);
});

test('future imported posts from three new publishers receive persisted, distinct times across cron ticks',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-05T10:00:00Z')});
 const {env,seed}=setup();env.ALLOW_BUFFER_WRITES='enabled';env.BUFFER_API_KEY='test-only';
 const sent=[];
 const target='2026-12-06T12:00:00.000Z';
 for(const id of ['new-a','new-b','new-c']){
  seed('accounts',{id,handle:'account',organizationId:'org',channelId:id,bufferConnectionId:'legacy'});
  seed('workflows',{id:'launch-'+id,type:'custom-post',accountId:id,enabled:true,schedulerOwner:'platform',config:{timezone:'UTC',scheduleSlots:['12:00'],dailyLimit:1}});
  seed('items',{id:'import-'+id,workflowId:'launch-'+id,accountId:id,kind:'post',text:id,status:'waiting',schedulerOwner:'platform',dueAt:target});
 }
 const original=globalThis.fetch;
 globalThis.fetch=async(_url,options)=>{
  const {query,variables:{input}}=JSON.parse(options.body);
  if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:sent.filter(p=>p.channelId===input.filter.channelIds[0]).map(node=>({node})),pageInfo:{hasNextPage:false}}}})};
  const post={id:'buffer-'+input.channelId,channelId:input.channelId,status:'scheduled',text:input.text,dueAt:input.dueAt};
  sent.push(post);return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post}}})};
 };
 try {
  for(let tick=0;tick<4;tick++){await processQueue(env);t.mock.timers.tick(300000);}
  const rows=(await readCollection(env,'items')).filter(i=>i.id.startsWith('import-'));
  assert.equal(sent.length,3);assert.equal(new Set(sent.map(p=>p.dueAt)).size,3);
  assert.ok(rows.every(i=>i.status==='scheduled'&&i.spreadScheduledAt===i.dueAt&&i.dueAt.startsWith('2026-12-06T12:')));
 }finally{globalThis.fetch=original;}
});

test('a new publisher inherits CLI comment limits and stays paused',async()=>{
 const {env,seed}=setup();
 seed('workflows',{id:'x-comments',config:{dailyLimit:12,intervalSeconds:180,quietHours:'00:00–06:00 Asia/Hong_Kong'}});
 const {workflow}=await action(env,{action:'workflow-create',accountId:'account',templateId:'x-comments',name:'藍 V 交友留言'});
 assert.equal(workflow.commentTransport,'twitter-cli');
 assert.equal(workflow.accountId,'account');
 assert.equal(workflow.enabled,false);
 assert.equal(workflow.paused,true);
 assert.deepEqual(workflow.config,{dailyLimit:12,intervalSeconds:180,quietHours:'00:00–06:00 Asia/Hong_Kong'});
});

test('item-create adds manual post to ready queue and validates social-footer policy',async()=>{
 const {env,seed}=setup();
 seed('workflows',{id:'buffer-hourly',accountId:'account',enabled:true,schedulerOwner:'platform',config:{contentPolicy:'social-footer'}});
 seed('accounts',{id:'reader',handle:'legacy_reader',role:'reader'});
 await assert.rejects(action(env,{action:'item-create',accountId:'reader',workflowId:'buffer-hourly',text:'hello'}),e=>e.status===409);
 await assert.rejects(action(env,{action:'item-create',accountId:'account',workflowId:'buffer-hourly',text:'只有兩個 #藍V交友 #互關'}),e=>e.status===409);
 const created=await action(env,{action:'item-create',accountId:'account',workflowId:'buffer-hourly',text:'手動交友主帖 #藍V交友 #藍V互關 #藍V新人 #澆朋友 #擴列'});
 assert.equal(created.item.status,'ready');
 assert.equal(created.item.manual,true);
 assert.equal(created.item.kind,'post');
});

test('item-resolve-unknown resolves stuck unknown items as excluded or sent with valid X url',async()=>{
 const {env,seed}=setup();
 seed('items',{id:'unk-1',accountId:'account',workflowId:'x-comments',kind:'reply',status:'unknown',text:'你好'});
 seed('items',{id:'unk-2',accountId:'account',workflowId:'x-comments',kind:'reply',status:'unknown',text:'哈囉'});
 seed('items',{id:'ok-1',accountId:'account',workflowId:'x-comments',kind:'reply',status:'ready',text:'哈囉'});
 await assert.rejects(action(env,{action:'item-resolve-unknown',id:'ok-1',resolution:'excluded'}),e=>e.status===409);
 await assert.rejects(action(env,{action:'item-resolve-unknown',id:'unk-2',resolution:'sent',url:'https://evil.test/1'}),e=>e.status===400);
 const ex=await action(env,{action:'item-resolve-unknown',id:'unk-1',resolution:'excluded'});
 assert.equal(ex.item.status,'excluded');
 const sent=await action(env,{action:'item-resolve-unknown',id:'unk-2',resolution:'sent',url:'https://x.com/i/status/1234567890'});
 assert.equal(sent.item.status,'sent');
 assert.equal(sent.item.url,'https://x.com/i/status/1234567890');
});
