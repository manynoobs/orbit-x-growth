import {readCollection} from './ops.js';
import {historyConfig} from './history.js';

const time=value=>Date.parse(value)||0;
// A probe only reports demand. It never claims, retries, reads X, or publishes.
export async function wakePlan(env,asOf=Date.now()) {
 const [config,workflows,runs,settings,device,jobs]=await Promise.all([
  historyConfig(env,asOf),...['workflows','runs','settings'].map(kind=>readCollection(env,kind)),
  env.DB.prepare("SELECT value FROM private_settings WHERE name='codex_device'").first(),
  env.DB.prepare("SELECT id,created FROM ai_jobs WHERE state='waiting' AND coalesce(provider,'')!='Codex-failed' AND (id NOT LIKE 'auto:%' OR id LIKE 'auto:x-inbound:%' OR id LIKE 'auto:source:%' OR id LIKE 'auto:x-original:%' OR id LIKE 'auto:promo-source:%')").all()
 ]);
 const grace=config.dutyCycle.graceMinutes*60000;
 const fresh=value=>time(value)>0&&time(value)<=asOf&&asOf-time(value)<grace;
 // Allow the next half-hour probe and one delayed GitHub delivery for explicit work.
 const recentRequest=value=>time(value)>0 && time(value)<=asOf && asOf-time(value)<60*60000;
 const enabled=id=>workflows.some(w=>w.id===id&&w.enabled&&!w.paused&&w.schedulerOwner==='platform');
 const history=settings.find(s=>s.id==='history')||{};
 const collectorAttempts=[...runs,...(history.runner?.collectorSlots||[])];
 const collector=config.plannedCollectorSlots.some(slot=>fresh(slot.scheduledAt)&&!collectorAttempts.some(run=>
  run.slot===slot.slot||(run.workflowId===slot.workflowId&&time(run.scheduledAt)===time(slot.scheduledAt))));
 const publicHistory=config.accounts.length>0&&config.plannedHistorySlots.some(slot=>fresh(slot)&&config.accounts.some(account=>{
  const state=history.accounts?.[account.id]||{};
  // An unsuccessful attempt also counts: a stalled reader needs explicit handling.
  return Math.max(time(state.observedAt),time(state.lastAttemptAt))<time(slot);
 }));
 const collect=runs.some(run=>run.type==='collect'&&run.status==='waiting'&&run.trigger!=='scheduled'&&recentRequest(run.at)&&enabled(run.workflowId));
 const draft=(jobs.results||[]).some(job=>recentRequest(job.created)&&(job.id.startsWith('preview:')||runs.some(run=>run.id==='ai:'+job.id&&run.type==='draft'&&run.status==='waiting'&&enabled(run.workflowId))));
 const lookup=device?JSON.parse(device.value):{};
 return {wake:collector||publicHistory||collect||draft||(['waiting','starting','pending'].includes(lookup.state)&&Number.isFinite(lookup.expiresAt)&&lookup.expiresAt>asOf)};
}

