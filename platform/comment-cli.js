import {validSocialReply} from './short-replies.js';
// This transport never silently falls back to the paid X API.
const key=id=>'x-cli:'+id;
const fail=(message,status=409)=>{throw Object.assign(new Error(message),{status});};
const recovering=c=>!!c?.retryAt;
const cooling=c=>recovering(c)&&c.retryAt>Date.now();
const norm=v=>String(v||'').replace(/^@/,'').toLowerCase();
async function get(env,kind,id){const r=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind=? AND o.id=?").bind(kind,id).first();return r?JSON.parse(r.data):null;}
async function config(env,id){const r=await env.DB.prepare('SELECT value FROM private_settings WHERE name=?').bind(key(id)).first();return r?JSON.parse(r.value):null;}
const isComments=w=>(w.type||w.id)==='x-comments'||w.templateId==='x-comments';
const writer=account=>account&&account.role!=='reader'&&norm(account.handle||account.id)!=='legacy_reader'&&/^[a-z0-9_]{1,15}$/.test(norm(account.handle||account.id));
async function target(env,scope={}){
 let workflow;
 if(scope.workflowId||!scope.accountId)workflow=await get(env,'workflows',scope.workflowId||'x-comments');
 else{
  const rows=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='workflows'").all();
  const matches=rows.results.map(r=>JSON.parse(r.data)).filter(w=>isComments(w)&&w.accountId===scope.accountId);
  if(matches.length!==1)fail('請指定唯一留言流程');
  workflow=matches[0];
 }
 const account=workflow&&await get(env,'accounts',workflow.accountId);
 if(!workflow||!isComments(workflow)||!account||!writer(account)||(scope.accountId&&scope.accountId!==account.id))fail('CLI 留言流程與發送帳號不符');
 return {workflow,account};
}
function bound(c,account){return !!c&&c.handle===norm(account.handle||account.id)&&(!c.accountId||c.accountId===account.id);}
export async function cliStatus(env,workflow){
 const account=await get(env,'accounts',workflow.accountId),c=await config(env,workflow.id);
 if(!account||!bound(c,account)){
  const login=account?.cliIdentity;
  const verified=login?.status==='verified'&&norm(login.username)===norm(account.handle)&&!!login.userId;
  return {provider:'twitter-cli',mode:'social-originals',status:'blocked',code:'cli-authorization-required',accountVerified:!!verified,
   message:verified?'雲端登入已核對。可儲存此帳號的雲端連線設定。':'雲端登入和自動留言授權尚待設定。',
   connection:{connected:false,transport:'twitter-cli',authorizationProvided:false},readingAvailable:false,sendingAvailable:false,externalWrites:0};
 }
 if(recovering(c)&&!c.halted)return {provider:'twitter-cli',mode:'social-originals',status:'blocked',code:'cli-recovering',message:'CLI 暫時中斷；冷卻後會重新核對帳號，再繼續處理新工作。',readingAvailable:false,sendingAvailable:false,externalWrites:0,accountVerified:false,retryAt:new Date(c.retryAt).toISOString(),recoveryAttempts:c.recoveryAttempts,connection:{connected:false,transport:'twitter-cli',authorizationProvided:true},checkedAt:c.checkedAt||null};
 return {provider:'twitter-cli',mode:'social-originals',status:c.identityVerified&&!c.halted?'ready':'blocked',code:c.halted?'cli-provider-halted':!c.identityVerified?'cli-identity-required':'cli-connected',message:c.halted?'CLI 已停止；請核對登入或平台限制，再重新授權連接。':!c.identityVerified?'請以專用雲端 session 執行 twitter whoami 核對發送帳號。':'CLI 雲端帳號已核對；從已核實藍 V 交友原帖庫選取其他帳號的原帖留言。',readingAvailable:!!c.identityVerified&&!c.halted,sendingAvailable:!!c.identityVerified&&!c.halted,externalWrites:0,accountVerified:!!c.identityVerified,connection:{connected:!!c.identityVerified,transport:'twitter-cli',handle:c.handle,userId:c.userId,providerAuthorized:c.providerAuthorized,authorizationProvided:c.providerAuthorized===true&&c.unattendedAuthorized===true&&c.aiRepliesAuthorized===true},checkedAt:c.checkedAt||null};
}
export async function cliTickDue(env,scope={}){
 let selected;try{selected=await target(env,scope);}catch{return false;}
 const {workflow,account}=selected,c=await config(env,workflow.id);
 if(workflow.commentTransport!=='twitter-cli'||workflow.schedulerOwner!=='platform')return false;
 if(!bound(c,account)||c.halted||cooling(c)||!c.providerAuthorized||!c.unattendedAuthorized||!c.aiRepliesAuthorized)return false;
 if(recovering(c)&&(workflow.enabled!==true||workflow.paused))return false;
 return !account.paused&&account.active!==false&&account.enabled!==false&&(!c.identityVerified||(workflow.enabled===true&&!workflow.paused));
}
// Unscoped scheduling can discover each writer without changing legacy tick callers.
export async function cliPlan(env,scope={}){
 let workflows;
 if(scope.workflowId||scope.accountId){try{workflows=[(await target(env,scope)).workflow];}catch{workflows=[];}}
 else{
  const rows=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='workflows'").all();
  workflows=rows.results.map(r=>JSON.parse(r.data)).filter(isComments);
 }
 const due=[];
 for(const workflow of workflows)if(await cliTickDue(env,{workflowId:workflow.id,accountId:workflow.accountId})){
  const account=await get(env,'accounts',workflow.accountId);due.push({workflowId:workflow.id,accountId:account.id,handle:norm(account.handle||account.id)});
 }
 return {run:due.length>0,workflows:due};
}
// Owner-protected route only. Runner credentials cannot authorize this transport.
export async function cliOwnerAction(env,body){
 const {workflow,account}=await target(env,body);
 if(body.action==='comments-cli-disconnect'){await env.DB.prepare('DELETE FROM private_settings WHERE name=?').bind(key(workflow.id)).run();await patch(env,'workflows',workflow.id,{enabled:false,paused:true,commentTransport:'twitter-cli'});await store(env,'settings',{id:'x-cursor:'+workflow.id,startAt:new Date().toISOString(),generation:crypto.randomUUID(),sinceId:null});return {comment:await cliStatus(env,workflow),message:'已撤銷 CLI 授權並暫停留言流程。'};}
 if(body.action!=='comments-cli-connect')fail('未知 CLI 操作',400);
 if(body.providerAuthorized!==true||body.unattendedAuthorized!==true||body.aiRepliesAuthorized!==true||!/^\d+$/.test(body.userId||''))fail('請確認發送帳號及雲端自動回覆設定');
 const c={accountId:account.id,handle:norm(account.handle||account.id),userId:body.userId,providerAuthorized:true,unattendedAuthorized:true,aiRepliesAuthorized:true,generation:crypto.randomUUID(),identityVerified:false};
 await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(key(workflow.id),JSON.stringify(c)).run();
 await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('workflows',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data)").bind(workflow.id,JSON.stringify({enabled:body.enableAfterVerify===true,paused:body.enableAfterVerify!==true,commentTransport:'twitter-cli'})).run();
 const cursor={id:'x-cursor:'+workflow.id,startAt:new Date().toISOString(),generation:crypto.randomUUID(),sinceId:null};
 await env.DB.prepare("INSERT OR REPLACE INTO objects VALUES('settings',?,?)").bind(cursor.id,JSON.stringify(cursor)).run();
 return {comment:await cliStatus(env,workflow),message:'已保存設定，等待雲端核對發送帳號。'};
}
// Mount only under the existing trusted runner authentication middleware.
export async function cliRunner(env,path,body={}){
 if(path==='/api/runner/comments-cli/receipt')return cliReceipt(env,body);
 if(['/api/runner/comments-cli/cycle','/api/runner/comments-cli/ingest','/api/runner/comments-cli/authorize'].includes(path))return cliCycle(env,path,body);
 const {workflow,account}=await target(env,body);
 const c=await config(env,workflow.id);
 if(!bound(c,account)||workflow.commentTransport!=='twitter-cli')fail('尚未授權 CLI transport');
 if(path==='/api/runner/comments-cli/failed'){
  if(body.generation!==c.generation)fail('CLI 授權已更換');
  // Old Codespace runners omit reason. Their generic failure must not permanently
  // disable a writer; every recovery still requires a fresh whoami verification.
  const permanent=['identity-mismatch','account-restricted','authentication-required'].includes(body.reason);
  if(!c.halted&&(permanent||!cooling(c))){
   c.identityVerified=false;c.recoveryAttempts=(c.recoveryAttempts||0)+1;
   c.halted=permanent;
   c.failureReason=permanent?body.reason:'transient';
   if(!c.halted)c.retryAt=Date.now()+Math.min(1800000,60000*2**(c.recoveryAttempts-1));
   await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(key(workflow.id),JSON.stringify(c)).run();
  }
  return {status:'blocked',retryAt:c.halted?null:c.retryAt,halted:!!c.halted};
 }
 if(c.halted)fail('CLI 已停止；請核對後重新授權連接');
 if(cooling(c))fail('CLI 冷卻中，稍後重新核對帳號');
 if(path==='/api/runner/comments-cli/prepare')return {workflowId:workflow.id,accountId:account.id,generation:c.generation,expected:{id:c.userId,username:c.handle},operation:'verify-only',active:!!workflow.enabled&&!workflow.paused,sendingAvailable:false};
 if(path==='/api/runner/comments-cli/verified'){
  if(body.generation!==c.generation)fail('CLI 授權已更換');
  const verified=body.user?.id===c.userId&&norm(body.user?.username)===c.handle;
  // Store only a fixed diagnostic; never persist CLI stderr or session material.
  c.identityVerified=verified;c.checkedAt=new Date().toISOString();
  if(!verified){c.halted=true;c.failureReason='identity-mismatch';}
  else if(recovering(c)){delete c.retryAt;delete c.failureReason;}
  // Reset the consecutive failure budget only after a successful full cycle,
  // otherwise an old runner failing after whoami could retry forever.
  await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(key(workflow.id),JSON.stringify(c)).run();
  if(!verified)fail('雲端發送帳號不符或需要重新登入');
  return {comment:await cliStatus(env,workflow)};
 }
 fail('未知 CLI runner 操作',404);
}

async function store(env,kind,row){await env.DB.prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?)').bind(kind,row.id,JSON.stringify(row)).run();}
async function patch(env,kind,id,value){await env.DB.prepare('INSERT INTO overrides(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data)').bind(kind,id,JSON.stringify(value)).run();}
export function normalizeCliThreads(threads,rootIds,userId,handle='main_publisher'){
 const data=[],seen=new Set(),mention=norm(handle);
 if(!/^[a-z0-9_]{1,15}$/.test(mention)||mention==='legacy_reader')return {data};
 for(const thread of threads||[]){
  if(!rootIds.includes(thread.rootId))continue;
  const detail=thread.detail||[],root=detail.find(t=>t.id===thread.rootId);
  if(root?.author?.id!==userId)continue;
  const members=new Set(detail.filter(t=>t.id!==root.id).map(t=>t.id));
  for(const t of thread.search||[]){
   if(!members.has(t.id)||seen.has(t.id)||!/^\d+$/.test(t.id||'')||!new RegExp('@'+mention+'(?![A-Za-z0-9_])','i').test(t.text||''))continue;
   seen.add(t.id);data.push({id:t.id,text:t.text,author_id:t.author?.id,created_at:t.createdAt||t.created_at,verifiedOwnConversation:true,conversationId:root.id});
  }
 }
 return {data};
}
export async function cliCycle(env,path,body={}){
 const {workflow,account}=await target(env,body),c=await config(env,workflow.id);
 if(!bound(c,account)||c.halted||workflow.commentTransport!=='twitter-cli'||!c.identityVerified||!c.providerAuthorized||!c.unattendedAuthorized||!c.aiRepliesAuthorized)fail('CLI 發送帳號及授權尚未核對');
 const active=workflow.enabled===true&&!workflow.paused&&workflow.schedulerOwner==='platform'&&account.enabled!==false&&account.active!==false&&!account.paused;
 if(!active)fail('留言流程已暫停');
 if(cooling(c))fail('CLI 冷卻中，稍後重新核對帳號');
 let cursor=await get(env,'settings','x-cursor:'+workflow.id);
 if(!cursor?.generation)fail('請重新連接 CLI 流程');
 if(path==='/api/runner/comments-cli/cycle')return {workflowId:workflow.id,accountId:account.id,generation:c.generation,boundary:cursor.generation,mode:'social-originals',rootIds:[],expected:{id:c.userId,username:c.handle}};
 if(body.generation!==c.generation||body.boundary!==cursor.generation)fail('CLI 執行世代已更換');
 if(path==='/api/runner/comments-cli/ingest'){
  if(body.user?.id!==c.userId||norm(body.user?.username)!==c.handle)fail('雲端發送帳號不符');
  if(!Array.isArray(body.threads)||body.threads.length!==0)fail('原帖留言不接受舊留言串批次');
  let task=null;
  const {runNativeComments}=await import('./comment-service.js');
  const result=await runNativeComments(env,workflow,account,{...c,billingAuthorized:true},{mode:'social-originals',connected:async()=>(await config(env,workflow.id))?.generation===c.generation,request:async(_token,_path,write,context)=>{
   if(!write)return {data:[]};
   task={id:'cli-send:'+account.id+':'+context.item.inboundId,workflowId:workflow.id,accountId:account.id,generation:c.generation,boundary:cursor.generation,status:'reserved',lease:crypto.randomUUID(),expiresAt:Date.now()+120000,text:write.text,inboundId:context.item.inboundId,itemId:context.item.id,generatedId:context.generated.id,dispatch:context.attempt};
   await store(env,'settings',task);return {deferred:true};
  }});
  // A reservation is never returned twice; unknown attempts are not retried.
  if(!task&&c.recoveryAttempts){c.recoveryAttempts=0;await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(key(workflow.id),JSON.stringify(c)).run();}
  return {result,task:task?{id:task.id,lease:task.lease,inboundId:task.inboundId,text:task.text,expiresAt:task.expiresAt}:null};
 }
 if(path==='/api/runner/comments-cli/authorize'){
  const {quiet}=await import('./comment-service.js');if(quiet(workflow.config||{}))fail('目前為靜音時段');
  const task=await get(env,'settings',body.id);
  if(!task||task.workflowId!==workflow.id||task.accountId!==account.id||task.lease!==body.lease||task.status!=='reserved'||task.expiresAt<Date.now()||task.generation!==c.generation||task.boundary!==cursor.generation)fail('CLI 發送保留已過期');
  const item=await get(env,'items',task.itemId);
  if(item?.commentMode!=='social-originals'||!validSocialReply(task.text,item))fail('舊留言工作已停用');
  const optout=await get(env,'settings','x-optout:'+account.id+':'+(await get(env,'items',task.itemId))?.authorId);if(optout)fail('收件人已退出');
  const changed=await env.DB.prepare("UPDATE objects SET data=json_set(data,'$.status','attempting') WHERE kind='settings' AND id=? AND json_extract(data,'$.status')='reserved'").bind(task.id).run();
  if(changed.meta?.changes!==1)fail('CLI 發送已被領取');
  return {authorized:true};
 }
 fail('未知 CLI cycle 操作',404);
}
// Receipt remains recordable after pause/disconnect: a completed send must not be lost.
export async function cliReceipt(env,body){
 const task=await get(env,'settings',body.id);
 if(!task||task.lease!==body.lease||task.status!=='attempting'||(body.workflowId&&body.workflowId!==task.workflowId)||(body.accountId&&body.accountId!==task.accountId))fail('CLI receipt 不符');
 if(!/^\d+$/.test(body.publishedId||'')){await store(env,'settings',{...task,status:'unknown'});return {status:'unknown'};}
 const published={publishedId:body.publishedId,url:'https://x.com/i/status/'+body.publishedId,sentAt:new Date().toISOString()};
 await store(env,'settings',{...task.dispatch,status:'sent',generatedId:task.generatedId,text:task.text,...published});
 await patch(env,'items',task.generatedId,{status:'sent',text:task.text,...published});await patch(env,'items',task.itemId,{status:'replied',...published});await store(env,'settings',{...task,status:'sent',...published});
 const c=await config(env,task.workflowId);
 if(c?.generation===task.generation&&c.identityVerified&&!c.halted&&c.recoveryAttempts){c.recoveryAttempts=0;await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(key(task.workflowId),JSON.stringify(c)).run();}
 return {status:'sent'};
}
