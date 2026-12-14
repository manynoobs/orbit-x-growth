import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {feedbackSlotPlan,readySlotPlan,queueBucket,isSpreadScheduled} from './queue-planner.js';
import {processQueue,readCollection} from './ops.js';
const now=Date.parse('2026-12-03T10:10:00Z'),hour=3600000,iso=n=>new Date(n).toISOString();
const account={id:'a',channelId:'c',organizationId:'org',bufferConnectionId:'legacy',role:'publisher'};
const flow={id:'buffer-hourly',accountId:'a',enabled:true,schedulerOwner:'platform'};
const item=(id,extra={})=>({id,accountId:'a',workflowId:flow.id,schedulerOwner:'platform',kind:'post',sourceLibraryId:'social:fixture',text:id,status:'ready',...extra});
function evidence(){const history=[],observations=[];for(let n=0;n<12;n++){const direction=n<4?'growth-practice':n<8?'daily-greeting':'discussion',id='history'+n;history.push(item(id,{status:'sent',feedbackRootId:n<4?'high':'low',sentAt:iso(now-13*hour)}));observations.push({itemId:id,accountId:'a',workflowId:flow.id,direction,source:'buffer',metric:'impressions',value:n<4?20000:1,assignedAt:iso(now-14*hour),measuredAt:iso(now-hour),fetchedAt:iso(now)});}return {history,observations};}
test('feedback reorders actual manifest slots, preserving every slot and protected item',()=>{
 const {history,observations}=evidence(),rows=Array.from({length:12},(_,n)=>item('buffer-hourly:'+n,{status:'waiting',batch:'posts.json',dueAt:iso(now+(n+1)*hour),feedbackRootId:n<6?'low':'high',text:`unique ${n} ${'甲乙丙丁戊己庚辛壬癸子丑'[n].repeat(15)}`}));
 const protectedRows=[item('pinned',{status:'waiting',batch:'posts.json',schedulePreviewId:'p',dueAt:iso(now+15*hour)}),item('remote',{status:'waiting',batch:'posts.json',bufferPostId:'p',dueAt:iso(now+16*hour)}),item('short',{status:'waiting',workflowId:'social30',batch:'social30.json',dueAt:iso(now+17*hour)})];
 const plan=feedbackSlotPlan([...rows,...history,...protectedRows],[flow],observations,{now});assert.ok(plan.patches.length>0);assert.ok(plan.patches.some(p=>p.id==='buffer-hourly:6'&&p.dueAt===rows[0].dueAt));
 const map=new Map(plan.patches.map(i=>[i.id,i]));assert.deepEqual(rows.map(i=>map.get(i.id)?.dueAt||i.dueAt).sort(),rows.map(i=>i.dueAt).sort());assert.ok(protectedRows.every(i=>!map.has(i.id)));
 assert.equal(feedbackSlotPlan(rows,[{...flow,lastFeedbackBucket:queueBucket(now)}],observations,{now}).patches.length,0);
 assert.equal(feedbackSlotPlan([...rows,...history],[flow],observations.slice(0,11),{now}).patches.length,0);
 const uncertain=item('unknown',{status:'unknown',dueAt:rows[0].dueAt});
 const partial=feedbackSlotPlan([...rows,...history,uncertain],[flow],observations,{now});
 assert.ok(partial.patches.length>0);assert.ok(partial.patches.every(p=>p.id!==uncertain.id&&p.id!==rows[0].id&&p.dueAt!==uncertain.dueAt));
});
test('ready drafts vary configured slot windows and obey daily limits',()=>{
 const w={...flow,config:{scheduleSlots:['12:00','13:00'],timezone:'UTC',dailyLimit:1}};
 const rows=[item('historical'),item('fresh'),item('reply',{kind:'reply'}),item('external',{schedulerOwner:'legacy'}),item('excluded',{excluded:true}),item('withdrawn',{withdrawn:true})];
 const patches=readySlotPlan(rows,[w],[account],new Map([['a',[{status:'scheduled',dueAt:iso(now+110*60000)}]]]),{now});
 assert.deepEqual(patches.map(i=>i.id),['historical','fresh']);assert.ok(patches[0].dueAt.startsWith('2026-12-03T13:'));assert.ok(patches[1].dueAt.startsWith('2026-12-04T12:'));assert.ok(patches.every(p=>isSpreadScheduled(p)));assert.equal(patches[0].status,'waiting');
 for(const wf of [{...w,paused:true},{...w,config:{paused:true}},{...w,type:'collect'},{...w,type:'buffer-other'}])assert.equal(readySlotPlan(rows,[wf],[account],new Map([['a',[]]]),{now}).length,0);
 assert.equal(readySlotPlan(rows,[w],[{...account,role:'reader'}],new Map([['a',[]]]),{now}).length,0);
});
test('a configured slot with nonzero minutes is used in the account time zone',()=>{
 const w={...flow,config:{scheduleSlots:['15:57'],timezone:'Asia/Kathmandu'}};
 const plan=readySlotPlan([item('configured')],[w],[account],new Map([['a',[]]]),{now});
 const local=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kathmandu',hour:'2-digit',minute:'2-digit'}).format(new Date(plan[0].dueAt));assert.match(local,/^15:(4[2-9]|5[0-9])$/);assert.ok(Date.parse(plan[0].dueAt)>now+60000);
});
const readyCandidates=()=>Array.from({length:12},(_,n)=>item('ready:'+n,{feedbackRootId:n<6?'low':'high',text:`${n} ${'甲乙丙丁戊己庚辛壬癸子丑'[n].repeat(15)}`}));
test('ready feedback ranks only unscheduled posts within each account and workflow',()=>{
 const {history,observations}=evidence(),candidates=readyCandidates(),w={...flow,accountId:null,config:{timezone:'UTC'}};
 const fixed=item('fixed',{dueAt:iso(now+50*60000)}),expired=item('expired',{dueAt:iso(now-hour)}),existing=item('existing',{status:'waiting',dueAt:iso(now+170*60000)});
 const otherFlow=item('other-flow',{workflowId:'social30'}),otherAccount=item('other-account',{accountId:'b'});
 const protectedRows=[item('paused',{workflowId:'paused'}),item('unknown',{accountId:'locked',status:'unknown'}),item('preview',{schedulePreviewId:'preview'}),item('reply',{kind:'reply'}),item('remote',{bufferPostId:'remote'})];
 const rows=[candidates[0],otherFlow,otherAccount,fixed,expired,...candidates.slice(1),existing,item('still-ready',{accountId:'locked'}),...protectedRows,...history];
 const flows=[w,{...w,id:'social30'},{...w,id:'paused',paused:true}],accounts=[account,{...account,id:'b'},{...account,id:'locked'}];
 const queues=new Map([['a',[]],['b',[]],['locked',[]]]),before=structuredClone(rows);
 const baseline=readySlotPlan(rows,flows,accounts,queues,{now}),plan=readySlotPlan(rows,flows,accounts,queues,{now,observations});
 assert.equal(plan[0].id,'ready:6');assert.notEqual(new Date(plan[0].dueAt).getUTCMinutes(),0);
 const rankedIds=new Set(candidates.map(i=>i.id)),selected=plan.filter(p=>rankedIds.has(p.id));
 assert.deepEqual(selected.map(p=>p.dueAt).sort(),baseline.filter(p=>rankedIds.has(p.id)).map(p=>p.dueAt).sort());
 assert.deepEqual(plan.filter(p=>!rankedIds.has(p.id)),baseline.filter(p=>!rankedIds.has(p.id)));
 assert.deepEqual(plan.slice(1,5).map(p=>p.id),['other-flow','other-account','fixed','expired']);
 assert.ok(isSpreadScheduled(plan.find(p=>p.id==='fixed')));
 assert.ok([existing,...protectedRows,...history].every(i=>!plan.some(p=>p.id===i.id)));
 assert.ok(plan.some(p=>p.id==='still-ready'));assert.deepEqual(rows,before);
});
test('ready feedback retains exact inventory order when evidence is insufficient, neutral or outside scope',()=>{
 const {history,observations}=evidence(),rows=[...readyCandidates(),...history],queues=new Map([['a',[]]]);
 const baseline=readySlotPlan(rows,[flow],[account],queues,{now});
 for(const evidence of [observations.slice(0,11),observations.map(o=>({...o,value:100})),observations.map(o=>({...o,accountId:'b'})),observations.map(o=>({...o,workflowId:'social30'}))]){
  assert.deepEqual(readySlotPlan(rows,[flow],[account],queues,{now,observations:evidence}),baseline);
 }
 assert.deepEqual(baseline.map(p=>p.id),readyCandidates().map(i=>i.id));
});
function database(){
 const sql=new DatabaseSync(':memory:');
 sql.exec('CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE overrides(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));');
 const seed=(kind,data)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,data.id,JSON.stringify(data));
 const DB={prepare(query){let args=[];return {
  bind(...v){args=v;return this;},
  async all(){return {results:sql.prepare(query).all(...args)};},
  async first(){return sql.prepare(query).get(...args);},
  async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}
 };}};
 const env={DB,ALLOW_BUFFER_WRITES:'enabled',BUFFER_API_KEY:'test-only',LEGACY_BUFFER_ACCOUNT:'a'};
 seed('library',{id:'social:fixture',library:'social',views:600});seed('accounts',{...account,handle:'a'});seed('workflows',flow);return {env,seed};
}
test('production queue uploads finished draft without manual approval and does not duplicate on retry',async()=>{
 const {env,seed}=database();seed('items',item('old-ready'));seed('items',item('paused',{workflowId:'promo'}));seed('workflows',{id:'promo',enabled:true,paused:true,schedulerOwner:'platform'});let creates=0;const old=globalThis.fetch;globalThis.fetch=async(_url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:[],pageInfo:{hasNextPage:false}}}})};assert.ok(query.includes('createPost'));creates++;return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'provider',status:'scheduled',dueAt:input.dueAt,text:input.text}}}})};};
 try{assert.equal((await processQueue(env)).processed,1);await processQueue(env);assert.equal(creates,1);const rows=await readCollection(env,'items');assert.equal(rows.find(i=>i.id==='old-ready').status,'scheduled');assert.equal(rows.find(i=>i.id==='paused').status,'ready');}finally{globalThis.fetch=old;}
});

