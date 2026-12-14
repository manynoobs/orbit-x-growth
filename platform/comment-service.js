import {validSocialReply} from './short-replies.js';
import {isFriendshipPost,hasSocialViews} from './social-stock.js';
import {cliStatus,cliOwnerAction} from './comment-cli.js';
import {commentDue} from './comment-timing.js';
import {tokenBox,commentAccessToken} from './comment-oauth.js';
import {draft} from './ai.js';
import {scopedBuffer} from './buffer-links.js';

// Native Community is separate from Publishing. Never turn a reply into createPost.
export const COMMENT_API_REFERENCE='https://developers.buffer.com/reference.html';
export const COMMENT_API_LIMITATION='https://support.buffer.com/articles/what-is-buffers-api-GtIYIQilz5';
const CHANNEL='query CommentChannel($input:ChannelInput!){channel(input:$input){id name service isDisconnected organizationId}}';
const SCHEMA='query CommentSurface{__schema{queryType{fields{name}} mutationType{fields{name}}}}';
const norm=v=>String(v||'').replace(/^@/,'').toLowerCase();
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const iso=()=>new Date().toISOString();
const isComments=w=>(w.type||w.id)==='x-comments'||w.templateId==='x-comments';
async function all(env,kind){
 return (await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind=?").bind(kind).all()).results.map(r=>JSON.parse(r.data));
}
async function get(env,kind,id){const row=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind=? AND o.id=?").bind(kind,id).first();return row?JSON.parse(row.data):null;}
async function save(env,kind,row){
 await env.DB.prepare('INSERT INTO objects(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').bind(kind,row.id,JSON.stringify(row)).run();
}
async function patch(env,kind,id,value){
 await env.DB.prepare('INSERT INTO overrides(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data)').bind(kind,id,JSON.stringify({...value,updatedAt:iso()})).run();
}
async function target(env,workflowId){
 const workflow=await get(env,'workflows',workflowId);
 if(!workflow||!isComments(workflow))fail('找不到留言流程',404);
 const account=await get(env,'accounts',workflow.accountId);
 if(!account||account.role==='reader')fail('留言流程需要發送帳號',409);
 return {workflow,account};
}
async function query(env,document,variables={}){
 const response=await fetch('https://api.buffer.com',{method:'POST',headers:{Authorization:'Bearer '+env.BUFFER_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({query:document,variables}),signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('provider-http');
 const result=await response.json();
 if(result.errors?.length||!result.data)throw Error('provider-response');
 return result.data;
}
function base(workflow,account){
 return {workflowId:workflow.id,accountId:account.id,provider:'buffer',mode:'native-inbound',communityUrl:'https://publish.buffer.com/community',reference:COMMENT_API_REFERENCE,limitation:COMMENT_API_LIMITATION,
  manualDraftApproval:false,sendingAvailable:false,readingAvailable:false,externalWrites:0,
  scope:'回覆在本帳號貼文下明確要求自動回覆的新留言。',
  automationRequirements:['帳號負責人明確授權 X API 存取及費用','收件人明確選擇接收自動回覆','使用者可隨時退出','原生 comment ID 去重；不確定的送出結果不得重試']};
}
async function probe(env,workflow,account){
 const result={...base(workflow,account),id:'comments:'+workflow.id,checkedAt:iso(),status:'blocked',code:'buffer-community-api-unavailable',
  message:'Buffer 公開 API 未提供留言讀取及回覆操作；Community 介面可人工處理，無法接管原本搜尋原帖後主動留言的流程。'};
 try{
  const scoped=await scopedBuffer(env,account);
  const data=await query(scoped,CHANNEL,{input:{id:account.channelId}}),channel=data.channel;
  if(!channel||channel.id!==account.channelId||channel.organizationId!==account.organizationId||norm(channel.name)!==norm(account.handle||account.id)||!['twitter','x'].includes(norm(channel.service))||channel.isDisconnected){
   result.code='buffer-account-mismatch';result.message='Buffer 頻道身分不符或連線已中斷。';
  }else{
   result.accountVerified=true;
   try{
    const schema=(await query(scoped,SCHEMA)).__schema;
    if(!Array.isArray(schema?.queryType?.fields)||!Array.isArray(schema?.mutationType?.fields))throw Error('schema');
    result.schemaChecked=true;
    result.nativeOperations={queries:schema.queryType.fields.map(f=>f.name).filter(n=>/comment|engagement/i.test(n)),mutations:schema.mutationType.fields.map(f=>f.name).filter(n=>/comment|engagement/i.test(n))};
    // Presence in introspection is not a public supported contract or X AI approval.
    if(result.nativeOperations.queries.length||result.nativeOperations.mutations.length){
     result.code='buffer-community-contract-unverified';
     result.message='此金鑰可見留言相關 API 名稱，但尚未核對官方公開讀取／回覆契約；目前不會發送。';
    }
   }catch{result.schemaChecked=false;result.schemaMessage='此金鑰無法讀取 API schema；官方文件仍未提供留言讀取／回覆契約。';}
  }
 }catch{result.code='buffer-verification-unavailable';result.message='未能核對這個帳號的 Buffer 連線；請檢查已連接的 Buffer 帳號。';}
 await save(env,'settings',result);
 return result;
}
export async function commentStatus(env,accountId){
 const workflows=(await all(env,'workflows')).filter(isComments).filter(w=>!accountId||w.accountId===accountId);
 const statuses=[];
 for(const workflow of workflows){
  const account=await get(env,'accounts',workflow.accountId);
  const saved=await get(env,'settings','comments:'+workflow.id);
  if(workflow.commentTransport==='twitter-cli'){const cli=await cliStatus(env,workflow);statuses.push({...base(workflow,account||{id:workflow.accountId}),...cli,enabled:workflow.enabled===true&&!workflow.paused,platformOwned:workflow.schedulerOwner==='platform'});continue;}
  const connection=await xConfig(env,workflow.id);
  const sendingAvailable=!!connection?.providerAuthorized&&!!connection?.billingAuthorized;
  const staleApprovalStatus=saved?.code==='x-ai-approval-required';
  const defaults=base(workflow,account||{id:workflow.accountId});
  statuses.push({...defaults,...saved,automationRequirements:defaults.automationRequirements,code:staleApprovalStatus?(connection?'x-connected':undefined):saved?.code,connection:publicConnection(connection),readingAvailable:sendingAvailable,sendingAvailable,enabled:workflow.enabled===true&&!workflow.paused,platformOwned:workflow.schedulerOwner==='platform',status:!connection?'blocked':staleApprovalStatus?'ready':(saved?.status||'ready'),message:!connection?'請在工作流程連接發文帳號的官方 X API。':staleApprovalStatus?'官方 X API 已連接；只處理啟用後的新直接留言。':saved?.message||'已連接 X 帳號。'});
 }
 return {workflows:statuses};
}
export async function commentAction(env,body){
 if(['comments-cli-connect','comments-cli-disconnect'].includes(body?.action))return cliOwnerAction(env,body);
 if(!body||!['comments-verify','comments-cutover','comments-connect','comments-disconnect'].includes(body.action))fail('未知留言操作');
 const {workflow,account}=await target(env,body.workflowId||'x-comments');
 if(body.action==='comments-connect')return connectX(env,workflow,account,body);
 if(body.action==='comments-disconnect'){await env.DB.prepare('DELETE FROM private_settings WHERE name=?').bind('x-cli:'+workflow.id).run();await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind('x-oauth-fence:'+workflow.id,crypto.randomUUID()).run();await env.DB.prepare('DELETE FROM private_settings WHERE name=?').bind('x-comments:'+workflow.id).run();await patch(env,'workflows',workflow.id,{enabled:false,paused:true});return {message:'已中斷 X API 連線並暫停留言流程'};}
 if(workflow.commentTransport==='twitter-cli')return {comment:await cliStatus(env,workflow),message:'請使用雲端 CLI runner 核對帳號。'};
 const connection=await xConfig(env,workflow.id);
 const result=connection?await verifyX(env,workflow,account,connection):await probe(env,workflow,account);
 if(body.action==='comments-cutover'){
  if(env.LEGACY_COMMENTS_DISABLED!=='verified')fail('尚未確認舊 X comment worker 已停用',409);
  await patch(env,'workflows',workflow.id,{schedulerOwner:'platform',type:'x-comments',enabled:false,paused:true,cutoverAt:iso(),commentMode:'native-inbound',draftApprovalRequired:false});
 }
 return {comment:result,message:result.message};
}
export async function runComments(env,{workflowId}={}){
 const workflows=(await all(env,'workflows')).filter(isComments).filter(w=>!workflowId||w.id===workflowId);
 const results=[];
 for(const workflow of workflows){
  if(workflow.schedulerOwner!=='platform')continue;
  if(workflow.commentTransport==='twitter-cli'){results.push(await cliStatus(env,workflow)||{status:'blocked',sent:0,drafted:0});continue;}
  if(workflow.enabled!==true||workflow.paused){await resetCommentBoundary(env,workflow.id);continue;}
  const account=await get(env,'accounts',workflow.accountId);
  if(account?.role==='reader')continue;
  if(!account||account.enabled===false||account.paused){await resetCommentBoundary(env,workflow.id);continue;}
  const connection=await xConfig(env,workflow.id);
  if(connection){results.push(await runX(env,workflow,account,connection));continue;}
  const previous=await get(env,'settings','comments:'+workflow.id);
  if(Date.parse(previous?.checkedAt)>Date.now()-24*3600000)continue;
  // One atomic lease per workflow prevents overlapping Worker cron probes.
  const name='comments-probe:'+workflow.id,at=Date.now();
  const lock=await env.DB.prepare('INSERT INTO private_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE CAST(private_settings.value AS INTEGER) < ?').bind(name,String(at+60000),at).run();
  if(lock.meta?.changes!==1)continue;
  try{
   const verified=await target(env,workflow.id),result=await probe(env,verified.workflow,verified.account);
   await save(env,'runs',{id:'comments:'+workflow.id+':'+result.checkedAt,workflowId:workflow.id,accountId:account.id,type:'comments',status:'blocked',at:result.checkedAt,message:result.message,code:result.code,counts:{sent:0,drafted:0},externalWrites:0});
   results.push(result);
  }finally{await env.DB.prepare('DELETE FROM private_settings WHERE name=? AND value=?').bind(name,String(at+60000)).run();}
 }
 return {workflows:results,sent:results.reduce((n,r)=>n+(r.sent||0),0),drafted:results.reduce((n,r)=>n+(r.drafted||0),0)};
}

const xName=id=>'x-comments:'+id;
async function xConfig(env,id){const row=await env.DB.prepare('SELECT value FROM private_settings WHERE name=?').bind(xName(id)).first();return row?JSON.parse(row.value):null;}
const publicConnection=c=>c?{connected:true,userId:c.userId,handle:c.handle,providerAuthorized:c.providerAuthorized,billingAuthorized:c.billingAuthorized,authMode:c.authMode||'token',refreshAvailable:!!c.refreshToken,reconnectRequired:!!c.refreshPending,expiresAt:c.expiresAt||null}: {connected:false};
async function xRequest(token,path,body){
 const response=await fetch('https://api.x.com/2/'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Object.assign(Error('X API 存取失敗；請核對授權及額度'),{status:502,providerStatus:response.status});
 const result=await response.json();if(result.errors?.length)throw Object.assign(Error('X API 未完成請求'),{status:502});return result;
}
async function verifyX(env,workflow,account,c){
 if(!c.providerAuthorized||!c.billingAuthorized)fail('尚未授權 X API 存取及費用',409);
 const token=await commentAccessToken(env,workflow.id,c),me=(await xRequest(token,'users/me')).data;
 if(me?.id!==c.userId||norm(me.username)!==norm(account.handle||account.id))fail('X API 授權帳號與流程不符',409);
 const result={...base(workflow,account),id:'comments:'+workflow.id,provider:'x-api-v2',checkedAt:iso(),status:'ready',code:'x-connected',message:'官方 X API 已連接；只處理啟用後的新直接留言。',accountVerified:true,readingAvailable:true,sendingAvailable:true};
 await save(env,'settings',result);return result;
}
async function connectX(env,workflow,account,body){
 if(body.providerAuthorized!==true||body.billingAuthorized!==true)fail('請明確授權 X API 存取及其費用');
 if(typeof body.accessToken!=='string'||body.accessToken.length<12||body.accessToken.length>4096||!/^\d+$/.test(body.userId||''))fail('請填寫 OAuth2 User access token 及 X user ID');
 const c={userId:body.userId,handle:norm(account.handle||account.id),providerAuthorized:true,billingAuthorized:true,token:await tokenBox(env,body.accessToken,workflow.id),connectedAt:iso()};
 const result=await verifyX(env,workflow,account,c);
 await env.DB.prepare('INSERT OR REPLACE INTO private_settings(name,value) VALUES(?,?)').bind(xName(workflow.id),JSON.stringify(c)).run();
 // New authorization starts fresh, and cannot revive old cached mentions.
 await resetCommentBoundary(env,workflow.id);
 return {comment:result,connection:publicConnection(c),message:result.message};
}
const stopText=text=>/^(?:@\w+\s*)*(?:stop|unsubscribe|停止|停止回复|停止回覆|退訂|退订)[.!。！\s]*$/iu.test(text.trim());
// Called by workflow/account lifecycle mutations, including resume between cron ticks.
export async function resetCommentBoundary(env,workflowId){
 await save(env,'settings',{id:'x-cursor:'+workflowId,startAt:iso(),generation:crypto.randomUUID(),sinceId:null});
}
const explicitRequest=text=>/(?:please\s+(?:reply|respond|answer)|(?:reply|respond|answer)\s+(?:to\s+)?me|請(?:你|您)?(?:回覆|回复|回答)|请(?:你|您)?(?:回复|回答))/iu.test(text||'');
const invitation=text=>/(?:reply.*(?:automated|automatic|bot)\s+(?:reply|response)|(?:回覆|回复|留言).*(?:自動|自动)(?:回覆|回复))/iu.test(text||'');
export function quiet(config){
 const spec=config.quietHours??'00:00–06:00 Asia/Hong_Kong';
 if(!spec)return false;
 const match=String(spec).match(/(\d{2}):(\d{2})[–-](\d{2}):(\d{2})(?:\s+(\S+))?/);
 if(!match)return true;
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:config.timezone||match[5]||'Asia/Hong_Kong',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());
 const minute=Number(parts.find(p=>p.type==='hour').value)*60+Number(parts.find(p=>p.type==='minute').value),start=Number(match[1])*60+Number(match[2]),end=Number(match[3])*60+Number(match[4]);
 return start<end?minute>=start&&minute<end:minute>=start||minute<end;
}
async function pending(env,workflow,account,cursor,sourceIds=null){
 const mode=sourceIds?" AND json_extract(o.data,'$.commentMode')='social-originals' AND json_extract(o.data,'$.sourceLibraryId') IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id='auto:'||o.id AND j.state IN ('failed','cancelled')) AND NOT EXISTS (SELECT 1 FROM objects opt WHERE opt.kind='settings' AND opt.id='x-optout:'||json_extract(o.data,'$.accountId')||':'||json_extract(o.data,'$.authorId'))":"";
 const query="SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items' AND json_extract(o.data,'$.workflowId')=? AND json_extract(o.data,'$.accountId')=? AND json_extract(o.data,'$.generation')=? AND json_extract(o.data,'$.inboundId') IS NOT NULL AND json_extract(json_patch(o.data,coalesce(v.data,'{}')),'$.status')='automatic-pending'"+mode+" ORDER BY o.id LIMIT 20";
 const rows=await env.DB.prepare(query).bind(workflow.id,account.id,cursor.generation,...(sourceIds?[JSON.stringify(sourceIds)]:[])).all();
 return rows.results.map(r=>JSON.parse(r.data));
}
export function scoreCommentTarget(source,now=Date.now()){
 const views=Math.max(0,Number(source?.views)||0);
 const replies=Math.max(0,Number(source?.replies)||0);
 let score=Math.min(12,Math.log1p(views)*1.4);
 // Fresh posts have dramatically higher follow-back rates when the author is online.
 const posted=Date.parse(source?.postedAt||'');
 if(Number.isFinite(posted)&&posted<=now){
  const ageHours=(now-posted)/3600000;
  if(ageHours<=6)score+=50;
  else if(ageHours<=24)score+=38;
  else if(ageHours<=72)score+=24;
  else if(ageHours<=168)score+=12;
  else if(ageHours<=720)score+=4;
 }else{
  const captured=Date.parse(source?.capturedAt||'');
  if(Number.isFinite(captured)&&captured<=now&&(now-captured)/3600000<=48)score+=2;
 }
 // Sweet-spot active blue-V posts where our reply stays visible near the top.
 if(views>=300&&views<=8000&&replies<=50)score+=8;
 if(/互[关關]|回[关關]|浇朋友|出[摊攤]|活人|交[个個]?朋友/u.test(String(source?.text||'')))score+=2;
 return Math.round(score*1000)/1000;
}
// The server chooses persisted, verified originals; runner input cannot nominate targets.
async function socialOriginals(env,account){
 const accounts=await all(env,'accounts'),own=new Set(accounts.map(a=>norm(a.handle||a.id))),now=Date.now();
 own.add('legacy_reader');own.add(norm(account.handle||account.id));
 const rows=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='library' AND json_extract(o.data,'$.library')='social' ORDER BY coalesce(json_extract(o.data,'$.capturedAt'),'') DESC,o.id").all();
 return rows.results.map(r=>JSON.parse(r.data)).filter(s=>{
  const match=String(s.url||'').match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)\/status\/(\d+)(?:[/?#]|$)/);
  return match&&match[2]===String(s.sourceId)&&norm(match[1])===norm(s.author)&&!own.has(norm(s.author))&&s.metadata?.blueVerified===true&&hasSocialViews(s)&&isFriendshipPost(s.text)&&!s.excluded&&!s.withdrawn&&!['rejected','excluded'].includes(s.status)&&!s.inReplyToId&&!s.in_reply_to_status_id&&!s.retweetedStatus&&!['reply','repost','retweet','quote'].includes(s.kind)&&!(s.referenced_tweets||[]).length;
 }).map(s=>({source:s,score:scoreCommentTarget(s,now)}))
  .sort((a,b)=>b.score-a.score||String(b.source.postedAt||b.source.capturedAt||'').localeCompare(String(a.source.postedAt||a.source.capturedAt||''))||String(a.source.id).localeCompare(String(b.source.id)))
  .map(entry=>entry.source);
}
async function originalPage(env,workflow,account,cursor,sources){
 const queued=await pending(env,workflow,account,cursor,sources.map(s=>s.id));
 if(queued.length)return {data:[]};
 // Load provenance once: an exhausted archive must not consume one DB request per row.
 const existing=await env.DB.prepare("SELECT id,json_extract(data,'$.authorId') authorId FROM objects WHERE (kind='items' AND id LIKE ?) OR (kind='settings' AND (id LIKE ? OR id LIKE ?))").bind('x-original:'+account.id+':%','x-dispatch:'+account.id+':%','x-optout:'+account.id+':%').all();
 const used=new Set(existing.results.map(r=>r.id));
 const contactedAuthors=new Set(existing.results.map(r=>r.authorId&&norm(r.authorId)).filter(Boolean));
 let fallback=null;
 for(const source of sources){
  const author=norm(source.author);
  if(used.has('x-original:'+account.id+':'+source.sourceId)||used.has('x-dispatch:'+account.id+':'+source.sourceId)||used.has('x-optout:'+account.id+':'+author))continue;
  const candidate={id:String(source.sourceId),text:source.text,author_id:author,created_at:source.postedAt||source.capturedAt,source};
  if(!contactedAuthors.has(author))return {data:[candidate]};
  if(!fallback)fallback=candidate;
 }
 return {data:fallback?[fallback]:[]};
}
export async function runNativeComments(env,workflow,account,c,transport){return runX(env,workflow,account,c,transport);}
async function runX(env,workflow,account,c,transport){
 const request=transport?.request||xRequest,social=transport?.mode==='social-originals';
 if(account.role==='reader'||norm(account.handle||account.id)==='legacy_reader'||!c.providerAuthorized||!c.billingAuthorized)return {status:'blocked',sent:0,drafted:0};
 const previous=await get(env,'settings','comments:'+workflow.id);
 if(previous?.halted)return {...previous,sent:0,drafted:0};
 const lockName='x-run:'+workflow.id,at=Date.now(),lockValue=String(at+180000);
 const lock=await env.DB.prepare('INSERT INTO private_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE CAST(private_settings.value AS INTEGER) < ?').bind(lockName,lockValue,at).run();
 if(lock.meta?.changes!==1)return {status:'busy',sent:0,drafted:0};
 let sent=0,drafted=0;
 try{
  const token=transport?null:await commentAccessToken(env,workflow.id,c);
  if(!transport)await verifyX(env,workflow,account,c);
  let cursor=await get(env,'settings','x-cursor:'+workflow.id);
  if(!cursor?.generation){await resetCommentBoundary(env,workflow.id);cursor=await get(env,'settings','x-cursor:'+workflow.id);}
  const params=new URLSearchParams({'max_results':'10','tweet.fields':'author_id,created_at,in_reply_to_user_id,referenced_tweets','expansions':'referenced_tweets.id','start_time':cursor.startAt});
  if(cursor.sinceId)params.set('since_id',cursor.sinceId);
  if(cursor.nextToken)params.set('pagination_token',cursor.nextToken);
  const originals=social?await socialOriginals(env,account):null;
  const page=social?await originalPage(env,workflow,account,cursor,originals):await request(token,'users/'+c.userId+'/mentions?'+params),mentions=page.data||[];
  for(const m of mentions)if(m.author_id&&stopText(m.text||''))await save(env,'settings',{id:'x-optout:'+account.id+':'+m.author_id,at:iso()});
  for(const m of mentions){
   const reply=m.referenced_tweets?.find(r=>r.type==='replied_to'),parent=page.includes?.tweets?.find(p=>p.id===reply?.id);
   const thread=!!transport&&m.verifiedOwnConversation===true;
   const opted=explicitRequest(m.text)||(parent?.author_id===c.userId&&invitation(parent.text));
   if((!social&&!opted)||!/^\d+$/.test(m.id||'')||!m.author_id||m.author_id===c.userId||(!social&&!thread&&(m.in_reply_to_user_id!==c.userId||!reply))||(!social&&(Date.parse(m.created_at)<Date.parse(cursor.startAt)||!Number.isFinite(Date.parse(m.created_at))))||stopText(m.text||''))continue;
   if(await get(env,'settings','x-optout:'+account.id+':'+m.author_id))continue;
   const id=(social?'x-original:':'x-inbound:')+account.id+':'+m.id;
   const item={id,...(social?{commentMode:'social-originals',sourceLibraryId:m.source.id,sourceViews:m.source.views}:{}),kind:'reply',workflowId:workflow.id,accountId:account.id,status:'automatic-pending',schedulerOwner:'platform',generation:cursor.generation,parentText:m.text,sourceText:m.text,parentUrl:'https://x.com/i/status/'+m.id,sourceUrl:'https://x.com/i/status/'+m.id,inboundId:m.id,authorId:m.author_id,createdAt:m.created_at,evidence:[{source:transport?'twitter-cli':'x-api-v2',conversationId:m.conversationId,id:m.id,userInitiated:!social,optIn:social?'social-original':explicitRequest(m.text)?'explicit-request':'owner-invitation',invitationId:parent?.id}],directReplies:social?[]:[{id:m.id,body:m.text}]};
   await env.DB.prepare("INSERT OR IGNORE INTO objects VALUES('items',?,?)").bind(id,JSON.stringify(item)).run();
  }
  // Commit the high watermark only once all pages have been persisted. A failed
  // page replays safely; pending sources recover an insert-before-draft crash.
  for(const m of mentions)if(/^\d+$/.test(m.id||'')&&(!cursor.highId||BigInt(m.id)>BigInt(cursor.highId)))cursor.highId=m.id;
  cursor.nextToken=page.meta?.next_token||null;
  if(!cursor.nextToken){cursor.sinceId=cursor.highId||cursor.sinceId;cursor.highId=null;}
  await save(env,'settings',cursor);
  for(const item of await pending(env,workflow,account,cursor,originals?.map(s=>s.id))){
   if(await get(env,'settings','x-optout:'+account.id+':'+item.authorId))continue;
   const dispatchId='x-dispatch:'+account.id+':'+item.inboundId;
   const prior=await get(env,'settings',dispatchId);
   if(prior){
    if(prior.status==='sent'&&prior.generatedId)await patch(env,'items',prior.generatedId,{status:'sent',text:prior.text,publishedId:prior.publishedId,url:prior.url,sentAt:prior.sentAt});
    await patch(env,'items',item.id,{status:prior.status==='sent'?'replied':'unknown'});continue;
   }
   const row=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items' AND json_extract(o.data,'$.sourceItemId')=? AND json_extract(o.data,'$.workflowId')=? AND json_extract(o.data,'$.accountId')=? LIMIT 1").bind(item.id,workflow.id,account.id).first();
   const generated=row&&JSON.parse(row.data);
   if(!generated?.text?.trim()||!generated.model){
    const job=await env.DB.prepare('SELECT id FROM ai_jobs WHERE id=?').bind('auto:'+item.id).first();
    if(!job&&(!social||drafted<1)){await draft(env,{itemId:item.id,automatic:true});drafted++;}
    continue;
   }
   if(social&&!validSocialReply(generated.text,item)){
    await patch(env,'items',item.id,{status:'excluded'});
    continue;
   }
   // Finish the read window before sending, so a later page's opt-out wins.
   if(cursor.nextToken||quiet(workflow.config||{}))continue;
   const cfg=workflow.config||{},limit=Math.min(400,cfg.dailyLimit??400,cfg.rolling24HourLimit??400),gap=Math.max(60,cfg.intervalSeconds??60,(cfg.intervalMinutes??0)*60);
   const attempts=await env.DB.prepare("SELECT count(*) count,max(json_extract(data,'$.at')) latest FROM objects WHERE kind='settings' AND id LIKE ? AND json_extract(data,'$.at')>=?").bind('x-dispatch:'+account.id+':%',new Date(Date.now()-86400000).toISOString()).first();
   if(attempts.count>=limit||Date.parse(attempts.latest)>Date.now()-gap*1000)break;
   // Both transports use the persisted time before reserving any send attempt.
   if(await commentDue(env,account,item,attempts.latest,gap)>Date.now())continue;
   const current=await get(env,'workflows',workflow.id),owner=await get(env,'accounts',account.id),boundary=await get(env,'settings',cursor.id),connected=await xConfig(env,workflow.id);
   if(current.enabled!==true||current.paused||owner.enabled===false||owner.paused||(transport?!await transport.connected():connected?.token!==c.token)||boundary.generation!==cursor.generation)break;
   const attempt={id:dispatchId,status:'unknown',at:iso(),...(transport?{transport:'twitter-cli'}:{})};
   // The same reservation enforces the cross-account gap for both transports.
   const minuteAgo=new Date(Date.parse(attempt.at)-60000).toISOString();
   const noRecentReply="NOT EXISTS (SELECT 1 FROM objects WHERE kind='settings' AND id LIKE 'x-dispatch:%' AND json_extract(data,'$.at')>?)";
   let reservation;
   if(transport){
    // Include untagged legacy attempts in the existing CLI rolling budget.
    const since=new Date(Date.parse(attempt.at)-86400000).toISOString();
    reservation=env.DB.prepare(`INSERT OR IGNORE INTO objects(kind,id,data)
     SELECT 'settings',?,? WHERE ${noRecentReply} AND (
      SELECT count(*) FROM objects WHERE kind='settings' AND id LIKE 'x-dispatch:%'
       AND (id LIKE 'x-dispatch:main_publisher:%' OR json_extract(data,'$.transport')='twitter-cli')
       AND json_extract(data,'$.at')>=?
     )<400`).bind(dispatchId,JSON.stringify(attempt),minuteAgo,since);
   }else{
    reservation=env.DB.prepare("INSERT OR IGNORE INTO objects SELECT 'settings',?,? WHERE "+noRecentReply)
     .bind(dispatchId,JSON.stringify(attempt),minuteAgo);
   }
   const dispatch=await reservation.run();
   if(dispatch.meta?.changes!==1)continue;
   let text=generated.text.replace(/@[A-Za-z0-9_]+/g,'').trim();if(!social)text=Array.from(text).slice(0,240).join('')+'\n（回覆 STOP 可停止自動回覆）';
   try{
    const response=await request(token,'tweets',{text,reply:{in_reply_to_tweet_id:item.inboundId}},{item,generated,attempt,cursor});
    if(response.deferred){await patch(env,'items',item.id,{status:'unknown'});break;}
    if(!response.data?.id)throw Error('unknown');
    const published={publishedId:response.data.id,url:'https://x.com/i/status/'+response.data.id,sentAt:iso()};
    // Persist receipt first. Only the generated item is a sent item.
    await save(env,'settings',{...attempt,status:'sent',generatedId:generated.id,text,...published});
    await patch(env,'items',generated.id,{status:'sent',text,...published});
    await patch(env,'items',item.id,{status:'replied',...published});sent++;
   }catch(error){await patch(env,'items',item.id,{status:'unknown'});if([401,403,429].includes(error.providerStatus))throw error;}
   break;
  }
  const result={id:'comments:'+workflow.id,workflowId:workflow.id,accountId:account.id,provider:transport?'twitter-cli':'x-api-v2',status:'ready',message:cursor.nextToken?'正在讀取更多留言；完成本輪讀取後才發送。':social?'已檢查藍 V 交友原帖庫。':'已檢查新留言；只回覆明確選擇接收的互動。',checkedAt:iso(),lastRunAt:iso(),sent,drafted,readingAvailable:true,sendingAvailable:true};
  await save(env,'settings',result);await save(env,'runs',{...result,id:'comments:'+workflow.id+':'+iso(),type:'comments',at:iso(),counts:{sent,drafted}});return result;
 }catch(error){const result={id:'comments:'+workflow.id,workflowId:workflow.id,provider:transport?'twitter-cli':'x-api-v2',status:'blocked',halted:[401,403,429].includes(error.providerStatus)||error.status===409,code:'x-api-unavailable',message:'X API 請求失敗；授權或額度錯誤須重新核對連線才恢復。',checkedAt:iso(),sent,drafted};await save(env,'settings',result);return result;
 }finally{await env.DB.prepare('DELETE FROM private_settings WHERE name=? AND value=?').bind(lockName,lockValue).run();}
}
