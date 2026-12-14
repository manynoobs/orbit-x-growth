import {readCollection} from './ops.js';
import {feedbackTargets,ingestFeedback,FEEDBACK_POLICY} from './feedback.js';
const norm=s=>String(s||'').replace(/^@/,'').toLowerCase();
const time=s=>Date.parse(s)||0;
const iso=n=>new Date(n).toISOString();
const xid=s=>String(s||'').match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+|i)\/status\/(\d+)(?:[/?#]|$)/)?.[1]||null;
const external=r=>r.externalXId||xid(r.url)||r.evidence?.find(e=>e.source==='public-x')?.id;
async function setting(env,id){const r=await env.DB.prepare("SELECT data FROM objects WHERE kind='settings' AND id=?").bind(id).first();return r?JSON.parse(r.data):{};}
async function save(env,kind,row){await env.DB.prepare('INSERT INTO objects(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').bind(kind,row.id,JSON.stringify(row)).run();}
function zoneParts(at,timezone){return Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));}
function scheduled(day,slot,timezone){const target=Date.parse(`${day}T${slot}:00Z`);let at=target;for(let i=0;i<2;i++){const p=zoneParts(at,timezone);at+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}return iso(at);}
export async function historyConfig(env,asOf=Date.now()){
 const [accounts,workflows]=await Promise.all(['accounts','workflows'].map(k=>readCollection(env,k)));
 const dutyCycle={timezone:'Asia/Hong_Kong',scheduleSlots:['01:17','07:17','13:17','19:17'],graceMinutes:30,completionGraceMinutes:50,minimumReadIntervalSeconds:7200,historyIntervalSeconds:21600,bufferSyncMinutes:Math.max(5,Number(env.ACTIVITY_SYNC_MINUTES)||30),cronToleranceMinutes:5};
 const p=zoneParts(asOf,dutyCycle.timezone);dutyCycle.date=`${p.year}-${p.month}-${p.day}`;
 const plannedHistorySlots=[];
 for(const delta of [-2,-1,0]){const day=iso(Date.parse(dutyCycle.date+'T12:00:00Z')+delta*86400000).slice(0,10);for(const slot of dutyCycle.scheduleSlots)plannedHistorySlots.push(scheduled(day,slot,dutyCycle.timezone));}
 const expectedHistoryAt=plannedHistorySlots.filter(s=>time(s)<=asOf-dutyCycle.completionGraceMinutes*60000).sort().at(-1)||null;
 const plannedCollectorSlots=[],collectorSchedules=[];
 for(const w of workflows.filter(w=>w.enabled&&!w.paused&&w.schedulerOwner==='platform'&&w.config?.provider!=='buffer'&&['draft-review','collect','replies','promo','social','social30'].includes(w.type||w.id))){
  const timezone=w.config?.timezone||dutyCycle.timezone,local=zoneParts(asOf,timezone),today=`${local.year}-${local.month}-${local.day}`;
  const scheduleSlots=w.config?.scheduleSlots||['07:17','13:17','19:17'],boundaryAt=iso(Math.max(time(w.cutoverAt),time(w.createdAt),time(w.updatedAt))),scheduleKey=JSON.stringify([timezone,scheduleSlots,w.configVersion||null,boundaryAt]);
  collectorSchedules.push({workflowId:w.id,timezone,scheduleSlots,boundaryAt,scheduleKey});
  for(const delta of [-2,-1,0,1]){const day=iso(Date.parse(today+'T12:00:00Z')+delta*86400000).slice(0,10);for(const slot of scheduleSlots)if(/^([01]\d|2[0-3]):[0-5]\d$/.test(slot)){const scheduledAt=scheduled(day,slot,timezone);if(time(scheduledAt)>=time(boundaryAt))plannedCollectorSlots.push({workflowId:w.id,scheduleKey,slot:`${w.id}:${day}:${slot}`,scheduledAt,...(w.cutoverAt?{cutoverAt:w.cutoverAt}:{})});}}
 }
 return {accounts:accounts.filter(a=>a.role!=='reader'&&!a.archived&&a.active!==false).map(a=>({id:a.id,handle:norm(a.handle)})),readerAccount:norm(env.X_READER_ACCOUNT||workflows.find(w=>w.config?.readerAccount)?.config.readerAccount||accounts.find(a=>a.role==='reader'&&!a.archived&&a.active!==false)?.handle),intervalSeconds:21600,dutyCycle,collectorSchedules,plannedCollectorSlots,plannedHistorySlots,expectedHistoryAt};
}
// Missing receipts are only inferred for slots observed before their scheduled time.
export function collectorExpectations(config,previous=[],asOf=Date.now()){
 const schedules=new Map(config.collectorSchedules.map(s=>[s.workflowId,s]));
 const retained=previous.filter(s=>schedules.get(s.workflowId)?.scheduleKey===s.scheduleKey&&time(s.observedAt)<time(s.scheduledAt)&&time(s.scheduledAt)>=Math.max(asOf-86400000,time(schedules.get(s.workflowId).boundaryAt)));
 const future=config.plannedCollectorSlots.filter(s=>time(s.scheduledAt)>asOf).map(s=>({...s,observedAt:iso(asOf)}));
 return [...new Map([...future,...retained].map(s=>[s.slot,s])).values()].sort((a,b)=>time(a.scheduledAt)-time(b.scheduledAt));
}
export function collectorScheduleSummary(config,evidence={},receipts=[],asOf=Date.now()){
 const expected=collectorExpectations(config,evidence.collectorExpectations||[],asOf),grace=config.dutyCycle.completionGraceMinutes*60000;
 return config.collectorSchedules.map(schedule=>{
  const due=expected.filter(s=>s.workflowId===schedule.workflowId&&time(s.scheduledAt)+grace<=asOf).map(s=>{
   const matches=receipts.filter(r=>(r.slot===s.slot||(r.workflowId===s.workflowId&&time(r.scheduledAt)===time(s.scheduledAt)))&&(r.type==='collect'&&r.trigger==='scheduled'||!r.type));
   const receipt=matches.find(r=>['failed','error'].includes(r.status))||matches.find(r=>['success','completed'].includes(r.status))||matches[0];
   const completedAt=receipt?.completedAt||receipt?.finishedAt||null;
   const status=!receipt?'missing':['failed','error'].includes(receipt.status)?'failed':['success','completed'].includes(receipt.status)?(!time(completedAt)||time(completedAt)>time(s.scheduledAt)+grace?'delayed':'success'):'delayed';
   return {...s,status,receiptId:receipt?.id||null,receiptStatus:receipt?.status||null,completedAt};
  });
  return {...schedule,nextExpectedAt:config.plannedCollectorSlots.filter(s=>s.workflowId===schedule.workflowId&&time(s.scheduledAt)>asOf).map(s=>s.scheduledAt).sort()[0]||null,observedFrom:expected.filter(s=>s.workflowId===schedule.workflowId).map(s=>s.observedAt).sort()[0]||null,due};
 });
}
export async function collectorDashboard(env,asOf=Date.now()){
 const [config,evidence,history,runs]=await Promise.all([historyConfig(env,asOf),setting(env,'history-evidence'),setting(env,'history'),readCollection(env,'runs')]);
 return collectorScheduleSummary(config,evidence,[...runs,...(history.runner?.collectorSlots||[])],asOf);
}
// Called only before an actual scheduled history read, never by configuration or dashboard reads.
export async function historyFeedbackTargets(env){
 const [config,items]=await Promise.all([historyConfig(env),readCollection(env,'items')]),targets=[];
 for(const account of config.accounts){
  const workflows=new Set(items.filter(i=>i.accountId===account.id&&i.workflowId&&['sent','published'].includes(i.status)&&xid(i.url)).map(i=>i.workflowId));
  for(const workflowId of workflows){const result=await feedbackTargets(env,{accountId:account.id,workflowId});targets.push(...result.targets.map(t=>({...t,accountId:account.id,workflowId})));}
 }
 return {targets};
}
export async function ingestHistory(env,body){
 const at=iso(Date.now()),config=await historyConfig(env),old=await setting(env,'history'),items=await readCollection(env,'items');
 const states={...old.accounts};let updated=0;
 for(const account of config.accounts){
  const incoming=(body.accounts||[]).filter(r=>r.accountId===account.id);
  const previous=states[account.id]||{};
  if(!incoming.length&&body.runnerOnly)continue;
  if(incoming.length!==1){states[account.id]={...previous,status:'unavailable',lastAttemptAt:at,message:'公開時間線未完成'};continue;}
  const poll=incoming[0],observed=time(poll.observedAt);
  if(poll.status==='unavailable'&&!observed){states[account.id]={...previous,status:'unavailable',lastAttemptAt:at,message:'公開讀取停止，未取得量測時間',feedback:{processed:0,reason:'public-read-stopped'}};continue;}
  if(norm(poll.handle)!==account.handle||!observed||observed>Date.now()+60000||observed<time(previous.observedAt)){states[account.id]={...previous,status:'unavailable',lastAttemptAt:at,message:'時間線身分或時間不符'};continue;}
  let rejected=0,count=0;const changed=[],validRecords=new Map();
  const eligible=items.filter(i=>i.accountId===account.id&&i.workflowId&&['sent','published'].includes(i.status)&&xid(i.url)&&observed-time(i.sentAt||i.publishedAt)>=FEEDBACK_POLICY.minAgeHours*3600000&&observed-time(i.sentAt||i.publishedAt)<=FEEDBACK_POLICY.maxAgeHours*3600000);
  for(const record of (poll.records||[]).slice(0,200)){
   const id=String(record.id||''),sent=time(record.sentAt),parent=record.parentId?String(record.parentId):null;
   if(!/^\d+$/.test(id)||norm(record.handle)!==account.handle||xid(record.url)!==id||!sent||sent>observed+60000||(parent&&!/^\d+$/.test(parent))){rejected++;continue;}
   validRecords.set(id,record);
   const kind=parent?'reply':'post';
   const matches=items.filter(i=>i.accountId===account.id&&external(i)===id&&i.kind===kind);
   // Source-parent and matching text are never delivery evidence for a review draft.
   const previousItem=matches.find(i=>i.status==='sent')||matches.find(i=>i.bufferPostId)||matches[0];
   const parentSource=parent?items.find(i=>xid(i.parentUrl)===parent||xid(i.sourceUrl)===parent):null;
   const parentFromReply=parentSource&&xid(parentSource.parentUrl)===parent;
   const row={...(previousItem||{}),id:previousItem?.id||`public-x:${account.id}:${id}`,accountId:account.id,workflowId:previousItem?.workflowId||`public-history:${account.id}`,kind,status:'sent',externalXId:id,text:record.text||'',url:`https://x.com/${account.handle}/status/${id}`,sentAt:iso(sent),providerUpdatedAt:poll.observedAt,
    ...(parent?{parentUrl:(parentFromReply?parentSource.parentUrl:parentSource?.sourceUrl)||`https://x.com/i/status/${parent}`,parentText:(parentFromReply?parentSource.parentText:parentSource?.sourceText)||null}:{}),
    evidence:[...(previousItem?.evidence||[]).filter(e=>e.source!=='public-x'),{source:'public-x',id,handle:account.handle,parentId:parent,observedAt:poll.observedAt}]};
   changed.push(row);if(previousItem)items[items.indexOf(previousItem)]=row;else items.push(row);count++;updated++;
  }
  if(changed.length)await env.DB.prepare("INSERT INTO objects(kind,id,data) SELECT 'items',json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(changed)).run();
  const feedback={processed:0,missing:0,reasons:{}};
  for(const item of eligible){
   const id=xid(item.url),record=validRecords.get(id);let reason;
   if(!record)reason=poll.status==='unavailable'?'public-read-unavailable':'publication-not-returned';
   // Buffer records delivery acknowledgement; X returns the publication time to the second.
   else if(Math.abs(time(record.sentAt)-time(item.sentAt))>120000)reason='publication-time-mismatch';
   else if(!Number.isSafeInteger(record.impressions)||record.impressions<0)reason=record.impressionsReason||'impressions-unavailable';
   else try{
    await ingestFeedback(env,{accountId:account.id,workflowId:item.workflowId,observations:[{itemId:item.id,externalId:id,source:'x-public',metric:'impressions',value:record.impressions,measuredAt:poll.observedAt}]});feedback.processed++;
   }catch(e){if(e.status!==400)throw e;reason='assignment-or-measurement-unavailable';}
   if(reason){feedback.missing++;feedback.reasons[reason]=(feedback.reasons[reason]||0)+1;}
  }
  const ok=poll.status==='ok'&&!rejected&&poll.coverage?.complete===true;
  states[account.id]={...previous,status:ok?'ok':'partial',observedAt:poll.observedAt,lastAttemptAt:at,syncedAt:poll.status==='ok'?poll.observedAt:previous.syncedAt||null,received:count,rejected,coverage:poll.coverage||null,feedback};
 }
 const active=Object.fromEntries(config.accounts.map(a=>[a.id,states[a.id]||{status:'unavailable'}]));
 const state={id:'history',accounts:active,lastAttemptAt:at,partial:Object.values(active).some(a=>a.status!=='ok'||time(a.observedAt)<time(config.expectedHistoryAt)),runner:body.runner||old.runner||null};
 await save(env,'settings',state);await recordHistoryEvidence(env,at);return {updated,...state};
}
// Only versioned per-account snapshots can certify a full observation window.
const evidenceVersion=2;
function observedSamples(evidence){
 return [...new Map((evidence?.samples||[]).filter(s=>time(s.at)).map(s=>[iso(Math.floor(time(s.at)/3600000)*3600000),s])).values()].sort((a,b)=>time(a.at)-time(b.at));
}
export function observationSummary(evidence={}){
 const samples=observedSamples(evidence),last=samples.at(-1);
 const hoursRecorded=Math.min(24,samples.reduce((n,s,i)=>n+(i>0&&Math.floor(time(s.at)/3600000)-Math.floor(time(samples[i-1].at)/3600000)===1?1:0),0));
 return {hoursRecorded,complete24Hours:evidence.version===evidenceVersion&&evidence.complete24Hours===true,lastSampleAt:last?.at||null,
  latestReaderAt:Object.values(last?.accounts||{}).filter(a=>a.status==='ok').map(a=>a.observedAt).filter(a=>time(a)&&time(a)<=time(last.at)+60000).sort().at(-1)||null,
  slotsDue:evidence.dueCollectorSlots?.length||0,slotsCompleted:evidence.version===evidenceVersion?(evidence.completedCollectorSlots?.length||0):0};
}
export async function recordHistoryEvidence(env,at=iso(Date.now())){
 const [history,old,items,runs,settings]=await Promise.all([setting(env,'history'),setting(env,'history-evidence'),readCollection(env,'items'),readCollection(env,'runs'),readCollection(env,'settings')]);
 const scheduledAt=iso(Math.floor(time(at)/3600000)*3600000),hour=scheduledAt.slice(0,13),runner=history.runner||{};
 const config=await historyConfig(env,time(at)),live=settings.find(s=>s.id==='live')||{};
 const bufferAccounts=Object.fromEntries(config.accounts.map(a=>[a.id,settings.find(s=>s.id===`live:${a.id}`)||live.accounts?.[a.id]||{status:'unavailable'}]));
 const snapshot={version:evidenceVersion,at,scheduledAt,hour,dutyCycle:config.dutyCycle,expectedHistoryAt:config.expectedHistoryAt,accountIds:config.accounts.map(a=>a.id),accounts:history.accounts||{},bufferAccounts,runner,uptimeSeconds:time(runner.startedAt)?Math.max(0,Math.floor((time(at)-time(runner.startedAt))/1000)):null,
  schedulerAt:runner.schedulerAt||null,idleAt:runner.idleAt||null,wakeAt:runner.wakeAt||null,
  posts:items.filter(i=>i.kind==='post'&&i.status==='sent'&&time(i.sentAt)>=time(at)-86400000).length,replies:items.filter(i=>i.kind==='reply'&&i.status==='sent'&&time(i.sentAt)>=time(at)-86400000).length,
  latestRunAt:runs.map(r=>r.at).filter(Boolean).sort().at(-1)||null,
  bufferSyncedAt:Object.values(bufferAccounts).length&&Object.values(bufferAccounts).every(a=>time(a.syncedAt))?Object.values(bufferAccounts).map(a=>a.syncedAt).sort()[0]:null};
 const samples=[...(old.samples||[]).filter(s=>s.hour!==hour&&time(s.scheduledAt||s.at)>=time(scheduledAt)-86400000),snapshot].sort((a,b)=>time(a.at)-time(b.at)).slice(-25);
 const collectorSlots=[...(runner.collectorSlots||[]),...runs.filter(r=>r.trigger==='scheduled'&&r.type==='collect').map(r=>({...r,completedAt:r.completedAt||r.finishedAt}))];
 const dueSlots=config.plannedCollectorSlots.filter(s=>time(s.scheduledAt)>=Math.max(time(scheduledAt)-86400000,time(s.cutoverAt||samples[0]?.at))&&time(s.scheduledAt)<=time(at)-config.dutyCycle.completionGraceMinutes*60000);
 const completedSlots=dueSlots.filter(s=>collectorSlots.some(r=>(r.slot===s.slot||(r.workflowId===s.workflowId&&time(r.scheduledAt)===time(s.scheduledAt)))&&r.status==='success'&&time(r.completedAt)>=time(s.scheduledAt)&&time(r.completedAt)<=Math.min(time(at),time(s.scheduledAt)+config.dutyCycle.completionGraceMinutes*60000)));
 const slotsHonored=completedSlots.length===dueSlots.length;
 const complete=samples.length===25&&time(samples.at(-1)?.at)-time(samples[0]?.at)>=86400000&&samples.every((s,i)=>!i||time(s.scheduledAt)-time(samples[i-1].scheduledAt)===3600000)&&samples.every(s=>s.version===evidenceVersion&&s.accountIds?.length>0&&s.accountIds.every(id=>{
  const b=s.bufferAccounts?.[id],a=s.accounts?.[id],latest=time(b?.syncedAt),observed=time(a?.observedAt);
  return b?.status==='ok'&&latest>=time(s.at)-(s.dutyCycle.bufferSyncMinutes+s.dutyCycle.cronToleranceMinutes)*60000&&latest<=time(s.at)+60000&&a?.status==='ok'&&observed>=time(s.expectedHistoryAt)&&observed<=time(s.at)+60000;
 }))&&slotsHonored&&samples.some(s=>time(s.idleAt)>=time(samples[0].at)&&time(s.wakeAt)>time(s.idleAt)&&time(s.wakeAt)<=time(s.at));
 const value={id:'history-evidence',version:evidenceVersion,collectorExpectations:collectorExpectations(config,old.collectorExpectations||[],time(at)),samples,complete24Hours:complete,slotsHonored,dueCollectorSlots:dueSlots,completedCollectorSlots:completedSlots,dutyCycle:config.dutyCycle,windowHours:samples.length?Math.max(0,(time(at)-time(samples[0].at))/3600000):0};await save(env,'settings',value);return value;
}