function liveInventory(){
 const {history,observations}=evidence();
 const remoteRows=Array.from({length:8},(_,n)=>({id:`remote-${n}`,status:'scheduled',dueAt:iso(Math.ceil(now/hour)*hour+n*hour),text:`remote ${n}`}));
 const inventory=Array.from({length:100},(_,n)=>item(`buffer-hourly:inventory-${n}`,{status:'waiting',batch:'posts.json',dueAt:iso(Math.ceil(now/hour)*hour+(n+8)*hour+17*60000),spreadScheduledAt:iso(Math.ceil(now/hour)*hour+(n+8)*hour+17*60000),text:`inventory ${n}`,feedbackRootId:`original-${n}`}));
 const variants=[1,2].map(n=>item(`variant-${n}`,{batch:'feedback-variants',feedbackRootId:'high',feedbackParentId:'history0',feedbackGeneration:1,text:`test ${n}`}));
 return {history,observations,remoteRows,inventory,variants};
}
test('live 100-slot inventory gives two ready siblings near-term tests after eight remote posts and delays every displaced original',()=>{
 const {history,observations,remoteRows,inventory,variants}=liveInventory(),w={...flow,config:{timezone:'UTC',intervalMinutes:60}};
 const manual=item('manual',{status:'waiting',batch:'posts.json',schedulePreviewId:'manual',dueAt:iso(Math.ceil(now/hour)*hour+108*hour)}),other=item('other-account',{accountId:'b',status:'waiting',batch:'posts.json',dueAt:iso(now+9*hour)});
 const rows=[...inventory,...variants,...history,manual,other],queues=new Map([['a',remoteRows]]),before=structuredClone(rows);
 const learned=feedbackSlotPlan(rows,[w],observations,{now,accounts:[account],queues});
 const changes=new Map(learned.patches.map(p=>[p.id,p]));
 const intermediate=rows.map(i=>({...i,...changes.get(i.id)}));
 const assignments=readySlotPlan(intermediate,[w],[account],queues,{now,observations});
 for(const p of assignments)changes.set(p.id,{...changes.get(p.id),...p});
 const final=rows.map(i=>({...i,...changes.get(i.id)}));
 assert.equal(changes.get('variant-1').dueAt,inventory[0].dueAt);
 assert.equal(changes.get('variant-2').dueAt,inventory[4].dueAt);
 assert.ok(variants.every(v=>final.find(i=>i.id===v.id).status==='waiting'));
 const scheduled=final.filter(i=>[...inventory,...variants].some(p=>p.id===i.id));
 assert.equal(scheduled.length,102);assert.equal(new Set(scheduled.map(i=>i.dueAt)).size,102);
 assert.ok(scheduled.every(i=>i.status==='waiting'&&Date.parse(i.dueAt)>Date.parse(remoteRows.at(-1).dueAt)));
 assert.ok(inventory.every(i=>final.some(p=>p.id===i.id&&p.status==='waiting'&&p.dueAt)));
 assert.ok(scheduled.filter(i=>Date.parse(i.dueAt)>Date.parse(inventory.at(-1).dueAt)).length===2);
 assert.ok(!changes.has(manual.id)&&!changes.has(other.id));assert.deepEqual(rows,before);
 assert.equal(feedbackSlotPlan(final,[{...w,...learned.workflows[0]}],observations,{now,accounts:[account],queues}).patches.length,0);
 assert.equal(feedbackSlotPlan(rows,[{...w,type:'social30'}],observations,{now,accounts:[account],queues}).patches.length,0);
 assert.equal(feedbackSlotPlan(rows,[{...w,lastRefillBucket:queueBucket(now)}],observations,{now,accounts:[account],queues}).patches.length,0);
});
test('processQueue persists one merged allocation per item and uploads a test into the next refill',async()=>{
 const {env,seed}=database(),{history,observations,remoteRows,inventory,variants}=liveInventory();
 for(const i of [...inventory,...variants,...history])seed('items',i);
 seed('feedback',{id:JSON.stringify(['a',flow.id]),observations});
 const oldFetch=globalThis.fetch,oldNow=Date.now,created=[],batches=[];
 const prepare=env.DB.prepare.bind(env.DB);
 env.DB.prepare=query=>{const statement=prepare(query);if(query.includes('json_each(?)')){const bind=statement.bind;statement.bind=function(...args){if(args[0]==='items')batches.push(JSON.parse(args[1]));return bind.apply(this,args);};}return statement;};
 Date.now=()=>now;
 globalThis.fetch=async(_url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);
  if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:remoteRows.map(node=>({node})),pageInfo:{hasNextPage:false}}}})};
  assert.ok(query.includes('createPost'));created.push(input);
  return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:`created-${created.length}`,status:'scheduled',dueAt:input.dueAt,text:input.text}}}})};
 };
 try{
  assert.equal((await processQueue(env)).processed,2);
  assert.equal(created[0].text,variants[0].text);assert.equal(created[0].dueAt,inventory[0].dueAt);
  const rows=await readCollection(env,'items');
  assert.equal(rows.find(i=>i.id===variants[1].id).dueAt,inventory[4].dueAt);
  const local=rows.filter(i=>inventory.some(p=>p.id===i.id)||variants.some(p=>p.id===i.id));
  assert.equal(new Set(local.map(i=>i.dueAt)).size,102);
  assert.ok(local.every(i=>['waiting','scheduled'].includes(i.status)&&i.dueAt));
  assert.ok(batches.every(batch=>new Set(batch.map(i=>i.id)).size===batch.length));
  await processQueue(env);assert.equal(created.length,2);
 }finally{globalThis.fetch=oldFetch;Date.now=oldNow;}
});