const observationName='wake_observations';
const observationTtl=48*60*60*1000;
const observationLimit=192;
const providerStates=new Set(['Starting','Unknown','Created','Queued','Provisioning','Available','Awaiting','Assignment','Unavailable','Deleted','Moved','Shutdown','Stopped','Archived','Updating','Rebuilding','Failed','Exporting']);
const invalidObservation=()=>{throw Object.assign(new Error('Invalid wake observation'),{status:400})};
async function runnerObservation(env){
 const row=await env.DB.prepare("SELECT data FROM objects WHERE kind='settings' AND id='history'").first();
 const history=row?JSON.parse(row.data):{},runner=history.runner||{};
 return {receivedAt:history.lastAttemptAt||null,healthy:runner.healthy===true,schedulerAt:runner.schedulerAt||null,
  idleAt:runner.idleAt||null,wakeAt:runner.wakeAt||null,startedAt:runner.startedAt||null,bootId:runner.bootId||null};
}
async function wakeObservations(env,asOf){
 const row=await env.DB.prepare('SELECT value FROM private_settings WHERE name=?').bind(observationName).first();
 return (row?JSON.parse(row.value):[]).filter(r=>time(r.observedAt)>asOf-observationTtl&&time(r.observedAt)<=asOf).slice(-observationLimit);
}
// Called only by the authenticated Actions ingestion endpoint; never stores provider credentials.
export async function recordWakeObservation(env,body,asOf=Date.now()){
 if(!body||Array.isArray(body)||typeof body!=='object')invalidObservation();
 const {runId,event,phase,observedAt,state,status,startRequested,startResult,startState=null,startRequestedAt=null}=body;
 const observed=time(observedAt);
 if(typeof runId!=='string'||!/^\d{1,24}$/.test(runId)||!['schedule','workflow_dispatch'].includes(event)||!['before','after'].includes(phase)||
  typeof observedAt!=='string'||!Number.isFinite(asOf)||!observed||observed>asOf||observed<=asOf-observationTtl||
  !['available','unavailable','permission_denied'].includes(status)||!(status==='available'?providerStates.has(state):state===null)||
  typeof startRequested!=='boolean'||!['not_requested','pending','succeeded','already_running','failed'].includes(startResult)||
  (!startRequested&&startResult!=='not_requested')||(startRequested&&(phase==='before'?startResult!=='pending':!['succeeded','already_running','failed'].includes(startResult)))||
  (phase==='after'&&!startRequested)||
  (startState!==null&&(phase!=='after'||startResult!=='succeeded'||!providerStates.has(startState)))||
  (startRequestedAt!==null&&(phase!=='after'||startResult!=='succeeded'||!time(startRequestedAt)||time(startRequestedAt)>observed))||
  ((startState===null)!==(startRequestedAt===null)))invalidObservation();
 const record={runId,event,phase,observedAt:new Date(observed).toISOString(),state,status,startRequested,startResult,...(startState!==null?{startState,startRequestedAt:new Date(time(startRequestedAt)).toISOString()}:{})};
 const records=await wakeObservations(env,asOf);
 const existing=records.find(r=>r.runId===runId&&r.phase===phase);
 if(existing){
  const {runnerBefore,...metadata}=existing;
  if(JSON.stringify(metadata)!==JSON.stringify(record))invalidObservation();
  return {ok:true};
 }
 if(phase==='before'&&startRequested)record.runnerBefore=await runnerObservation(env);
 records.push(record);records.sort((a,b)=>time(a.observedAt)-time(b.observedAt));
 await env.DB.prepare('INSERT INTO private_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').bind(observationName,JSON.stringify(records.slice(-observationLimit))).run();
 return {ok:true};
}
export async function wakeLifecycleSummary(env,asOf=Date.now()){
 const [observations,runner]=await Promise.all([wakeObservations(env,asOf),runnerObservation(env)]);
 const transitions=observations.filter(after=>after.phase==='after'&&after.event==='schedule'&&after.status==='available'&&after.state==='Available'&&after.startRequested&&['succeeded','already_running'].includes(after.startResult)).flatMap(after=>{
  const before=observations.find(r=>r.runId===after.runId&&r.event==='schedule'&&r.phase==='before'&&r.status==='available'&&['Shutdown','Stopped'].includes(r.state)&&r.startRequested&&time(r.observedAt)<time(after.observedAt));
  return before?[{runId:after.runId,from:before.state,to:after.state,beforeAt:before.observedAt,afterAt:after.observedAt}]:[];
 });
 // A successful POST state plus independent runner resumption is a separate kind of evidence.
 // It never supplies invented provider states or certifies provider sleep.
 const resumes=observations.filter(after=>after.phase==='after'&&after.event==='schedule'&&after.startRequested&&after.startResult==='succeeded'&&['Starting','Provisioning','Queued','Available'].includes(after.startState)).flatMap(after=>{
  const request=time(after.startRequestedAt),before=observations.find(r=>r.runId===after.runId&&r.event==='schedule'&&r.phase==='before'&&r.startRequested&&time(r.observedAt)<=request);
  if(!before)return [];
  const previous=before.runnerBefore||{},heartbeat=time(previous.schedulerAt),scheduler=time(runner.schedulerAt),received=time(runner.receivedAt);
  if(!previous.healthy||!runner.healthy||!heartbeat||heartbeat>time(previous.receivedAt)||time(previous.receivedAt)>time(before.observedAt)||request-heartbeat<=120000||request-time(previous.receivedAt)<=120000||
   scheduler<=request||scheduler>received||received>asOf)return [];
  const idle=time(runner.idleAt),wake=time(runner.wakeAt),started=time(runner.startedAt);
  const idleResume=idle>=heartbeat&&idle<=request-120000&&wake>=request&&wake-idle>120000&&wake>time(previous.wakeAt);
  const hostBoot=id=>typeof id==='string'&&id.length>0&&!id.startsWith('process-');
  const bootResume=hostBoot(previous.bootId)&&hostBoot(runner.bootId)&&previous.bootId!==runner.bootId&&started>=request;
  const resumed=idleResume?wake:bootResume?started:0;
  if(!resumed||resumed>request+10*60000||resumed>scheduler)return [];
  return [{kind:'scheduled-start-and-runner-resume',runId:after.runId,beforeAt:before.observedAt,requestedAt:after.startRequestedAt,
   afterAt:new Date(resumed).toISOString(),startState:after.startState,lastHeartbeatAt:previous.schedulerAt,
   runnerEvidence:idleResume?'idle-gap':'boot-change',idleAt:idleResume?runner.idleAt:null,bootId:runner.bootId}];
 });
 const confirmedScheduledRunnerResume=resumes.at(-1)||null,last=observations.at(-1);
 const lastObservationStatus=last?{status:last.status,state:last.state,startState:last.startState||null,
  description:transitions.at(-1)?.runId===last.runId?'scheduled-provider-transition':confirmedScheduledRunnerResume?.runId===last.runId?'scheduled-start-and-runner-resume':last.status==='permission_denied'?'provider-details-permission-denied':last.status==='unavailable'?'provider-details-unavailable':'provider-state-observed'}:null;
 return {retentionHours:48,observations,confirmedScheduledWake:transitions.at(-1)||null,confirmedScheduledRunnerResume,lastObservationStatus};
}
