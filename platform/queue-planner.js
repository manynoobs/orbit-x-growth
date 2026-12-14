import {selectFeedbackCandidates} from './feedback.js';
const HOUR=3600000;
const at=v=>Date.parse(v)||0;
const remote=i=>i.bufferPostId||i.publishedId||i.id?.startsWith('buffer:');
const active=i=>['waiting','scheduled','sending','dispatching','unknown'].includes(i.status);
const hourly=w=>(w?.type||w?.id)==='buffer-hourly'||w?.templateId==='buffer-hourly';
export const queueBucket=now=>Math.floor((now-17*60000)/(8*HOUR));
export function publicationEnabled(workflow,account){
 const type=workflow?.type||workflow?.id;
 return !!(workflow?.schedulerOwner==='platform'&&workflow.enabled&&!workflow.paused&&!workflow.config?.paused&&workflow.config?.enabled!==false&&!workflow.config?.draftOnly&&account?.channelId&&account.active!==false&&!account.paused&&account.role!=='reader'&&(!workflow.accountId||workflow.accountId===account.id)&&!['collect','draft-review','x-comments','buffer-other'].includes(type)&&!String(type).startsWith('buffer-other:'));
}
export function readyForQueue(item,workflow,account){
 return publicationEnabled(workflow,account)&&item.schedulerOwner==='platform'&&item.kind==='post'&&item.status==='ready'&&typeof item.text==='string'&&!!item.text.trim()&&!remote(item)&&!item.schedulePreviewId&&!(item.dueAt&&item.automaticSchedule===false)&&!item.excluded&&!item.withdrawn&&!item.withdrawnAt&&!item.parentUrl&&!item.parentId;
}
// Pure plans: callers persist these under the existing queue lease, before dispatch.
export function feedbackSlotPlan(items,workflows,observations,{now=Date.now(),accounts,queues=new Map()}={}){
 const patches=[],completed=[];
 for(const w of workflows){
  if(!hourly(w)||!w.enabled||w.paused||w.config?.paused||w.schedulerOwner!=='platform'||w.lastFeedbackBucket>=queueBucket(now)||w.lastRefillBucket>=queueBucket(now))continue;
  const rows=items.filter(i=>i.workflowId===w.id&&(!w.accountId||w.accountId===i.accountId)&&i.schedulerOwner==='platform'&&i.status==='waiting'&&(i.batch==='posts.json'||i.id?.startsWith('buffer-hourly:')||i.automaticSchedule===true)&&!remote(i)&&!i.schedulePreviewId&&!i.pendingText&&!i.excluded&&!i.withdrawn&&!i.withdrawnAt&&!i.parentUrl&&!i.parentId&&at(i.dueAt)>now&&(i.kind==='post'||!i.kind)).sort((a,b)=>at(a.dueAt)-at(b.dueAt));
  for(const accountId of new Set(rows.map(i=>i.accountId))){
   const account=accounts?.find(a=>a.id===accountId);
   if(accounts&&(!queues.has(accountId)||!publicationEnabled(w,account)))continue;
   // Provider posts and explicit/manual appointments never become movable slots.
   const protectedRows=[...items.filter(i=>i.accountId===accountId&&active(i)&&!rows.includes(i)),...(queues.get(accountId)||[]).filter(active)];
   const candidates=rows.filter(i=>i.accountId===accountId&&!protectedRows.some(p=>Math.abs(at(p.dueAt)-at(i.dueAt))<60000));
   const selected=selectFeedbackCandidates(candidates,observations,{now,accountId,workflowId:w.id,historyItems:items,count:100,policy:w.config?.feedbackPolicy});
   if(!selected.summary.families.some(d=>d.ready&&d.weight!==1))continue;
   const high=new Set(selected.summary.families.filter(f=>f.status==='high').map(f=>f.rootId));
   const fresh=items.filter(i=>i.workflowId===w.id&&i.accountId===accountId&&!i.dueAt&&i.feedbackGeneration>0&&high.has(i.feedbackRootId)&&readyForQueue(i,w,account||{channelId:true}));
   const ids=new Set(selected.items.map(i=>i.id)),ranked=[...selected.items,...candidates.filter(i=>!ids.has(i.id))];
   const variants=[...ranked.filter(i=>i.feedbackGeneration>0),...fresh],originals=ranked.filter(i=>!variants.includes(i)),ordered=[];
   // Reserve at most one in four movable slots for tests, including siblings.
   // Explicit reservations let a fresh test escape the weighted family's old FIFO.
   while(originals.length||variants.length){
    const n=ordered.length,slot=candidates[n]?.dueAt;
    const next=n%4===0?variants.findIndex(v=>!ordered.slice(-3).some(p=>(p.feedbackRootId||p.id)===v.feedbackRootId)&&!protectedRows.some(p=>(p.feedbackRootId||p.id)===v.feedbackRootId&&slot&&Math.abs(at(p.dueAt)-at(slot))<4*HOUR)):-1;
    if(next>=0)ordered.push(variants.splice(next,1)[0]);
    else if(originals.length)ordered.push(originals.shift());
    else {ordered.push(...variants);break;}
   }
   ordered.forEach((item,n)=>{
    const dueAt=candidates[n]?.dueAt;
    if(dueAt&&item.dueAt!==dueAt)patches.push({id:item.id,status:'waiting',dueAt,spreadScheduledAt:isSpreadScheduled(candidates[n])?dueAt:null,allocatedAt:new Date(now).toISOString(),...(fresh.includes(item)?{automaticSchedule:true}:{})});
    // Keep displaced originals in the allocator, which continues the same cadence.
    else if(!dueAt&&item.dueAt)patches.push({id:item.id,status:'ready',dueAt:null});
   });
   completed.push({id:w.id,lastFeedbackBucket:queueBucket(now)});
  }
 }
 return {patches,workflows:completed};
}
const formatters=new Map();
function localParts(time,timezone){
 if(!formatters.has(timezone))formatters.set(timezone,new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}));
 const parts=formatters.get(timezone).formatToParts(time);
 const p=Object.fromEntries(parts.map(v=>[v.type,v.value]));return {day:`${p.year}-${p.month}-${p.day}`,slot:`${p.hour}:${p.minute}`,hour:Number(p.hour)};
}
// A matching marker makes allocation idempotent after persistence or import.
export const isSpreadScheduled=item=>!!item?.dueAt&&item.spreadScheduledAt===item.dueAt;
function continuousSchedule(slots){
 if(!slots?.length)return true;
 const distinct=new Set(slots);
 return distinct.size===24&&Array.from({length:24},(_,h)=>String(h).padStart(2,'0')+':'+slots[0].slice(3)).every(s=>distinct.has(s));
}
function hash(parts){
 let value=2166136261;
 for(const char of parts.join('/'))value=Math.imul(value^char.charCodeAt(0),16777619);
 return value>>>0;
}
export function spreadMinute(accountId,workflowId,day,hour){
 return 6+hash([accountId,workflowId,day,hour])%47;
}
function windows(slots,local){
 if(continuousSchedule(slots))return [[6,52,'hour']];
 const minutes=[...new Set(slots.filter(s=>Number(s.slice(0,2))===local.hour).map(s=>Number(s.slice(3))))].sort((a,b)=>a-b);
 return minutes.map((m,n)=>[Math.max(0,m-15,n?Math.floor((minutes[n-1]+m)/2)+1:0),Math.min(59,m+15,n+1<minutes.length?Math.floor((m+minutes[n+1])/2):59),m]);
}
function windowTimes(hour,local,slots,accountId,workflowId,blocked){
 return windows(slots,local).filter(window=>!blocked?.(hour,local,window)).flatMap(([lo,hi,key])=>{
  const first=key==='hour'?spreadMinute(accountId,workflowId,local.day,local.hour):lo+hash([accountId,workflowId,local.day,local.hour,key])%(hi-lo+1);
  // Nearby alternatives retain the slot window when another known account uses it.
  return Array.from({length:hi-lo+1},(_,n)=>hour+(lo+(first-lo+n)%(hi-lo+1))*60000);
 });
}
// Walk real local hour boundaries; 15-minute stepping covers fractional zones and DST.
function* availableTimes(now,timezone,slots,accountId,workflowId,blocked){
 const start=Math.floor(now/(15*60000))*15*60000-HOUR;
 for(let hour=start;hour<=now+31*24*HOUR;hour+=15*60000){
  const local=localParts(hour,timezone);
  if(!local.slot.endsWith(':00'))continue;
  for(const time of windowTimes(hour,local,slots,accountId,workflowId,blocked))if(time>now+60000)yield time;
 }
}
export function readySlotPlan(items,workflows,accounts,queues,{now=Date.now(),observations=[]}={}){
 const patches=[],occupied=items.filter(i=>(active(i)||['sent','published'].includes(i.status)||i.status==='ready')&&(i.dueAt||i.sentAt)).map(i=>({...i,dueAt:i.dueAt||i.sentAt}));
 for(const [accountId,rows] of queues)occupied.push(...rows.filter(active).map(i=>({...i,accountId})));
 const ordered=[...items],groups=new Map();
 items.forEach((item,index)=>{
  const w=workflows.find(w=>w.id===item.workflowId),account=accounts.find(a=>a.id===item.accountId);
  if(item.dueAt||!readyForQueue(item,w,account)||!queues.has(item.accountId))return;
  const key=JSON.stringify([item.accountId,item.workflowId]);
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push({item,index});
 });
 for(const rows of groups.values()){
  const candidates=rows.map(r=>r.item),{accountId,workflowId}=candidates[0];
  const wfForGroup=workflows.find(w=>w.id===workflowId);
  const selected=selectFeedbackCandidates(candidates,observations,{now,accountId,workflowId,historyItems:items,count:100,policy:wfForGroup?.config?.feedbackPolicy});
  if(!selected.summary.families.some(d=>d.ready&&d.weight!==1))continue;
  const ids=new Set(selected.items.map(i=>i.id)),ranked=[...selected.items,...candidates.filter(i=>!ids.has(i.id))];
  rows.forEach((row,n)=>{ordered[row.index]=ranked[n];});
 }
 for(const item of ordered){
  const w=workflows.find(w=>w.id===item.workflowId),account=accounts.find(a=>a.id===item.accountId);
  if(!readyForQueue(item,w,account)||!queues.has(item.accountId))continue;
  if(isSpreadScheduled(item)&&at(item.dueAt)>now){
   if(!occupied.some(i=>i.id!==item.id&&Math.abs(at(i.dueAt)-at(item.dueAt))<60000))patches.push({id:item.id,status:'waiting',automaticSchedule:true});
   continue;
  }
  const config=w.config||{},timezone=config.timezone||account.timezone||'Asia/Hong_Kong';
  const other=occupied.filter(i=>i.id!==item.id);
  // Existing automatic appointments keep their local hour when first spread.
  const anchor=at(item.dueAt)>now?at(item.dueAt)-Number(localParts(at(item.dueAt),timezone).slot.slice(3))*60000-60001:now;
  const continuous=continuousSchedule(config.scheduleSlots);
  const lastQueued=!item.dueAt&&continuous?Math.max(now,...queues.get(account.id).filter(active).map(i=>at(i.dueAt))):Math.max(now,anchor);
  const own=other.filter(i=>i.accountId===item.accountId&&i.workflowId===w.id),dailyCounts=new Map();
  for(const row of own){const day=localParts(at(row.dueAt),timezone).day;dailyCounts.set(day,(dailyCounts.get(day)||0)+1);}
  const occupiedSlots=new Set();
  for(const row of other.filter(i=>i.accountId===account.id)){
   const local=localParts(at(row.dueAt),timezone),minute=Number(local.slot.slice(3));
   for(const [lo,hi,key] of windows(config.scheduleSlots,local))if(continuous||minute>=lo&&minute<=hi)occupiedSlots.add(`${local.day}/${local.hour}/${key}`);
  }
  const blocked=(_hour,local,window)=>occupiedSlots.has(`${local.day}/${local.hour}/${window[2]}`)||!!(config.dailyLimit&&(dailyCounts.get(local.day)||0)>=config.dailyLimit);
  for(const time of availableTimes(lastQueued,timezone,config.scheduleSlots,account.id,w.id,blocked)){
   const local=localParts(time,timezone);
   if(config.startHour!==undefined&&config.endHour!==undefined){const {startHour:s,endHour:e}=config;if(s<=e?(local.hour<s||local.hour>e):(local.hour<s&&local.hour>e))continue;}
   if(other.some(i=>Math.abs(at(i.dueAt)-time)<60000))continue;
   if(config.intervalMinutes&&own.some(i=>Math.abs(at(i.dueAt)-time)<config.intervalMinutes*60000))continue;
   const dueAt=new Date(time).toISOString();
   const patch={id:item.id,status:'waiting',dueAt,spreadScheduledAt:dueAt,allocatedAt:new Date(now).toISOString(),automaticSchedule:true};
   patches.push(patch);
   const oldIndex=occupied.findIndex(i=>i.id===item.id);
   if(oldIndex>=0)occupied.splice(oldIndex,1);
   occupied.push({...item,...patch});break;
  }
 }
 return patches;
}