test('uncertain comments do not block posts and expired automatic slots replan without retrying provider work',async()=>{
 const {env,seed}=database(),expired=iso(now-hour);
 seed('items',item('comment-unknown',{kind:'comment',status:'unknown',workflowId:'x-comments'}));
 seed('items',item('comment-sending',{kind:'reply',status:'sending',workflowId:'x-comments'}));
 seed('items',item('expired',{status:'waiting',dueAt:expired,spreadScheduledAt:expired,automaticSchedule:true}));
 seed('items',item('provider-failed',{status:'failed',error:'Buffer rejected'}));
 const oldFetch=globalThis.fetch,oldNow=Date.now,created=[];Date.now=()=>now;
 globalThis.fetch=async(_url,options)=>{const {query,variables:{input}}=JSON.parse(options.body);
  if(query.startsWith('query Posts'))return {ok:true,json:async()=>({data:{posts:{edges:[],pageInfo:{hasNextPage:false}}}})};
  created.push(input);return {ok:true,json:async()=>({data:{createPost:{__typename:'PostActionSuccess',post:{id:'new',status:'scheduled',dueAt:input.dueAt,text:input.text}}}})};
 };
 try{
  assert.equal((await processQueue(env)).processed,1);assert.equal(created[0].text,'expired');assert.ok(Date.parse(created[0].dueAt)>now);
  const rows=await readCollection(env,'items');assert.equal(rows.find(i=>i.id==='expired').status,'scheduled');assert.equal(rows.find(i=>i.id==='comment-unknown').status,'unknown');assert.equal(rows.find(i=>i.id==='provider-failed').status,'failed');
 }finally{globalThis.fetch=oldFetch;Date.now=oldNow;}
});

