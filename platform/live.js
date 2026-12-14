// Provider reads only. Source rows retain their identity when a later manifest arrives.
import {readCollection} from './ops.js';
import {scopedBuffer,listBufferLinks} from './buffer-links.js';
import {historyConfig, observationSummary} from './history.js';
const connection=(env,a)=>a.bufferConnectionId||(norm(a.handle||a.id)===norm(env.LEGACY_BUFFER_ACCOUNT||'main_publisher')?'legacy':null);
const channelKey=c=>`${c.bufferConnectionId||'legacy'}:${c.organizationId}`;
const ORGS='query {account {organizations {id name}}}';
const CHANNELS='query Channels($input:ChannelsInput!){channels(input:$input){id name displayName service isDisconnected}}';
const POSTS='query Posts($input:PostsInput!,$after:String){posts(input:$input,first:100,after:$after){edges{node{id text status dueAt sentAt externalLink channelId error{message}}} pageInfo{hasNextPage endCursor}}}';
const iso=n=>new Date(n).toISOString();
const time=s=>Date.parse(s)||0;
const period=env=>Math.max(5,Number(env.ACTIVITY_SYNC_MINUTES)||30)*60000;
const norm=s=>String(s||'').replace(/^@/,'').toLowerCase();
const identity=row=>row.bufferPostId||row.publishedId||row.evidence?.find(e=>e.source==='buffer')?.id||(row.id?.startsWith('buffer:')?row.id.slice(7):null);
const sameSlot=(a,b)=>a.text===b.text&&!!time(a.dueAt)&&time(a.dueAt)===time(b.dueAt);
async function setting(env,id){const row=await env.DB.prepare("SELECT data FROM objects WHERE kind='settings' AND id=?").bind(id).first();return row?JSON.parse(row.data):{};}
async function save(env,kind,row){await env.DB.prepare('INSERT INTO objects(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').bind(kind,row.id,JSON.stringify(row)).run();}
async function config(env,id,value){await save(env,'settings',{...value,id});}
async function gql(env,query,variables={}){
 if(!env.BUFFER_API_KEY)throw Error('missing-key');
 const response=await fetch('https://api.buffer.com',{method:'POST',headers:{Authorization:`Bearer ${env.BUFFER_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(25000)});
 if(!response.ok)throw Error('provider-http');const data=await response.json();
 if(data.errors?.length||!data.data)throw Error('provider-response');return data.data;
}
export async function channels(env){
 const cached=await setting(env,'live-channels');
 const links=await listBufferLinks(env),signature=links.map(l=>l.id).sort().join(',');
 const cachePeriod=cached.partial ? period(env) : 12*3600000;
 if(cached.connectionSignature===signature&&time(cached.lastAttemptAt)>Date.now()-cachePeriod)return cached;
 const at=iso(Date.now()),health={},found=[];
 const old=cached.connectionSignature===signature?cached:{...cached,lastAttemptAt:null};
 if(!await claim(env,'live-channels',old,at,cached.connectionSignature===signature?cachePeriod:0))return cached;
 for(const link of links){
  try{
   const scoped=await scopedBuffer(env,link.id);
   const organizations=await gql(scoped,ORGS),orgs=organizations.account?.organizations;
   if(!Array.isArray(orgs))throw Error('coverage');
   for(const org of orgs){
    const key=`${link.id}:${org.id}`;
    try{const data=await gql(scoped,CHANNELS,{input:{organizationId:org.id}});
     if(!Array.isArray(data.channels))throw Error('coverage');
     for(const c of data.channels)if(!c.isDisconnected&&['twitter','x'].includes(c.service?.toLowerCase()))found.push({id:c.id,bufferConnectionId:link.id,organizationId:org.id,handle:norm(c.name),name:c.displayName||c.name,service:c.service});
     health[key]={status:'ok',at};
    }catch{health[key]={status:'unavailable',at,message:'Buffer 渠道讀取未完成'};}
   }
  }catch{health[`connection:${link.id}`]={status:'unavailable',at,message:'Buffer 帳號讀取未完成'};}
 }
 if(!links.length)health.buffer={status:'unavailable',at,message:'Buffer 帳號尚未連接'};
 const partial=Object.values(health).some(h=>h.status!=='ok');
 const retained=(cached.channels||[]).filter(c=>links.some(l=>l.id===(c.bufferConnectionId||'legacy'))&&health[channelKey(c)]?.status!=='ok');
 const value={channels:[...new Map([...retained,...found].map(c=>[`${c.bufferConnectionId||'legacy'}:${c.id}`,c])).values()],connectionSignature:signature,syncedAt:partial?cached.syncedAt||null:at,lastAttemptAt:at,partial,sourceHealth:health};
 await config(env,'live-channels',value);return value;
}
// This hook must run before /api/import inserts items. Canonical existing IDs win.
export async function reconcileImportedItems(env,rows){
 const current=await readCollection(env,'items');
 return rows.map(row=>{
  if(row.kind!=='post')return row;
  const matches=current.filter(i=>i.kind==='post'&&i.accountId===row.accountId&&
   ((identity(row)&&identity(i)===identity(row))||(!identity(i)&&sameSlot(i,row))));
  return matches.length===1?{...row,id:matches[0].id}:row;
 });
}
async function claim(env,id,previous,at,delay){
 const value={...previous,lastAttemptAt:at};
 const result=await env.DB.prepare("INSERT INTO objects(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE COALESCE(json_extract(objects.data,'$.lastAttemptAt'),'') <= ?")
  .bind(id,JSON.stringify({...value,id}),iso(time(at)-delay)).run();
 return result.meta?.changes===1;
}
async function posts(env,account,start,end){
 const rows=[],seen=new Set();let after=null;
 for(let page=0;page<30;page++){
  const result=await gql(env,POSTS,{input:{organizationId:account.organizationId,filter:{channelIds:[account.channelId],status:['sent','scheduled','sending','error'],dueAt:{start,end}},sort:[{field:'dueAt',direction:'asc'}]},after});
  const data=result.posts;
  if(!Array.isArray(data?.edges)||typeof data.pageInfo?.hasNextPage!=='boolean')throw Error('coverage');
  for(const edge of data.edges){const p=edge.node;if(!p?.id||p.channelId!==account.channelId)throw Error('channel');if(!seen.has(p.id)){seen.add(p.id);rows.push(p);}}
  if(!data.pageInfo.hasNextPage)return rows;
  const cursor=data.pageInfo.endCursor;if(!cursor||cursor===after)throw Error('pagination');after=cursor;
 }
 throw Error('coverage');
}
function updatePost(env,account,post,items,workflows,at){
 const scoped=items.filter(i=>i.kind==='post'&&i.accountId===account.id);
 const exact=scoped.filter(i=>identity(i)===post.id);
 const matches=exact.length?exact:scoped.filter(i=>!identity(i)&&sameSlot(i,{text:post.text,dueAt:post.dueAt}));
 if(matches.length>1)throw Error('ambiguous');
 const previous=matches[0];
 // A missing provider row never proves deletion; only an explicit status changes counts.
 const status={sent:'sent',scheduled:'scheduled',sending:'scheduled',error:'failed'}[post.status];
 if(!status)throw Error('status');
 if(previous?.status==='sent'&&status!=='sent')return null;
 const wf=workflows.find(w=>w.accountId===account.id&&(w.id==='buffer-other'||w.id===`buffer-other:${account.id}`));
 const workflowId=previous?.workflowId||wf?.id||`buffer-other:${account.id}`;
 if(!previous&&!wf){const workflow={id:workflowId,name:'其他 Buffer 貼文',accountId:account.id,enabled:false,config:{provider:'buffer'}};workflows.push(workflow);}
 const row={...(previous||{}),id:previous?.id||(connection(env,account)==='legacy'?`buffer:${post.id}`:`buffer:${connection(env,account)}:${post.id}`),accountId:account.id,workflowId,kind:'post',text:post.text,status,dueAt:post.dueAt||null,
  sentAt:status==='sent'?post.sentAt||previous?.sentAt||null:null,url:status==='sent'?post.externalLink||previous?.url||null:null,bufferPostId:post.id,error:status==='failed'?(post.error?.message||'Buffer 發送失敗，未提供原因'):null,
  evidence:[...(previous?.evidence||[]).filter(e=>e.source!=='buffer'),{source:'buffer',id:post.id,status:post.status,observedAt:at}],providerUpdatedAt:at};
 if(previous)items[items.indexOf(previous)]=row;else items.push(row);
 return row;
}
async function persistPosts(env,rows,workflows){
 if(!rows.length)return;
 const upsert=(kind,data)=>env.DB.prepare("INSERT INTO objects(kind,id,data) SELECT ?,json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE objects.kind!='items' OR COALESCE(json_extract(objects.data,'$.status'),'')!='sent' OR json_extract(excluded.data,'$.status')='sent'").bind(kind,JSON.stringify(data));
 await env.DB.batch([upsert('workflows',workflows),upsert('items',rows),
  env.DB.prepare("UPDATE overrides SET data=json_remove(data,'$.status','$.text','$.dueAt','$.sentAt','$.url','$.bufferPostId','$.evidence','$.error') WHERE kind='items' AND id IN (SELECT json_extract(value,'$.id') FROM json_each(?))").bind(JSON.stringify(rows.map(r=>({id:r.id}))))]);
}

async function replies(env,force,at,items,workflows=[],accounts=[]){
 const archived=new Set(accounts.filter(a=>a.archived).map(a=>a.id));
 const cliCommentsActive=workflows.some(w=>(w.type||w.id)==='x-comments'&&w.commentTransport==='twitter-cli'&&w.schedulerOwner==='platform'&&w.enabled===true&&!w.paused&&!archived.has(w.accountId));
 if(cliCommentsActive)return {status:'ok',syncedAt:at,lastAttemptAt:at,source:'twitter-cli'};
 const publicHistory=await setting(env,'history');
 const publicStates=Object.values(publicHistory.accounts||{});
 const expected=publicStates.length ? (await historyConfig(env,time(at))).expectedHistoryAt : null;
 if(expected&&publicStates.every(s=>s.status==='ok'&&time(s.observedAt)>=time(expected)))return {status:'ok',syncedAt:publicStates.map(s=>s.observedAt).sort()[0],lastAttemptAt:publicHistory.lastAttemptAt,source:'public-x'};
 const id='live:replies',old=await setting(env,id),delay=force?60000:period(env);
 if(time(old.lastAttemptAt)>time(at)-delay)return old;
 if(!await claim(env,id,old,at,delay))return old;
 let result={...old,lastAttemptAt:at,status:'unavailable',message:'正式留言來源未連接'};
 const imported=await setting(env,'import'),proof=imported.sourceHealth?.['comment-state'];
 if(proof?.status==='ok'&&time(proof.at)&&time(proof.at)>time(at)-7200000&&time(proof.at)<=time(at)+60000)result={...result,status:'partial',syncedAt:proof.at,source:'comment-state-import',message:'舊留言紀錄已匯入；公開時間線尚未完整同步'};
 if(env.GH_TOKEN){try{
  const response=await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY||'manynoobs/x-social-buffer-hourly'}/contents/state.json?ref=comment-state`,{headers:{Authorization:`Bearer ${env.GH_TOKEN}`,'User-Agent':'private-x-platform',Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(25000)});
  if(!response.ok)throw Error('github');const raw=await response.json();const bytes=Uint8Array.from(atob(raw.content.replace(/\s/g,'')),c=>c.charCodeAt(0));
  const state=JSON.parse(new TextDecoder().decode(bytes));if(!state.attempts||typeof state.attempts!=='object')throw Error('coverage');
  const changed=[];
  for(const [parent,a] of Object.entries(state.attempts))if(a.status==='sent'&&/^\d+$/.test(String(a.reply_id))&&typeof a.at==='number'&&a.at>0&&a.at*1000<=time(at)+60000){
   const existing=items.find(i=>i.kind==='reply'&&(i.id===`reply:${parent}`||i.url===`https://x.com/main_publisher/status/${a.reply_id}`));
   changed.push({...(existing||{}),id:existing?.id||`reply:${parent}`,accountId:'main_publisher',workflowId:existing?.workflowId||'x-comments',kind:'reply',status:'sent',text:a.text||existing?.text||'',sentAt:typeof a.at==='number'?iso(a.at*1000):null,url:`https://x.com/main_publisher/status/${a.reply_id}`,parentUrl:`https://x.com/i/status/${parent}`,evidence:[{source:'comment-state',status:'sent',replyId:String(a.reply_id),observedAt:at}]});
  }
  if(changed.length)await env.DB.prepare("INSERT INTO objects(kind,id,data) SELECT 'items',json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(changed)).run();
  result={lastAttemptAt:at,syncedAt:at,status:'partial',source:'comment-state',message:'舊留言紀錄已同步；公開時間線尚未完整同步'};
 }catch{result.message='正式留言來源讀取未完成';}}
 await config(env,id,result);return result;
}
export async function syncActivity(env,force=false){
 const at=iso(Date.now());
 const [accounts,items,workflows,catalog,old]=await Promise.all([readCollection(env,'accounts'),readCollection(env,'items'),readCollection(env,'workflows'),channels(env),setting(env,'live')]);
 const health={},accountStates={};let updated=0;
 for(const account of accounts.filter(a=>a.channelId&&a.role!=='reader'&&!a.archived&&a.active!==false)){
  const id=`live:${account.id}`,before=await setting(env,id);
  const justDue=items.some(i=>i.accountId===account.id&&i.kind==='post'&&['scheduled','sending','dispatching','unknown'].includes(i.status)
   &&time(i.dueAt)<=time(at)&&time(i.dueAt)>time(at)-period(env));
  const delay=force?60000:justDue?Math.min(period(env),5*60000):period(env);
  if(time(before.lastAttemptAt)>time(at)-delay){accountStates[account.id]=before;health[account.id]={status:before.status||'unavailable',at:before.lastAttemptAt,syncedAt:before.syncedAt||null,message:before.message};continue;}
  if(!await claim(env,id,before,at,delay)){accountStates[account.id]=before;health[account.id]={status:before.status||'unavailable',at:before.lastAttemptAt};continue;}
  let result={...before,lastAttemptAt:at,status:'unavailable',message:'Buffer 帳號驗證或同步未完成'};
  try{
   const link=connection(env,account);
   if(!link)throw Error('connection');
   const channel=(catalog.channels||[]).find(c=>(c.bufferConnectionId||'legacy')===link&&c.id===account.channelId&&norm(c.handle)===norm(account.handle)&&(!account.organizationId||account.organizationId===c.organizationId));
   if(!channel||catalog.sourceHealth[channelKey(channel)]?.status!=='ok')throw Error('identity');
   // Recent activity plus every unresolved due slot; settled history is not repeatedly fetched.
   const unresolved=items.filter(i=>i.accountId===account.id&&['scheduled','sending','unknown','dispatching'].includes(i.status)&&time(i.dueAt));
   const start=Math.min(time(at)-2*86400000,...unresolved.map(i=>time(i.dueAt)-3600000));
   const scoped=await scopedBuffer(env,{...account,bufferConnectionId:link});
   const rows=await posts(scoped,{...account,organizationId:channel.organizationId},iso(start),iso(time(at)+32*86400000));
   const changed=rows.map(post=>updatePost(env,account,post,items,workflows,at)).filter(Boolean);
   await persistPosts(env,changed,workflows.filter(w=>w.accountId===account.id&&w.config?.provider==='buffer'));
   updated+=changed.length;
   result={lastAttemptAt:at,syncedAt:at,status:'ok',received:rows.length,coverage:{start:iso(start),end:iso(time(at)+32*86400000)}};
  }catch{ /* Keep every previous row and count when coverage is missing. */ }
  await config(env,id,result);accountStates[account.id]=result;
  health[account.id]={status:result.status,at:result.lastAttemptAt,syncedAt:result.syncedAt||null,...(result.message?{message:result.message}:{})};
 }
 const replyState=await replies(env,force,at,items,workflows,accounts);health.replies={status:replyState.status||'unavailable',at:replyState.lastAttemptAt||at,syncedAt:replyState.syncedAt||null,...(replyState.message?{message:replyState.message}:{})};
 const successTimes=Object.values(health).map(v=>v.syncedAt).filter(Boolean).sort();
 const attemptTimes=Object.values(health).map(v=>v.at).filter(Boolean).sort();
 const result={updated,syncedAt:successTimes.at(-1)||old.syncedAt||null,lastAttemptAt:attemptTimes.at(-1)||old.lastAttemptAt||at,partial:Object.values(health).some(v=>v.status!=='ok'),sourceHealth:health,accounts:accountStates};
 await config(env,'live',result);return result;
}

export async function aggregatedSettings(env){
 const [imported,live,review,evidence,workflows]=await Promise.all(['import','live','cloud-review-import','history-evidence'].map(id=>setting(env,id)).concat([readCollection(env,'workflows')]));
 const sourceHealth={...imported.sourceHealth,...live.sourceHealth};
 // The hosted archive importer cannot mount the private review directory. Its
 // independent cloud runner reports a successful import after the D1 write.
 if(review.status==='ok' && time(review.at)>0)sourceHealth['draft-review']={status:'ok',at:review.at,source:'cloud-review-import',received:review.received};
 const promoFlow=workflows.find(w=>w.id==='promo');
 if(sourceHealth['manifest-provenance']?.status==='unavailable')delete sourceHealth['manifest-provenance'];
 if(sourceHealth['comment-state']?.status==='unavailable')delete sourceHealth['comment-state'];
 if(sourceHealth.promo?.status==='unavailable'&&(!promoFlow?.enabled||promoFlow?.paused))delete sourceHealth.promo;
 for(const [key,value] of Object.entries(sourceHealth)){
  if(value.status==='ok' && value.message){const {message,...current}=value;sourceHealth[key]=current;}
 }
 return {...imported,...live,sourceHealth,partial:Object.values(sourceHealth).some(v=>v.status!=='ok'),importSyncedAt:imported.syncedAt||null,observation:observationSummary(evidence)};
}
