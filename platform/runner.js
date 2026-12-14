import {recordAccountCliIdentity} from './account-cli-identity.js';
import {readCollection} from './ops.js';
import {draft} from './ai.js';
import {randomKey} from './auth.js';
const now=()=>new Date().toISOString();
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
const text=v=>typeof v==='string'?v:null;
const reasons={reader_unavailable:'讀取帳號尚未可用',rate_limited:'X 讀取受到限流',login_required:'讀取帳號需要登入驗證',import_failed:'來源匯入未完成',collection_failed:'來源收集未完成',interrupted:'收集已中止'};
function collectorResult(body) {
 const counts={};
 for(const key of ['collected','imported','drafted','queued'])if(body.counts?.[key]!==undefined){
  if(!Number.isSafeInteger(body.counts[key])||body.counts[key]<0)fail('執行數量無效');
  counts[key]=body.counts[key];
 }
 const failed=body.status==='failed'||!!body.error,reason=failed?(reasons[body.reason]?body.reason:'collection_failed'):null;
 const details=Object.entries(counts).map(([key,value])=>({collected:'取得來源',imported:'新增來源',drafted:'完成草稿',queued:'加入擬稿佇列'}[key])+` ${value} 則`);
 return {status:failed?'failed':'success',counts,reason,finishedAt:now(),message:[failed?'唯讀收集未完成':'唯讀收集完成',...details,...(reason?[reasons[reason]]:[])].join('；')};
}
function collectorSlot(workflow,slot) {
 const c=workflow.config||{},suffix=typeof slot==='string'&&slot.startsWith(workflow.id+':')?slot.slice(workflow.id.length+1):'';
 const match=suffix.match(/^(\d{4}-\d{2}-\d{2}):([0-2]\d:[0-5]\d)$/);
 if(!match||!(c.scheduleSlots||['07:17','13:17','19:17']).includes(match[2]))return null;
 const target=Date.parse(`${match[1]}T${match[2]}:00Z`);if(!Number.isFinite(target))return null;
 let at=target;
 try{for(let i=0;i<2;i++){
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:c.timezone||'Asia/Hong_Kong',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
  at+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
 }}catch{return null;}
 return at<=Date.now()+60000&&at>=Date.now()-48*3600000?new Date(at).toISOString():null;
}
export async function runner(env,path,body={}) {
 if(path==='/api/runner/account-cli-identity')return recordAccountCliIdentity(env,body);
 if(path==='/api/runner/workflows')return {workflows:await readCollection(env,'workflows')};
 if(path==='/api/runner/enqueue-reviews') {
  const [items,workflows]=await Promise.all(['items','workflows'].map(k=>readCollection(env,k)));
  let queued=0;
  for(const item of items) {
   const workflow=workflows.find(w=>w.id===item.workflowId);
   if(item.text?.trim())continue;
   if(!(item.kind==='reply'&&item.id.startsWith('review:')&&item.parentText&&item.directReplies?.length||item.kind==='post'&&item.id.startsWith('source:')&&item.sourceText)||!workflow?.enabled||workflow.paused||workflow.schedulerOwner!=='platform')continue;
   if(await env.DB.prepare('SELECT 1 FROM ai_jobs WHERE item_id=? LIMIT 1').bind(item.id).first())continue;
   await draft(env,{itemId:item.id,automatic:true});queued++;
   if(queued>=10)break;
  }
  return {queued};
 }
 if(path==='/api/runner/sources') {
  if(!Array.isArray(body.records)||body.records.length>100)fail('每批最多 100 筆來源');
  const statements=[];
  for(const record of body.records){
   if(!record||!/^\d+$/.test(String(record.root_id)))fail('原帖編號無效');
   const row={id:'source:'+body.accountId+':'+body.workflowId+':'+record.root_id,workflowId:body.workflowId,accountId:body.accountId,kind:'post',text:'',status:'review',schedulerOwner:'platform',sourceText:text(record.root?.body)||'',sourceUrl:text(record.root_url),batch:text(record.batch),evidence:[{source:'read-only-x',id:String(record.root_id),query:text(record.query),metrics:record.metrics||null,body:text(record.root?.body),url:text(record.root_url)}],createdAt:now()};
   statements.push(env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(row.id,JSON.stringify(row)));
  }
  const results=statements.length?await env.DB.batch(statements):[];
  return {received:body.records.length,imported:results.reduce((n,r)=>n+(r.meta?.changes||0),0)};
 }
 if(path==='/api/runner/reviews') {
  if(!Array.isArray(body.records)||body.records.length>100)fail('每批最多 100 筆審稿');
  const statements=[];
  for(const record of body.records) {
   if(!record||!/^\d+$/.test(String(record.root_id)))fail('原帖編號無效');
   const root=record.root||{},draft=record.draft||{};
   const replies=(Array.isArray(record.replies)?record.replies:[]).filter(r=>String(r.parent)===String(record.root_id)).map(r=>({id:String(r.id),parent:String(r.parent),handle:text(r.handle),body:text(r.body)||'',url:text(r.url)}));
   const scope=(body.accountId||'main_publisher')==='main_publisher'&&(body.workflowId||'draft-review')==='draft-review'?'':(body.accountId||'main_publisher')+':'+(body.workflowId||'draft-review')+':';
   const row={id:'review:'+scope+record.root_id,workflowId:body.workflowId||'draft-review',accountId:body.accountId||'main_publisher',kind:'reply',text:text(draft.text)||'',status:'review',schedulerOwner:'platform',parentText:text(root.body)||'',parentUrl:text(record.root_url),sourceText:text(draft.source_body),sourceUrl:text(draft.source_url),batch:text(record.batch),directReplies:replies,evidence:replies.map(r=>({...r,source:'private-review-queue'})),createdAt:now()};
   // Repeated sync never resets a human edit, approval or exclusion.
   statements.push(env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(row.id,JSON.stringify(row)));
  }
  const imports=statements.length;
  if(imports)statements.push(env.DB.prepare("INSERT OR REPLACE INTO objects VALUES('settings','cloud-review-import',?)").bind(JSON.stringify({id:'cloud-review-import',status:'ok',at:now(),received:body.records.length})));
  const results=statements.length?await env.DB.batch(statements):[];
  return {received:body.records.length,imported:results.slice(0,imports).reduce((n,r)=>n+(r.meta?.changes||0),0)};
 }
 if(path==='/api/runner/claim-control') {
  const lease=randomKey(),until=new Date(Date.now()+30*60000).toISOString();
  // Never auto-retry an interrupted X read; retain its private lease for explicit handling.
  const row=await env.DB.prepare("UPDATE objects SET data=json_patch(data,?) WHERE kind='runs' AND id=(SELECT o.id FROM objects o LEFT JOIN overrides v ON v.kind='workflows' AND v.id=json_extract(o.data,'$.workflowId') JOIN objects w ON w.kind='workflows' AND w.id=json_extract(o.data,'$.workflowId') WHERE o.kind='runs' AND json_extract(o.data,'$.type')='collect' AND json_extract(o.data,'$.status')='waiting' AND coalesce(json_extract(json_patch(w.data,coalesce(v.data,'{}')),'$.paused'),0)=0 AND json_extract(json_patch(w.data,coalesce(v.data,'{}')),'$.enabled')=1 ORDER BY json_extract(o.data,'$.at') LIMIT 1) RETURNING data").bind(JSON.stringify({status:'running',lease,until,startedAt:now()})).first();
  return {job:row?JSON.parse(row.data):null};
 }
 if(path==='/api/runner/finish-control') {
  const outcome=collectorResult(body);
  const result=await env.DB.prepare("UPDATE objects SET data=json_patch(data,?) WHERE kind='runs' AND id=? AND json_extract(data,'$.lease')=? AND json_extract(data,'$.status')='running'").bind(JSON.stringify({...outcome,lease:null,until:null}),body.id,body.lease).run();
  if(result.meta?.changes!==1)fail('收集任務已換手',409);
  return {ok:outcome.status==='success'};
 }
 if(path==='/api/runner/collector-result') {
  if(!['success','failed'].includes(body.status))fail('收集結果狀態無效');
  const workflow=(await readCollection(env,'workflows')).find(w=>w.id===body.workflowId);
  if(!workflow||workflow.schedulerOwner!=='platform'||workflow.config?.provider==='buffer'||!['draft-review','collect','x-comments','replies','promo','social','social30'].includes(workflow.type||workflow.id))fail('此流程不屬於平台收集器',409);
  const scheduledAt=collectorSlot(workflow,body.slot);
  if(!scheduledAt||body.scheduledAt!==undefined&&Date.parse(body.scheduledAt)!==Date.parse(scheduledAt))fail('此時段不屬於流程的收集設定',409);
  const outcome=collectorResult(body),id='collector:'+body.slot;
  const row={id,workflowId:workflow.id,accountId:workflow.accountId,type:'collect',trigger:'scheduled',slot:body.slot,scheduledAt,at:scheduledAt,...outcome};
  const result=await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('runs',?,?)").bind(id,JSON.stringify(row)).run();
  return {ok:true,id,duplicate:result.meta?.changes!==1};
 }
 fail('不存在',404);
}