test('waiting inventory obeys account and workflow publication pause before any Buffer call',async()=>{
 for(const [workflowPatch,accountPatch] of [[{config:{paused:true}},{}],[{config:{draftOnly:true}},{}],[{accountId:'other'},{}],[{},{paused:true}],[{},{active:false}],[{},{role:'reader'}]]){
  const {env,seed}=database();
  seed('items',item('waiting',{status:'waiting',dueAt:new Date(Date.now()+3600000).toISOString()}));
  for(const [kind,id,patch] of [['workflows',flow.id,workflowPatch],['accounts',account.id,accountPatch]])await env.DB.prepare('INSERT INTO overrides VALUES(?,?,?)').bind(kind,id,JSON.stringify(patch)).run();
  const original=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Buffer must not be called')};
  try{assert.equal((await processQueue(env)).processed,0);assert.equal((await readCollection(env,'items'))[0].status,'waiting');}finally{globalThis.fetch=original;}
 }
});

test('continuous queues vary by hour and account while respecting daily caps and explicit intervals',()=>{
 const drafts=Array.from({length:12},(_,n)=>item(String(n))),slots=Array.from({length:24},(_,n)=>String(n).padStart(2,'0')+':30');
 const schedule=id=>readySlotPlan(drafts.map(i=>({...i,accountId:id})),[{...flow,accountId:id,config:{scheduleSlots:slots,timezone:'UTC',intervalMinutes:35,dailyLimit:4}}],[{...account,id}],new Map([[id,[]]]),{now}).map(p=>p.dueAt);
 const times=schedule('first'),millis=times.map(Date.parse);
 assert.equal(times.length,12);assert.deepEqual(times,schedule('first'));assert.notDeepEqual(times,schedule('second'));
 assert.ok(new Set(times.map(t=>t.slice(14,16))).size>4);assert.ok(times.every(t=>t.slice(14,16)!=='00'));
 assert.ok(millis.slice(1).every((t,i)=>t-millis[i]>=35*60000));
 for(const day of new Set(times.map(t=>t.slice(0,10))))assert.ok(times.filter(t=>t.startsWith(day)).length<=4);
});

