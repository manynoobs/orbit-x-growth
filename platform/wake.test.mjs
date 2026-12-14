import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {wakePlan,recordWakeObservation,wakeLifecycleSummary} from './wake.js';

function setup() {
 const sql=new DatabaseSync(':memory:');
 sql.exec('CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE overrides(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE private_settings(name TEXT PRIMARY KEY,value TEXT);CREATE TABLE ai_jobs(id TEXT,state TEXT,created TEXT,provider TEXT);');
 const DB={prepare(q){let args=[];return {bind(...a){args=a;return this},async first(){return sql.prepare(q).get(...args)},async all(){return {results:sql.prepare(q).all(...args)}},async run(){return sql.prepare(q).run(...args)}};}};
 const seed=(kind,row)=>sql.prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?)').run(kind,row.id,JSON.stringify(row));
 const workflow={id:'collector',type:'collect',enabled:true,schedulerOwner:'platform',config:{timezone:'UTC',scheduleSlots:['10:00']}};
 return {env:{DB},sql,seed,workflow};
}
const at=value=>Date.parse('2026-12-03T'+value+'Z');
test('empty plan and no waiting work do not wake outside default times',async()=>{
 const s=setup();assert.deepEqual(await wakePlan(s.env,at('10:17:00')),{wake:false});
});
test('dashboard slot edits, grace boundaries, paused and completed collectors',async()=>{
 const s=setup();s.seed('workflows',s.workflow);
 assert.equal((await wakePlan(s.env,at('10:17:00'))).wake,true);
 assert.equal((await wakePlan(s.env,at('09:59:59'))).wake,false);
 assert.equal((await wakePlan(s.env,at('10:30:00'))).wake,false);
 s.seed('runs',{id:'done',workflowId:'collector',slot:'collector:2026-12-03:10:00',status:'success'});
 assert.equal((await wakePlan(s.env,at('10:17:00'))).wake,false);
 s.sql.exec('DELETE FROM objects WHERE kind="runs"'.replaceAll('"',"'"));
 s.seed('workflows',{...s.workflow,paused:true});assert.equal((await wakePlan(s.env,at('10:17:00'))).wake,false);
 s.seed('workflows',{...s.workflow,config:{timezone:'UTC',scheduleSlots:['11:00']}});
 assert.equal((await wakePlan(s.env,at('10:17:00'))).wake,false);
 assert.equal((await wakePlan(s.env,at('11:17:00'))).wake,true);
 s.seed('runs',{id:'failed',workflowId:'collector',scheduledAt:'2026-12-03T11:00:00Z',status:'failed'});
 assert.equal((await wakePlan(s.env,at('11:17:00'))).wake,false);
});
test('default Hong Kong public history slots remain, successful and failed attempts suppress repeats',async()=>{
 const s=setup();s.seed('accounts',{id:'a',handle:'a'});
 for(const hour of ['23','05','11'])assert.equal((await wakePlan(s.env,at(hour+':17:00'))).wake,true);
 assert.equal((await wakePlan(s.env,at('10:17:00'))).wake,false);
 for(const status of ['ok','unavailable']){
  s.seed('settings',{id:'history',accounts:{a:{status,lastAttemptAt:'2026-12-03T11:18:00Z'}}});
  assert.equal((await wakePlan(s.env,at('11:20:00'))).wake,false);
 }
});
test('fresh explicit collector and draft requests wake outside slots; stalled, auto and paused requests do not',async()=>{
 const s=setup();s.seed('workflows',s.workflow);
 s.seed('runs',{id:'manual',workflowId:'collector',type:'collect',status:'waiting',at:'2026-12-03T14:00:00Z'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,true);
 assert.equal((await wakePlan(s.env,at('14:47:00'))).wake,true);
 assert.equal((await wakePlan(s.env,at('15:17:00'))).wake,false);
 s.seed('runs',{id:'manual',workflowId:'collector',type:'collect',status:'running',at:'2026-12-03T14:00:00Z'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
 s.sql.prepare('INSERT INTO ai_jobs VALUES(?,?,?,?)').run('manual-draft','waiting','2026-12-03T14:00:00Z',null);
 s.seed('runs',{id:'ai:manual-draft',workflowId:'collector',type:'draft',status:'waiting'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,true);
 s.sql.exec("UPDATE ai_jobs SET provider='Codex-failed'");assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
 s.sql.exec("UPDATE ai_jobs SET provider=NULL,id='auto:source'");assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
 s.sql.exec("UPDATE ai_jobs SET id='manual-draft'");s.seed('workflows',{...s.workflow,paused:true});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
});
test('device lookup wakes only while its request is unexpired',async()=>{
 const s=setup();const put=r=>s.sql.prepare('INSERT OR REPLACE INTO private_settings VALUES(?,?)').run('codex_device',JSON.stringify(r));
 for(const state of ['waiting','starting','pending']){put({state,expiresAt:at('14:20:00')});assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,true);}
 assert.equal((await wakePlan(s.env,at('14:20:00'))).wake,false);
 put({state:'connected',expiresAt:at('14:20:00')});assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
});
const workflow=readFileSync(new URL('../.github/workflows/wake-review.yml',import.meta.url),'utf8');
test('workflow probes bounded cron and preserves force manual wake, with no sleep',()=>{
 const schedules=Array.from(workflow.matchAll(/- cron: '([^']+)'/g),match=>match[1]);
 assert.deepEqual(schedules,['7 5 * * *','17 * * * *','47 * * * *','32 5,11,17,23 * * *']);
 assert.ok(!workflow.includes('sleep '));
 assert.ok(workflow.includes("github.event_name == 'workflow_dispatch' && inputs.probe != true"));
 assert.ok(workflow.includes("github.event_name == 'schedule' && (github.event.schedule == '7 5 * * *' || steps.plan.outputs.wake == 'true')"));
 assert.ok(workflow.includes('permissions: {}'));
});
test('workflow probe uses one exact HTTPS request, rejects redirects and fails closed on malformed responses',async()=>{
 const script=workflow.split("node --input-type=module <<'JS'\n")[1].split('\n          JS')[0].replace("          import {appendFileSync} from 'node:fs';",'');
 for(const body of [{wake:true},{wake:false},{wake:'true'},null,[],{}]){
  let calls=0,output='',exitCode=0;
  const context={AbortSignal,process:{env:{PLATFORM_SYNC_TOKEN:'test-only',GITHUB_OUTPUT:'output'},set exitCode(v){exitCode=v}},console:{error(){}},appendFileSync(path,value){output+=value},async fetch(url,options){calls++;assert.equal(url,'https://your-worker.your-subdomain.workers.dev/api/wake-plan');assert.equal(options.redirect,'error');return {ok:true,json:async()=>body};}};
  await vm.runInNewContext('(async()=>{'+script+'})()',context);
  assert.equal(calls,1);
  if(typeof body?.wake==='boolean'){assert.equal(output,`wake=${body.wake}\n`);assert.equal(exitCode,0);}else{assert.equal(output,'');assert.equal(exitCode,1);}
 }
});

test('an owner preview of an inactive template can wake the AI service without a published run',async()=>{
 const s=setup();
 s.sql.prepare('INSERT INTO ai_jobs VALUES(?,?,?,?)').run('preview:owner-request','waiting','2026-12-03T14:17:00Z',null);
 assert.equal((await wakePlan(s.env,at('14:48:00'))).wake,true);
 assert.equal((await wakePlan(s.env,at('15:18:00'))).wake,false);
});

const observation=(extra={})=>({runId:'123',event:'schedule',phase:'before',observedAt:'2026-12-03T10:17:00.000Z',state:'Shutdown',status:'available',startRequested:true,startResult:'pending',...extra});
test('provider lifecycle retains idempotent observations and confirms only a separate scheduled host transition',async()=>{
 const s=setup(),now=at('10:19:00');
 const before=observation();
 await recordWakeObservation(s.env,before,now);await recordWakeObservation(s.env,before,now);
 assert.equal((await wakeLifecycleSummary(s.env,now)).observations.length,1);
 assert.equal((await wakeLifecycleSummary(s.env,now)).confirmedScheduledWake,null);
 await recordWakeObservation(s.env,observation({phase:'after',observedAt:'2026-12-03T10:18:00Z',state:'Available',startResult:'succeeded'}),now);
 const summary=await wakeLifecycleSummary(s.env,now);
 assert.deepEqual(summary.confirmedScheduledWake,{runId:'123',from:'Shutdown',to:'Available',beforeAt:'2026-12-03T10:17:00.000Z',afterAt:'2026-12-03T10:18:00.000Z'});
 await assert.rejects(recordWakeObservation(s.env,observation({state:'Available'}),now),{status:400});
 assert.equal((await wakeLifecycleSummary(s.env,now+48*3600000)).observations.length,0);
});
test('manual runs, process activity, unavailable state and a start response never prove scheduled host sleep',async()=>{
 for(const extra of [{event:'workflow_dispatch'},{state:'Available'},{state:null,status:'permission_denied'},{state:null,status:'unavailable'}]){
  const s=setup(),now=at('10:19:00');
  await recordWakeObservation(s.env,observation(extra),now);
  await recordWakeObservation(s.env,observation({event:extra.event||'schedule',phase:'after',observedAt:'2026-12-03T10:18:00Z',state:'Available',startResult:'succeeded'}),now);
  assert.equal((await wakeLifecycleSummary(s.env,now)).confirmedScheduledWake,null);
 }
});
test('observations reject malformed metadata, stale/future timestamps and inconsistent start results',async()=>{
 const s=setup(),now=at('10:19:00');
 for(const extra of [{runId:'x'},{event:'push'},{phase:'other'},{state:'invented'},{status:'ok'},{observedAt:'bad'},{observedAt:'2026-12-03T10:20:00Z'},{observedAt:'2026-12-01T10:19:00Z'},{startRequested:'true'},{startResult:'succeeded'},{startRequested:false},{phase:'after',startRequested:false,startResult:'not_requested'},{status:'unavailable'}]){
  await assert.rejects(recordWakeObservation(s.env,observation(extra),now),{status:400});
 }
 await recordWakeObservation(s.env,observation({startRequested:false,startResult:'not_requested',state:null,status:'permission_denied'}),now);
 assert.equal((await wakeLifecycleSummary(s.env,now)).observations[0].status,'permission_denied');
});
test('observation ring bounds size, strips extra fields and expires old observations',async()=>{
 const s=setup(),now=at('10:19:00');
 for(let i=0;i<200;i++)await recordWakeObservation(s.env,observation({runId:String(i),observedAt:new Date(now-200000+i*1000).toISOString(),token:'must not persist'}),now);
 const summary=await wakeLifecycleSummary(s.env,now);
 assert.equal(summary.observations.length,192);assert.equal(summary.observations[0].runId,'8');
 assert.ok(!s.sql.prepare('SELECT value FROM private_settings WHERE name=?').get('wake_observations').value.includes('must not persist'));
});
const observationScripts=workflow.split('      - name: Check platform reply schedule')[0].split("node --input-type=module <<'JS'\n").slice(2).map(s=>s.split('\n          JS')[0]);
test('workflow observes provider state before start, preserves read-only probe and isolates provider token',async()=>{
 assert.equal(observationScripts.length,2);
 assert.ok(workflow.indexOf('Observe Codespace before any start')<workflow.indexOf('name: Start the existing'));
 assert.ok(workflow.includes("if: always() && steps.start.outcome != 'skipped'"));
 for(const response of [{ok:true,status:200,json:async()=>({state:'Shutdown',secret:'ignored'})},{ok:false,status:403},{ok:false,status:500},null]){
  const calls=[];
  const env={GH_TOKEN:'provider-only',REVIEW_CODESPACE:'test-space',PLATFORM_SYNC_TOKEN:'worker-only',GITHUB_RUN_ID:'123',GITHUB_EVENT_NAME:'workflow_dispatch',PHASE:'before',START_REQUESTED:'false',START_RESULT:'not_requested'};
  await vm.runInNewContext('(async()=>{'+observationScripts[0]+'})()',{AbortSignal,process:{env},console:{error(){}},async fetch(url,opts){calls.push({url,opts});if(calls.length===1){if(!response)throw new Error();return response;}return {ok:true};}});
  assert.equal(calls.length,2);assert.equal(calls[0].url,'https://api.github.com/user/codespaces/test-space');assert.equal(calls[0].opts.method,'GET');
  assert.equal(calls[0].opts.headers.Authorization,'Bearer provider-only');
  assert.equal(calls[1].url,'https://your-worker.your-subdomain.workers.dev/api/wake-observation');
  assert.equal(calls[1].opts.headers.Authorization,'Bearer worker-only');assert.equal(calls[1].opts.redirect,'error');
  assert.ok(!calls[1].opts.body.includes('provider-only'));assert.ok(!calls[1].opts.body.includes('secret'));
  const body=JSON.parse(calls[1].opts.body);assert.equal(body.startRequested,false);assert.equal(body.startResult,'not_requested');
  assert.equal(body.status,response?.ok?'available':response?.status===403?'permission_denied':'unavailable');
 }
 // Both optional fetch failures are swallowed so the original start remains eligible.
 await vm.runInNewContext('(async()=>{'+observationScripts[0]+'})()',{AbortSignal,process:{env:{}},console:{error(){}},async fetch(){throw new Error();}});
});

const stamp=clock=>'2026-12-03T'+clock+'.000Z';
const priorRunner={healthy:true,schedulerAt:stamp('10:10:00'),bootId:'host-a',startedAt:stamp('09:00:00')};
const resumedRunner={...priorRunner,schedulerAt:stamp('10:18:00'),idleAt:stamp('10:10:01'),wakeAt:stamp('10:17:30')};
async function resumeFixture({before={},after={},previous={},runner=resumedRunner,receivedAt=stamp('10:18:01'),previousReceivedAt=stamp('10:10:01')}={}){
 const s=setup(),now=at('10:19:00');
 s.seed('settings',{id:'history',lastAttemptAt:previousReceivedAt,runner:{...priorRunner,...previous}});
 const first=observation({state:null,status:'permission_denied',...before});
 await recordWakeObservation(s.env,first,now);
 // Idempotent retries keep the original trusted pre-start snapshot.
 s.seed('settings',{id:'history',lastAttemptAt:receivedAt,runner});
 await recordWakeObservation(s.env,first,now);
 await recordWakeObservation(s.env,observation({phase:'after',state:null,status:'permission_denied',observedAt:stamp('10:17:20'),startResult:'succeeded',startState:'Starting',startRequestedAt:stamp('10:17:05'),...after}),now);
 return wakeLifecycleSummary(s.env,now);
}
test('successful scheduled POST state and trusted runner idle gap provide separate evidence with denied details',async()=>{
 for(const startState of ['Starting','Provisioning','Queued','Available']){
  const summary=await resumeFixture({after:{startState}});
  assert.equal(summary.confirmedScheduledWake,null);
  assert.deepEqual(summary.confirmedScheduledRunnerResume,{kind:'scheduled-start-and-runner-resume',runId:'123',beforeAt:stamp('10:17:00'),requestedAt:stamp('10:17:05'),afterAt:stamp('10:17:30'),startState,lastHeartbeatAt:stamp('10:10:00'),runnerEvidence:'idle-gap',idleAt:stamp('10:10:01'),bootId:'host-a'});
  assert.equal(summary.lastObservationStatus.status,'permission_denied');
  assert.equal(summary.lastObservationStatus.state,null);
  assert.equal(summary.lastObservationStatus.description,'scheduled-start-and-runner-resume');
 }
 const boot=await resumeFixture({runner:{...resumedRunner,idleAt:null,wakeAt:null,bootId:'host-b',startedAt:stamp('10:17:30')}});
 assert.equal(boot.confirmedScheduledRunnerResume.runnerEvidence,'boot-change');
});
test('manual, busy, restart, recent heartbeat and inconsistent runner times cannot certify scheduled resume',async()=>{
 const cases=[
  {before:{event:'workflow_dispatch'},after:{event:'workflow_dispatch'}},
  {after:{startResult:'already_running',startState:null,startRequestedAt:null}},
  {after:{startResult:'failed',startState:null,startRequestedAt:null}},
  {after:{startState:null,startRequestedAt:null}},
  {after:{startState:'Shutdown'}},
  {previous:{schedulerAt:stamp('10:16:00')},previousReceivedAt:stamp('10:16:01')},
  {previousReceivedAt:stamp('10:16:59')},
  {runner:{...resumedRunner,idleAt:stamp('10:16:00')}},
  {runner:{...resumedRunner,wakeAt:stamp('10:16:30')}},
  {runner:{...resumedRunner,wakeAt:stamp('10:18:01')}},
  {runner:{...resumedRunner,healthy:false}},
  {runner:{...resumedRunner,schedulerAt:stamp('10:20:00')},receivedAt:stamp('10:20:01')},
  {runner:{...resumedRunner,idleAt:null,wakeAt:null,startedAt:stamp('10:17:30')}},
  {previous:{bootId:'process-1'},runner:{...resumedRunner,idleAt:null,wakeAt:null,bootId:'process-2',startedAt:stamp('10:17:30')}},
  {runner:{...resumedRunner,idleAt:null,wakeAt:null,bootId:'host-b',startedAt:stamp('10:16:30')}},
  {previous:{wakeAt:stamp('10:17:30')}},
  {after:{startRequestedAt:stamp('10:16:59')}},
 ];
 for(const input of cases){const summary=await resumeFixture(input);assert.equal(summary.confirmedScheduledRunnerResume,null,JSON.stringify(input));}
 // Even real post-start activity without a saved pre-start heartbeat is insufficient.
 assert.equal((await resumeFixture({previous:{schedulerAt:null}})).confirmedScheduledRunnerResume,null);
});
test('POST evidence metadata is constrained and cannot inject runner evidence',async()=>{
 const s=setup(),now=at('10:19:00');
 for(const extra of [
  {startState:'Starting',startRequestedAt:stamp('10:17:01')},
  {phase:'after',startResult:'already_running',startState:'Available',startRequestedAt:stamp('10:17:00')},
  {phase:'after',startResult:'succeeded',startState:'invented',startRequestedAt:stamp('10:17:00')},
  {phase:'after',startResult:'succeeded',startState:'Starting'},
  {phase:'after',startResult:'succeeded',startState:'Starting',startRequestedAt:stamp('10:20:00')}
 ])await assert.rejects(recordWakeObservation(s.env,observation(extra),now),{status:400});
 await recordWakeObservation(s.env,observation({runnerBefore:{...priorRunner}}),now);
 assert.equal((await wakeLifecycleSummary(s.env,now)).observations[0].runnerBefore.schedulerAt,null);
});
test('workflow forwards only successful POST state while denied GET stays denied',async()=>{
 assert.ok(workflow.includes("--jq '.state'"));assert.ok(!workflow.includes("--jq '{state}'"));
 assert.ok(workflow.includes('if start_state=$(gh api --method POST'));
 assert.ok(workflow.includes('echo "state=$start_state" >> "$GITHUB_OUTPUT"'));
 const calls=[],env={GH_TOKEN:'provider-only',REVIEW_CODESPACE:'test-space',PLATFORM_SYNC_TOKEN:'worker-only',GITHUB_RUN_ID:'123',GITHUB_EVENT_NAME:'schedule',PHASE:'after',START_REQUESTED:'true',START_RESULT:'succeeded',START_STATE:'Starting',START_REQUESTED_AT:stamp('10:17:05')};
 await vm.runInNewContext('(async()=>{'+observationScripts[1]+'})()',{AbortSignal,process:{env},console:{error(){}},async fetch(url,opts){calls.push({url,opts});return calls.length===1?{ok:false,status:403}:{ok:true};}});
 const body=JSON.parse(calls[1].opts.body);
 assert.equal(body.status,'permission_denied');assert.equal(body.state,null);
 assert.equal(body.startState,'Starting');assert.equal(body.startRequestedAt,stamp('10:17:05'));
 assert.ok(!JSON.stringify(body).includes('provider-only'));
});

test('auto source refill and social original ai_jobs wake Codespace when workflow is active',async()=>{
 const s=setup();
 s.seed('workflows',{id:'buffer-hourly',type:'buffer-hourly',enabled:true,paused:false,schedulerOwner:'platform'});
 s.sql.prepare('INSERT INTO ai_jobs VALUES(?,?,?,?)').run('auto:source:main_publisher:buffer-hourly:123','waiting','2026-12-03T14:00:00Z',null);
 s.seed('runs',{id:'ai:auto:source:main_publisher:buffer-hourly:123',workflowId:'buffer-hourly',type:'draft',status:'waiting'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,true);
 s.seed('workflows',{id:'buffer-hourly',type:'buffer-hourly',enabled:true,paused:true,schedulerOwner:'platform'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,false);
 s.sql.exec("DELETE FROM ai_jobs; DELETE FROM objects WHERE kind='runs';");
 s.seed('workflows',{id:'x-comments',type:'x-comments',enabled:true,paused:false,schedulerOwner:'platform'});
 s.sql.prepare('INSERT INTO ai_jobs VALUES(?,?,?,?)').run('auto:x-original:main_publisher:456','waiting','2026-12-03T14:00:00Z',null);
 s.seed('runs',{id:'ai:auto:x-original:main_publisher:456',workflowId:'x-comments',type:'draft',status:'waiting'});
 assert.equal((await wakePlan(s.env,at('14:17:00'))).wake,true);
});