test('all current and future publication workflows spread assigned ready times and preserve retries and protected appointments',()=>{
 for(const type of ['buffer-hourly','social30','growth-practice','future-publication']){
  const w={...flow,id:type,type,config:{timezone:'UTC',dailyLimit:4}},rows=[item('assigned',{workflowId:type,dueAt:'2026-12-03T12:00:00.000Z'}),item('next',{workflowId:type}),item('manual',{workflowId:type,dueAt:'2026-12-03T14:00:00.000Z',automaticSchedule:false}),item('uploaded',{workflowId:type,dueAt:'2026-12-03T15:00:00.000Z',bufferPostId:'remote'})];
  const queues=new Map([['a',[]]]),before=structuredClone(rows),plan=readySlotPlan(rows,[w],[account],queues,{now});
  assert.deepEqual(plan.map(p=>p.id),['assigned','next']);assert.ok(plan.every(isSpreadScheduled));assert.ok(plan[0].dueAt.startsWith('2026-12-03T12:'));assert.notEqual(plan[0].dueAt,rows[0].dueAt);assert.deepEqual(rows,before);
  const persisted=rows.map(i=>({...i,...plan.find(p=>p.id===i.id)}));assert.equal(readySlotPlan(persisted,[w],[account],queues,{now}).length,0);
  const retry={...persisted[0],status:'ready'};assert.deepEqual(readySlotPlan([retry],[w],[account],queues,{now}),[{id:'assigned',status:'waiting',automaticSchedule:true}]);
 }
});

test('configured windows preserve one post per slot, multiple slots per hour and distinct known-account times',()=>{
 const w={...flow,accountId:null,id:'future',config:{timezone:'UTC',scheduleSlots:['12:00','12:30','18:00']}},rows=Array.from({length:7},(_,n)=>item('slot'+n,{workflowId:w.id}));
 const queues=new Map([['a',[{id:'provider',status:'scheduled',dueAt:'2026-12-03T12:00:00.000Z'}]],['b',[]]]);
 const plan=readySlotPlan([...rows,...rows.slice(0,3).map(i=>({...i,id:i.id+'b',accountId:'b'}))],[w],[account,{...account,id:'b'}],queues,{now});
 assert.equal(plan.length,10);assert.equal(new Set(plan.map(p=>p.dueAt)).size,10);
 const local=plan.slice(0,7).map(p=>p.dueAt.slice(0,16));assert.match(local[0],/^2026-12-03T12:(1[6-9]|[2-4][0-9])$/);assert.ok(local[1].startsWith('2026-12-03T18:'));assert.ok(local[2].startsWith('2026-12-04T12:'));
 for(const day of new Set(local.map(t=>t.slice(0,10))))assert.ok(local.filter(t=>t.startsWith(day)).length<=3);
});

test('fractional timezones and both DST transitions retain local configured windows',()=>{
 for(const [timezone,start,slots] of [['Asia/Kathmandu','2026-12-03T00:00:00Z',['08:15','08:45']],['Australia/Adelaide','2026-12-03T00:00:00Z',['12:00','13:30']],['America/New_York','2026-03-08T05:00:00Z',['01:30','02:30','03:30']],['America/New_York','2026-11-01T04:00:00Z',['01:30','02:30']]]){
  const w={...flow,type:'future',config:{timezone,scheduleSlots:slots}},rows=Array.from({length:6},(_,n)=>item('dst'+n)),plan=readySlotPlan(rows,[w],[account],new Map([['a',[]]]),{now:Date.parse(start)});
  assert.equal(plan.length,6);const format=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),used=new Set();
  for(const p of plan){const parts=Object.fromEntries(format.formatToParts(new Date(p.dueAt)).map(v=>[v.type,v.value])),slot=slots.find(s=>Number(s.slice(0,2))===Number(parts.hour)&&Math.abs(Number(s.slice(3))-Number(parts.minute))<=15);assert.ok(slot);const key=`${parts.year}-${parts.month}-${parts.day}/${slot}`;assert.ok(!used.has(key));used.add(key);}
 }
});

test('rescheduling excludes own old occupancy but preserves caps, intervals and account spacing',()=>{
 const w={...flow,type:'future',config:{timezone:'UTC',dailyLimit:1,intervalMinutes:90}},rows=[item('first',{dueAt:'2026-12-03T12:00:00.000Z'}),item('second',{dueAt:'2026-12-04T12:00:00.000Z'})],queues=new Map([['a',[]]]);
 const plan=readySlotPlan(rows,[w],[account],queues,{now});assert.equal(plan.length,2);assert.ok(plan[0].dueAt.startsWith('2026-12-03T12:'));assert.ok(plan[1].dueAt.startsWith('2026-12-04T12:'));assert.ok(Date.parse(plan[1].dueAt)-Date.parse(plan[0].dueAt)>=90*60000);
});
