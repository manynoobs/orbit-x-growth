import {socialSourceAllowed} from './social-stock.js';
const requiresSocialSource=(item,workflow)=>workflow?.config?.sourceLibrary==='social'||item.batch==='posts.json'||item.batch==='social30.json';
import {scopedBuffer} from './buffer-links.js';
import {ai} from './ai.js';
import {runComments,resetCommentBoundary} from './comment-service.js';
import {readFeedbackState} from './feedback.js';
import {feedbackSlotPlan, readySlotPlan, readyForQueue, publicationEnabled, isSpreadScheduled} from './queue-planner.js';
// Management operations use overlays so source imports remain reproducible.
const KINDS = new Set(['accounts', 'workflows', 'items', 'runs', 'settings']);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), {status}); };
const now = () => new Date().toISOString();
const uuid = () => 'ui:' + crypto.randomUUID();
const stamp = value => { const n = Date.parse(value); if (!Number.isFinite(n)) fail('時間格式無效'); return n; };
function effective(row,kind) {
  const data={...JSON.parse(row.data),id:row.id};
  const source=row.sourceData && JSON.parse(row.sourceData);
  if(kind==='items'&&['sent','published'].includes(source?.status)) {
    for(const key of ['status','text','sentAt','url','dueAt']) if(source[key]!==undefined) data[key]=source[key];
  }
  if(kind==='items' && data.status==='review' && data.text?.trim()) data.status='ready';
  return data;
}
async function patchMany(env,kind,values) {
  if(!values.length) return;
  await env.DB.prepare("INSERT INTO overrides(kind,id,data) SELECT ?,json_extract(value,'$.id'),json_remove(value,'$.id') FROM json_each(?) WHERE 1 ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data)").bind(kind,JSON.stringify(values.map(v=>({...v,updatedAt:now()})))).run();
}
const validText = text => { if (typeof text !== 'string' || !text.trim() || text.length > 10000) fail('正文不可空白，且最多 10000 字'); return text; };
export async function readCollection(env, kind) {
  if (!KINDS.has(kind)) fail('未知資料類型');
  const {results} = await env.DB.prepare('SELECT o.id, o.data AS sourceData, json_patch(o.data, COALESCE(v.data, \'{}\')) AS data FROM objects o LEFT JOIN overrides v ON v.kind=o.kind AND v.id=o.id WHERE o.kind=?').bind(kind).all();
  return (results || []).map(row => effective(row,kind));
}
async function get(env, kind, id) {
  if (typeof id !== 'string' || !id) fail('缺少 id');
  const row = await env.DB.prepare('SELECT o.id, o.data AS sourceData, json_patch(o.data, COALESCE(v.data, \'{}\')) AS data FROM objects o LEFT JOIN overrides v ON v.kind=o.kind AND v.id=o.id WHERE o.kind=? AND o.id=?').bind(kind,id).first();
  if (!row) fail('找不到資料',404);
  return effective(row,kind);
}
async function patch(env, kind, id, data) {
  await env.DB.prepare('INSERT INTO overrides(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data, excluded.data)').bind(kind,id,JSON.stringify({...data,updatedAt:now()})).run();
  return get(env,kind,id);
}
async function insert(env, kind, data) {
  const row={...data,id:data.id || uuid()};
  await env.DB.prepare('INSERT INTO objects(kind,id,data) VALUES(?,?,?)').bind(kind,row.id,JSON.stringify(row)).run();
  return row;
}
async function log(env, workflowId, status, message) { return insert(env,'runs',{workflowId,status,message,at:now()}); }
const schedulable = item => ['ready','approved','held'].includes(item.status) && !!item.text?.trim();
const owned = item => item.schedulerOwner === 'platform';
const hourly = workflow => (workflow?.type||workflow?.id)==='buffer-hourly'||workflow?.templateId==='buffer-hourly';
const bucket = time => Math.floor((time-17*60000)/(8*3600000));
function contentPolicy(item,workflow,text=item.text) {
  validText(text);
  if(item.kind!=='post'||workflow?.config?.contentPolicy!=='social-footer') return;
  const tags=[...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map(m=>m[1].toLowerCase());
  if(/<\/?[a-z][^>]*>/i.test(text)||new Set(tags).size<5) fail('交友主帖須有至少五個不重複 hashtag，且不可含 HTML；收尾或 CTA 可省略',409);
}

function editable(item) { if (['sent','published','sending','scheduled','dispatching','unknown'].includes(item.status) || item.bufferPostId || item.publishedId) fail('已送出或已交給排程的內容不可在此修改；先撤回',409); }
function ids(body) { if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length>100 || body.ids.some(id=>typeof id!=='string') || new Set(body.ids).size!==body.ids.length) fail('請選擇 1 至 100 個不重複項目'); return body.ids; }
function writes(env) { if (env.ALLOW_BUFFER_WRITES !== 'enabled') fail('Buffer 寫入尚未切換至此平台；現有排程仍由原工作流程管理',409); }
const BUFFER_SCOPE=Symbol('verified-buffer-scope');
const scopeIdentity=account=>typeof account==='string'?account:JSON.stringify([account?.id,account?.handle,account?.bufferConnectionId,account?.organizationId]);
async function bufferEnv(env,account) {
  const identity=scopeIdentity(account);
  if(env[BUFFER_SCOPE]===identity)return env;
  return {...await scopedBuffer(env,account),[BUFFER_SCOPE]:identity};
}
async function buffer(env,query,input,account,variables={}) {
  env=await bufferEnv(env,account);
  if (!env.BUFFER_API_KEY) fail('尚未設定 Buffer API',503);
  const response=await fetch('https://api.buffer.com',{method:'POST',headers:{Authorization:`Bearer ${env.BUFFER_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({query,variables:{input,...variables}})});
  if (!response.ok) fail(`Buffer HTTP ${response.status}`,502);
  const payload=await response.json();
  if (payload.errors?.length) fail('Buffer 拒絕此操作',502);
  return payload.data || {};
}
const CREATE='mutation Create($input:CreatePostInput!){createPost(input:$input){__typename ... on PostActionSuccess{post{id text status dueAt}} ... on MutationError{message}}}';
const CHANNELS='query Channels($input:ChannelsInput!){channels(input:$input){id name displayName service isDisconnected}}';
const POSTS='query Posts($input:PostsInput!,$after:String){posts(input:$input,first:100,after:$after){edges{node{id text status dueAt sentAt externalLink channelId error{message}}} pageInfo{hasNextPage endCursor}}}';
async function remoteQueue(env, account) {
  env=await bufferEnv(env,account);
  if(!account?.organizationId) fail('帳號缺少 Buffer organizationId，請重新驗證帳號',409);
  const input={organizationId:account.organizationId,filter:{channelIds:[account.channelId],status:['scheduled','sending','sent','error'],dueAt:{start:new Date(Date.now()-7*86400000).toISOString(),end:new Date(Date.now()+32*86400000).toISOString()}},sort:[{field:'dueAt',direction:'asc'}]};
  const rows=[]; let after=null;
  for(let page=0;page<10;page++) {
    const data=await buffer(env,POSTS,input,account,{after});
    if(!data.posts) fail('Buffer 未回傳佇列',502);
    rows.push(...(data.posts.edges || []).map(edge=>edge.node).filter(Boolean));
    if(!data.posts.pageInfo?.hasNextPage) return rows;
    const cursor=data.posts.pageInfo.endCursor;
    if(!cursor||cursor===after) fail('Buffer 分頁無法繼續',502);
    after=cursor;
  }
  fail('Buffer 佇列超過本次讀取上限，請稍後再試',409);
}
const POST='query Post($input:PostInput!){post(input:$input){id text status dueAt sentAt externalLink channelId error{message}}}';
// Official schema: omitting mode/dueAt preserves schedule and assets.
const EDIT='mutation Edit($input:EditPostInput!){editPost(input:$input){__typename ... on PostActionSuccess{post{id text status dueAt channelId}} ... on MutationError{message}}}';
const DELETE='mutation Delete($input:DeletePostInput!){deletePost(input:$input){__typename ... on DeletePostSuccess{id}}}';
export async function action(env, body) {
  if (!body || typeof body!=='object' || Array.isArray(body)) fail('無效操作');
  const name=body.action;
  if(name==='account-add'||name==='account-update') {
    const accountLease=new Date(Date.now()+60000).toISOString();
    const lock=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings','ui:account-links',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(overrides.data,'$.until') < ?").bind(JSON.stringify({until:accountLease}),now()).run();
    if(lock.meta?.changes!==1) fail('帳號設定正在更新，請稍後再試',409);
    try {
    const previous=name==='account-update'?await get(env,'accounts',body.id):{};
    const handle=body.handle ?? previous.handle;
    if(typeof handle!=='string'||!/^@?[A-Za-z0-9_]{1,30}$/.test(handle)) fail('帳號 handle 無效');
    const role=body.role ?? previous.role ?? 'publisher';
    if(!['publisher','reader','writer','posting','commenter'].includes(role)) fail('帳號角色無效');
    const channelId=body.channelId ?? previous.channelId;
    const organizationId=body.organizationId ?? previous.organizationId;
    const bufferConnectionId=body.bufferConnectionId ?? previous.bufferConnectionId;
    if(role==='publisher') {
      if(typeof channelId!=='string'||!channelId||typeof organizationId!=='string'||!organizationId) fail('請提供 Buffer channelId 與 organizationId');
      const data=await buffer(env,CHANNELS,{organizationId},{...previous,handle,bufferConnectionId,organizationId});
      const channel=data.channels?.find(c=>c.id===channelId);
      if(!channel||channel.isDisconnected||!['twitter','x'].includes(channel.service?.toLowerCase())||channel.name?.replace(/^@/,'').toLowerCase()!==handle.replace(/^@/,'').toLowerCase()) fail('Buffer channel 與帳號名稱不符，或連線已中斷',409);
      const accounts=await readCollection(env,'accounts');
      if(accounts.some(a=>a.id!==previous.id&&a.role!=='reader'&&(a.channelId===channelId||(bufferConnectionId&&a.bufferConnectionId===bufferConnectionId)||a.organizationId===organizationId))) fail('每個發布帳號須使用獨立的 Buffer 帳戶與組織',409);
    }
    const queueLimit=body.queueLimit===undefined?(previous.queueLimit||10):Number(body.queueLimit);
    if(!Number.isInteger(queueLimit)||queueLimit<1||queueLimit>1000) fail('queueLimit 必須是 1–1000 的整數');
    const value={queueLimit,handle:handle.replace(/^@/,''),role,bufferConnectionId:role==='publisher'?(bufferConnectionId||'legacy'):null,channelId:role==='publisher'?channelId:null,organizationId:role==='publisher'?organizationId:null,verifiedAt:role==='publisher'?now():null};
    return {account:previous.id?await patch(env,'accounts',previous.id,value):await insert(env,'accounts',value)};
    } finally {await env.DB.prepare("DELETE FROM overrides WHERE kind='settings' AND id='ui:account-links' AND json_extract(data,'$.until')=?").bind(accountLease).run();}
  }
  if(name==='workflow-create') {
    if(typeof body.name!=='string'||!body.name.trim()||body.name.length>100) fail('請填寫流程名稱');
    const account=await get(env,'accounts',body.accountId);
    const template=await get(env,'workflows',body.templateId);
    if(account.role!=='reader'&&!account.channelId) fail('帳號尚未連接 Buffer',409);
    if(account.role==='reader'&&!['draft-review','collect'].includes(template.type||template.id)) fail('讀取帳號只可建立來源收集流程',409);
    return {workflow:await insert(env,'workflows',{name:body.name,accountId:account.id,templateId:template.id,type:template.type||template.id,...((template.type||template.id)==='x-comments'?{commentTransport:'twitter-cli'}:{}),enabled:false,paused:true,schedulerOwner:'platform',configVersion:1,config:template.config||{},createdAt:now()})};
  }
  if(name==='account-apply-flow') {
    const template=await get(env,'workflows',body.templateId||'buffer-hourly');
    if((template.type||template.id)!=='buffer-hourly') fail('只支援套用藍 V 爆文自動發帖流程',400);
    let account;
    if(body.accountId) {
      account=await get(env,'accounts',body.accountId);
      if(account.role==='reader'||!account.channelId) fail('此帳號尚未連接 Buffer 頻道',409);
    } else {
      const created=await action(env,{action:'account-add',handle:body.handle,role:'publisher',bufferConnectionId:body.bufferConnectionId,channelId:body.channelId,organizationId:body.organizationId,queueLimit:body.queueLimit??10});
      account=created.account;
    }
    const existing=(await readCollection(env,'workflows')).find(w=>w.accountId===account.id&&(w.type||w.id)==='buffer-hourly'&&!w.archived);
    if(existing) fail('此帳號已套用爆文發帖流程',409);
    const mergedConfig={...(template.config||{}),sourceLibrary:'social'};
    if(body.configPatch&&typeof body.configPatch==='object'&&!Array.isArray(body.configPatch)) {
      const patchAllowed=new Set(['dailyLimit','intervalMinutes','startHour','endHour','sourceQueueTarget','scheduleSlots','timezone','instructions','launchBoost']);
      for(const [k,v] of Object.entries(body.configPatch)) {
        if(!patchAllowed.has(k)) fail(`不支援的設定：${k}`);
        if(['dailyLimit','intervalMinutes','sourceQueueTarget'].includes(k)&&(!Number.isInteger(v)||v<1||v>(k==='sourceQueueTarget'?30:10000))) fail(`${k} 數值無效`);
        if(['startHour','endHour'].includes(k)&&(!Number.isInteger(v)||v<0||v>23)) fail(`${k} 必須是 0–23`);
        if(k==='scheduleSlots'&&(!Array.isArray(v)||v.some(s=>!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)))) fail('執行時段請使用 HH:mm');
        if(['timezone','instructions'].includes(k)&&(typeof v!=='string'||v.length>10000)) fail(`${k} 必須是文字`);
        if(k==='launchBoost'){
          if(!v||typeof v!=='object'||Array.isArray(v)||typeof v.enabled!=='boolean') fail('launchBoost 格式無效');
          const totalPosts=v.totalPosts===undefined?15:Number(v.totalPosts);
          if(!Number.isInteger(totalPosts)||totalPosts<1||totalPosts>30) fail('launchBoost.totalPosts 必須是 1–30');
          mergedConfig[k]={enabled:v.enabled,totalPosts,theme:typeof v.theme==='string'&&v.theme?v.theme:'new-blue-v-day1'};
          continue;
        }
        mergedConfig[k]=v;
      }
    }
    const enableNow=body.enableNow!==false;
    const workflow=await insert(env,'workflows',{
      name:`@${account.handle} 爆文自動發帖`,
      accountId:account.id,
      templateId:template.id,
      type:'buffer-hourly',
      enabled:enableNow,
      paused:!enableNow,
      schedulerOwner:'platform',
      configVersion:1,
      config:mergedConfig,
      createdAt:now(),
    });
    return {account,workflow,message:`已為 @${account.handle} 套用相同爆文發帖流程${enableNow?'並啟用':'（已暫停）'}`};
  }
  if(name==='withdraw-exclude') {
    const requested=ids(body);
    const selected=await Promise.all(requested.map(id=>get(env,'items',id)));
    const remoteIds=selected.filter(i=>['waiting','scheduled'].includes(i.status)).map(i=>i.id);
    if(remoteIds.length) await action(env,{action:'withdraw',ids:remoteIds});
    const results=[];
    for(const item of selected) {
      if(['sent','published'].includes(item.status)) fail('已發出的貼文無法移除',409);
      results.push(await patch(env,'items',item.id,{status:'excluded',dueAt:null,bufferPostId:null,publishedId:null,approvedAt:null,selected:false,reason:'使用者移除舊草稿'}));
    }
    return {items:results,removed:results.length,message:`已移除 ${results.length} 則草稿`};
  }
  if(name==='buffer-cutover') {
    if(env.LEGACY_BUFFER_DISABLED!=='verified') fail('尚未確認原 Buffer workflow 已停用，無法接管',409);
    const workflow=await get(env,'workflows',body.id);
    if(workflow.id!=='buffer-hourly') fail('只有 buffer-hourly 支援此接管',409);
    const inventory=(await readCollection(env,'items')).filter(i=>i.workflowId===workflow.id);
    const items=inventory.filter(i=>['approved','waiting'].includes(i.status)&&!i.bufferPostId&&!i.publishedId);
    const remoteItems=inventory.filter(i=>i.status==='scheduled'&&(i.bufferPostId||i.publishedId));
    const accounts=remoteItems.length?await readCollection(env,'accounts'):[];
    const adoptedRemote=[];const remoteByAccount=new Map();
    if(new Set(remoteItems.map(i=>i.accountId)).size>2) fail('每次接管最多兩個帳號',409);
    for(const item of remoteItems) {
      const account=accounts.find(a=>a.id===item.accountId);
      if(!remoteByAccount.has(item.accountId)) remoteByAccount.set(item.accountId,await remoteQueue(env,account));
      const post=remoteByAccount.get(item.accountId).find(p=>p.id===(item.bufferPostId||item.publishedId));
      if(!post||post.channelId!==account?.channelId||post.status!=='scheduled'||post.text!==item.text||!post.dueAt||!item.dueAt||stamp(post.dueAt)!==stamp(item.dueAt)) fail('現有 Buffer 排程未能核對，請先同步後再接管',409);
      adoptedRemote.push({id:item.id,schedulerOwner:'platform',bufferPostId:post.id,status:'scheduled'});
    }
    await patchMany(env,'items',[...items.map(item=>({id:item.id,schedulerOwner:'platform',status:item.status==='approved'&&item.dueAt?'waiting':item.status})),...adoptedRemote]);
    await patch(env,'workflows',workflow.id,{schedulerOwner:'platform',enabled:true,paused:false,legacyDisabledVerifiedAt:now(),refillScheduleUTC:'17 0,8,16 * * *',lastRefillBucket:bucket(Date.now()),lastRefillAt:workflow.lastRefillAt||env.LEGACY_BUFFER_LAST_REFILL_AT||now(),cutoverAt:now()});
    return {adopted:items.length+adoptedRemote.length,adoptedPending:items.length,adoptedRemote:adoptedRemote.length,workflow:await get(env,'workflows',workflow.id)};
  }
  if (name==='item-create') {
    const account=await get(env,'accounts',body.accountId);
    if(account.archived||account.role==='reader'||account.active===false) fail('請選擇啟用中的發佈帳號',409);
    const workflow=await get(env,'workflows',body.workflowId);
    if(workflow.accountId!==account.id||workflow.schedulerOwner!=='platform'||['x-comments','draft-review','collect','buffer-other'].includes(workflow.type||workflow.id)) fail('此流程不支援新增主帖',409);
    const text=validText(body.text).trim();
    contentPolicy({kind:'post'},workflow,text);
    const item=await insert(env,'items',{accountId:account.id,workflowId:workflow.id,kind:'post',status:'ready',text,schedulerOwner:'platform',manual:true,createdAt:now()});
    return {item,message:'已加入本機待排佇列，尚未發送至 Buffer'};
  }
  if (name==='item-resolve-unknown') {
    const item=await get(env,'items',body.id);
    if(item.status!=='unknown') fail('此項目不是待核對狀態',409);
    if(body.resolution==='excluded') return {item:await patch(env,'items',item.id,{status:'excluded',reason:'人工核對後排除',resolvedAt:now(),selected:false}),message:'已核對並排除'};
    if(body.resolution==='sent') {
      const targetUrl=typeof body.url==='string'?body.url.trim():'';
      if(!/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+|i)\/status\/\d+(?:[/?#]|$)/.test(targetUrl)) fail('請填寫有效的 X 貼文或留言連結',400);
      return {item:await patch(env,'items',item.id,{status:'sent',url:targetUrl,sentAt:item.sentAt||now(),resolvedAt:now(),selected:false}),message:'已標記為 X 已發出'};
    }
    fail('請選擇有效的核對結果');
  }
  if (['item-save','item-approve','item-exclude','item-select','item-review','edit','approve','exclude','select','review'].includes(name)) {
    const item=await get(env,'items',body.id); editable(item);
    if(Object.hasOwn(body,'dueAt')) fail('請使用排程預覽及確認來修改時間');
    if (name==='item-save'||name==='edit') return {item:await patch(env,'items',item.id,{text:validText(body.text),status:['held','excluded','waiting'].includes(item.status)?item.status:'ready',approvedAt:null,selected:false})};
    if (name==='item-approve'||name==='approve') { contentPolicy(item,await get(env,'workflows',item.workflowId)); if(item.status==='excluded') fail('請先把排除項目放回審稿',409); return {item:await patch(env,'items',item.id,{status:'approved',approvedAt:now()})}; }
    if (name==='item-select'||name==='select') { if(typeof body.selected!=='boolean') fail('selected 必須是 boolean'); return {item:await patch(env,'items',item.id,{selected:body.selected})}; }
    return {item:await patch(env,'items',item.id,{status:name.includes('exclude')?'excluded':(item.text?.trim()?'ready':'review'),approvedAt:null,selected:false})};
  }
  if (name==='workflow-toggle'||name==='pause') {
    const workflow=await get(env,'workflows',body.id);
    const enabled=name==='pause'?false:body.enabled;
    if(typeof enabled!=='boolean') fail('enabled 必須是 boolean');
    if(workflow.schedulerOwner!=='platform') fail('此流程仍由原排程器管理，平台尚未接管，請使用原工作流程控制暫停或恢復',409);
    const commentFlow=(workflow.type||workflow.id)==='x-comments';
    if(commentFlow && enabled && (!workflow.enabled||workflow.paused))await resetCommentBoundary(env,workflow.id);
    const saved=await patch(env,'workflows',workflow.id,{enabled,paused:!enabled});
    if(commentFlow && !enabled && workflow.enabled)await resetCommentBoundary(env,workflow.id);
    if(!enabled&&body.withdraw===true) {
      const pending=(await readCollection(env,'items')).filter(i=>i.workflowId===workflow.id&&owned(i)&&['waiting','scheduled'].includes(i.status));
      const withdrawn=pending.length?await action(env,{action:'withdraw',ids:pending.map(i=>i.id)}):{withdrawn:0};
      return {workflow:saved,...withdrawn,externalScheduleChanged:withdrawn.withdrawn>0};
    }
    return {workflow:saved,externalScheduleChanged:false,message:'只控制後續執行；已在 Buffer 的排程不會撤回'};
  }
  if (name==='workflow-config'||name==='scope-update') {
    const workflow=await get(env,'workflows',body.id);
    const version=workflow.configVersion || 1;
    if(body.version!==version) fail('設定已更新，請重新載入後再儲存',409);
    const p=body.patch;
    if(!p || typeof p!=='object' || Array.isArray(p)) fail('缺少設定');
    const allowed=new Set(['readerAccount','searchQueries','sourceAccounts','scheduleSlots','keywords','topics','accounts','language','instructions','sources','intervalMinutes','readIntervalSeconds','dailyLimit','sourceQueueTarget','startHour','endHour','timezone','scope','enabled']);
    for(const [key,value] of Object.entries(p)) {
      if(key==='readerAccount' && (typeof value!=='string'||!/^@?[a-zA-Z0-9_]{1,15}$/.test(value))) fail('請填寫有效的唯讀 X 帳號');
      if(key==='scheduleSlots' && (!Array.isArray(value)||value.some(v=>!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)))) fail('執行時段請使用 HH:mm');
      if(key==='readIntervalSeconds' && value<40) fail('同一帳號的讀取間隔至少為 40 秒');
      if(!allowed.has(key)) fail(`不支援的設定：${key}`);
      if(['intervalMinutes','readIntervalSeconds','dailyLimit','sourceQueueTarget'].includes(key) && (!Number.isInteger(value)||value<1||value>(key==='sourceQueueTarget'?30:10000))) fail(`${key} 必須是正整數`);
      if(['startHour','endHour'].includes(key) && (!Number.isInteger(value)||value<0||value>23)) fail(`${key} 必須是 0–23`);
      if(['searchQueries','sourceAccounts','scheduleSlots','keywords','topics','accounts','sources'].includes(key)&&(!Array.isArray(value)||value.some(v=>typeof v!=='string'))) fail(`${key} 必須是文字清單`);
      if(['language','instructions','timezone','scope'].includes(key)&&(typeof value!=='string'||value.length>10000)) fail(`${key} 必須是文字`);
      if(key==='enabled'&&typeof value!=='boolean') fail('enabled 必須是 boolean');
    }
    if(!Object.keys(p).length) fail('設定不可空白');
    // Persist version history. Existing items retain their original provenance and scope.
    const change={config:{...(workflow.config||{}),...p},configVersion:version+1,updatedAt:now()};
    const saved=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('workflows',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data) WHERE COALESCE(json_extract(overrides.data,'$.configVersion'),?)=?").bind(workflow.id,JSON.stringify(change),version,version).run();
    if(saved.meta?.changes!==1) fail('設定已更新，請重新載入後再儲存',409);
    await insert(env,'settings',{type:'scope-version',workflowId:workflow.id,version:version+1,previous:workflow.config || {},patch:p,at:now()});
    return {workflow:await get(env,'workflows',workflow.id),version:version+1,existingItemsChanged:false};
  }
  if(name==='bulk-rules-preview') {
    const all=await readCollection(env,'items');
    const requested=body.ids?ids(body):all.filter(i=>i.accountId===body.accountId&&i.kind==='post'&&['review','ready','held','approved','waiting','scheduled','failed'].includes(i.status)).map(i=>i.id);
    if(!requested.length||requested.length>100) fail('請選擇 1 至 100 個待發布項目');
    if(body.accountId) {await get(env,'accounts',body.accountId);if(requested.some(id=>all.find(i=>i.id===id)?.accountId!==body.accountId)) fail('只可套用至同一帳號',409);}
    if(!body.rules&&body.accountId) body={...body,rules:(await get(env,'accounts',body.accountId)).rules};
    if(!Array.isArray(body.rules)||!body.rules.length||body.rules.length>20) fail('請填寫 1 至 20 條替換規則');
    for(const rule of body.rules) if(!rule||typeof rule.find!=='string'||!rule.find||rule.find.length>1000||typeof rule.replace!=='string'||rule.replace.length>1000) fail('每條規則須有非空白尋找文字及替換文字');
    const policyFlows=await readCollection(env,'workflows');
    const plans=[];
    for(const id of requested) {
      const item=all.find(i=>i.id===id); if(!item) fail('找不到項目',404);
      if(item.kind!=='post'||!['review','ready','held','approved','waiting','scheduled','failed'].includes(item.status)) fail('只可修改尚未發布的主帖；待核對、發送中及已發布項目不可套用',409);
      let text=validText(item.text);for(const rule of body.rules)text=text.split(rule.find).join(rule.replace);validText(text);
      contentPolicy(item,policyFlows.find(w=>w.id===item.workflowId),text);
      if(text===item.text) continue;
      const remote=!!(item.bufferPostId||item.publishedId)||item.status==='scheduled';
      plans.push({id:item.id,accountId:item.accountId,workflowId:item.workflowId,before:item.text,text,dueAt:item.dueAt||null,status:item.status,updatedAt:item.updatedAt||null,remote,postId:item.bufferPostId||item.publishedId||null});
    }
    if(!plans.length) fail('規則沒有改動任何所選正文');
    if(plans.filter(p=>p.remote).length>10) fail('每批最多修改 10 則 Buffer 排程，請分批套用');
    const preview=await insert(env,'settings',{type:'bulk-rules-preview',plans,rules:body.rules,createdAt:now(),expiresAt:new Date(Date.now()+15*60000).toISOString(),confirmed:false});
    return {previewId:preview.id,plans,expiresAt:preview.expiresAt};
  }
  if(name==='bulk-rules-confirm') {
    const preview=await get(env,'settings',body.previewId);
    if(preview.type!=='bulk-rules-preview'||preview.confirmed||stamp(preview.expiresAt)<Date.now()) fail('批次預覽已使用或過期',409);
    const ruleLease=new Date(Date.now()+10*60000).toISOString();
    const locked=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings','ui:queue-lease',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(overrides.data,'$.until') < ?").bind(JSON.stringify({until:ruleLease}),now()).run();
    if(locked.meta?.changes!==1) fail('排程器正在執行，請稍後再套用',409);
    try {
    const [items,accounts,workflows]=await Promise.all(['items','accounts','workflows'].map(k=>readCollection(env,k)));
    for(const plan of preview.plans) {
      const item=items.find(i=>i.id===plan.id);
      if(!item||item.text!==plan.before||item.status!==plan.status||(item.updatedAt||null)!==plan.updatedAt||(item.dueAt||null)!==plan.dueAt) fail('稿件已更新，請重新預覽',409);
      contentPolicy(item,workflows.find(w=>w.id===item.workflowId),plan.text);
      if(!await socialSourceAllowed(env,item))fail('交友原帖須有至少 600 views',409);
      if(plan.remote) {
        writes(env);
        const workflow=workflows.find(w=>w.id===plan.workflowId);
        if(!owned(item)&&!(env.LEGACY_BUFFER_DISABLED==='verified'&&workflow?.schedulerOwner==='platform')) fail('此排程尚未由平台接管',409);
        if(!plan.postId||!plan.dueAt||stamp(plan.dueAt)<=Date.now()+60000) fail('排程即將發送或缺少遠端編號，無法修改',409);
        const account=accounts.find(a=>a.id===plan.accountId);const data=await buffer(env,POST,{id:plan.postId},account);const post=data.post;
        if(!post||post.status!=='scheduled'||post.text!==plan.before||!post.dueAt||stamp(post.dueAt)!==stamp(plan.dueAt)||post.channelId!==account?.channelId) fail('Buffer 正文、狀態或時段已變更，請同步後重新預覽',409);
      }
    }
    const claimed=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data) WHERE COALESCE(json_extract(overrides.data,'$.confirmed'),0)=0").bind(preview.id,JSON.stringify({confirmed:true,confirmedAt:now()})).run();
    if(claimed.meta?.changes!==1) fail('批次預覽已被確認',409);
    // Hold items out of the uploader before applying. Remote edits never create or delete posts.
    await patchMany(env,'items',preview.plans.map(p=>({id:p.id,status:'rule-editing',pendingText:p.text,pendingEditDueAt:p.dueAt,pendingRulePreview:preview.id})));
    const changes=[];const errors=[];
    for(const plan of preview.plans) {
      if(!plan.remote) {changes.push({id:plan.id,text:plan.text,status:['waiting','held'].includes(plan.status)?plan.status:'ready',approvedAt:null,selected:false,pendingText:null,pendingEditDueAt:null,pendingRulePreview:null});continue;}
      try {
        const data=await buffer(env,EDIT,{id:plan.postId,text:plan.text},accounts.find(a=>a.id===plan.accountId));
        if(data.editPost?.__typename!=='PostActionSuccess') {changes.push({id:plan.id,status:plan.status,pendingText:null,pendingEditDueAt:null,pendingRulePreview:null});errors.push({id:plan.id,message:data.editPost?.message||'Buffer 拒絕修改'});continue;}
        const verified=await buffer(env,POST,{id:plan.postId},accounts.find(a=>a.id===plan.accountId));const post=verified.post;
        if(!post||post.text!==plan.text||post.status!=='scheduled'||!post.dueAt||stamp(post.dueAt)!==stamp(plan.dueAt)) throw Error('unverified');
        changes.push({id:plan.id,text:plan.text,status:'scheduled',bufferPostId:plan.postId,dueAt:post.dueAt,pendingText:null,pendingEditDueAt:null,pendingRulePreview:null,error:null});
      }catch(error) {changes.push({id:plan.id,status:'unknown',bufferPostId:plan.postId,error:'Buffer 修改結果未能確認；請同步核對，勿重新套用'});errors.push({id:plan.id,message:'修改結果未能確認，已保留待核對狀態'});}
    }
    await patchMany(env,'items',changes);
    const output=(await readCollection(env,'items')).filter(i=>preview.plans.some(p=>p.id===i.id));
    return {applied:changes.filter(c=>!errors.some(e=>e.id===c.id)).length,items:output,errors};
    } finally { await env.DB.prepare("DELETE FROM overrides WHERE kind='settings' AND id='ui:queue-lease' AND json_extract(data,'$.until')=?").bind(ruleLease).run(); }
  }
  if(name==='schedule-preview') {
    const requested=ids(body),existing=await readCollection(env,'items');
    const selected=requested.map(id=>{const item=existing.find(i=>i.id===id);if(!item)fail('找不到資料',404);return item;});
    const workflowRows=await readCollection(env,'workflows');
    const start=stamp(body.startAt),end=stamp(body.endAt);
    if(start<=Date.now() || end<=start || end-start>31*86400000) fail('請選擇未來 31 天內的有效時段');
    for(const item of selected) { editable(item); contentPolicy(item,workflowRows.find(w=>w.id===item.workflowId)); if(!await socialSourceAllowed(env,item,new Set(),{required:requiresSocialSource(item,workflowRows.find(w=>w.id===item.workflowId))}))fail('交友原帖須有至少 600 views',409); if(!schedulable(item)) fail('請選有完整正文的待排稿件',409); if(item.kind!=='post') fail('留言須由專用留言流程執行',409); }
    if(new Set(selected.map(i=>i.accountId)).size>2) fail('每次預覽最多兩個帳號，請分批排程',409);
    let externalQueueVerified=true;const queueWarnings=[];
    const accounts=await readCollection(env,'accounts');
    for(const accountId of new Set(selected.map(i=>i.accountId))) {
      const account=accounts.find(a=>a.id===accountId);
      try {
        await scopedBuffer(env,account);
        const rows=await remoteQueue(env,account);
        existing.push(...rows.map(p=>({...p,accountId})));
      } catch(error) {
        if(![409,503].includes(error.status)) throw error;
        externalQueueVerified=false;queueWarnings.push({accountId,message:'Buffer 帳戶尚未完成連接；確認排程前須重新核對遠端佇列'});
      }
    }
    const plans=[];
    for(let i=0;i<selected.length;i++) {
      const item=selected[i],width=(end-start)/selected.length;
      // Give each post a different position inside its share of the requested window.
      const bytes=new Uint32Array(1);
      crypto.getRandomValues(bytes);
      const fraction=0.2+0.6*bytes[0]/2**32;
      let due=Math.floor(start+width*(i+fraction));
      const occupied=existing.filter(v=>['waiting','scheduled','sending','dispatching','unknown'].includes(v.status)&&v.dueAt).map(v=>stamp(v.dueAt));
      while(occupied.concat(plans.map(v=>stamp(v.dueAt))).some(t=>Math.abs(t-due)<60000)) due+=60000;
      if(due>=end) fail('時段內沒有足夠空位，請延長時段',409);
      plans.push({id:item.id,accountId:item.accountId,text:item.text,updatedAt:item.updatedAt||null,dueAt:new Date(due).toISOString()});
    }
    const preview=await insert(env,'settings',{type:'schedule-preview',plans,createdAt:now(),expiresAt:new Date(Date.now()+15*60000).toISOString(),confirmed:false});
    return {previewId:preview.id,plans,expiresAt:preview.expiresAt,externalQueueVerified,queueWarnings,message:'預覽基於已同步資料；確認時仍須通過 Buffer 與排程擁有權檢查'};
  }
  if(name==='schedule-confirm') {
    writes(env);
    const scheduleLease=new Date(Date.now()+10*60000).toISOString();
    const lock=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings','ui:queue-lease',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(overrides.data,'$.until') < ?").bind(JSON.stringify({until:scheduleLease}),now()).run();
    if(lock.meta?.changes!==1) fail('排程正在更新，請稍後再試',409);
    try {
    const preview=await get(env,'settings',body.previewId);
    const [localItems,workflows,accounts]=await Promise.all(['items','workflows','accounts'].map(k=>readCollection(env,k)));
    if(preview.type!=='schedule-preview'||preview.confirmed||stamp(preview.expiresAt)<Date.now()) fail('排程預覽已使用或過期',409);
    for(const plan of preview.plans) {
      const item=localItems.find(i=>i.id===plan.id);if(!item)fail('找不到資料',404);
      if(localItems.some(i=>i.id!==item.id&&['waiting','scheduled','sending','dispatching','unknown'].includes(i.status)&&i.dueAt&&Math.abs(stamp(i.dueAt)-stamp(plan.dueAt))<60000)) fail('平台時段已被佔用，請重新預覽',409);
      if(!owned(item)) fail('舊庫存仍由原排程器管理，無法在此重複排程',409);
      if(!schedulable(item)||item.text!==plan.text||(item.updatedAt||null)!==plan.updatedAt||stamp(plan.dueAt)<=Date.now()) fail('稿件或時段已變更，請重新預覽',409);
      const workflow=workflows.find(w=>w.id===item.workflowId);
      contentPolicy(item,workflow);
      if(!await socialSourceAllowed(env,item,new Set(),{required:requiresSocialSource(item,workflow)}))fail('交友原帖須有至少 600 views',409);
      if(!workflow||workflow.schedulerOwner!=='platform'||!workflow.enabled||workflow.paused) fail('流程尚未由平台啟用',409);
      const account=accounts.find(a=>a.id===item.accountId);
      if(!account?.channelId) fail('帳號沒有 Buffer channel',409);
    }
    for(const accountId of new Set(preview.plans.map(p=>p.accountId))) {
      const remote=await remoteQueue(env,accounts.find(a=>a.id===accountId));
      for(const plan of preview.plans.filter(p=>p.accountId===accountId)) {
        if(remote.some(p=>['scheduled','sending'].includes(p.status)&&p.dueAt&&Math.abs(stamp(p.dueAt)-stamp(plan.dueAt))<60000)) fail('Buffer 時段已被佔用，請重新預覽',409);
      }
    }
    // Both writes commit together; the exact claim token gates bulk assignment.
    const claimToken=uuid();
    const claimed=env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data) WHERE COALESCE(json_extract(overrides.data,'$.confirmed'),0)=0").bind(preview.id,JSON.stringify({confirmed:true,confirmedAt:now(),claimToken}));
    const assignments=preview.plans.map(p=>({id:p.id,status:'waiting',dueAt:p.dueAt,selected:false,schedulePreviewId:preview.id,updatedAt:now()}));
    const assign=env.DB.prepare("INSERT INTO overrides(kind,id,data) SELECT 'items',json_extract(value,'$.id'),json_remove(value,'$.id') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM overrides WHERE kind='settings' AND id=? AND json_extract(data,'$.claimToken')=?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data)").bind(JSON.stringify(assignments),preview.id,claimToken);
    const completed=await env.DB.batch([claimed,assign]);
    if(completed[0].meta?.changes!==1) fail('預覽已被確認',409);
    return {queued:preview.plans.length,status:'waiting',message:'已加入平台待上傳佇列；尚未宣稱 Buffer 已排程'};
    } finally {await env.DB.prepare("DELETE FROM overrides WHERE kind='settings' AND id='ui:queue-lease' AND json_extract(data,'$.until')=?").bind(scheduleLease).run();}
  }
  if(name==='withdraw') {
    writes(env); const selected=await Promise.all(ids(body).map(id=>get(env,'items',id)));
    for(const item of selected) { if(!owned(item)) fail('原排程器擁有此項目，請到原排程器撤回',409); if(!['waiting','scheduled'].includes(item.status)) fail('只可撤回待上傳或已排程項目',409); }
    const results=[];
    for(const item of selected) {
      if(item.status==='scheduled'&&!item.bufferPostId) fail('缺少 Buffer 編號，請先同步核對',409);
      if(item.bufferPostId) {
        const account=await get(env,'accounts',item.accountId);
        const current=(await buffer(env,POST,{id:item.bufferPostId},account)).post;
        if(!current||current.status!=='scheduled'||current.channelId!==account.channelId||current.text!==item.text) fail('Buffer 狀態已變更，請同步核對後撤回',409);
        const res=await buffer(env,DELETE,{id:item.bufferPostId},account);
        if(res.deletePost?.__typename!=='DeletePostSuccess'||res.deletePost.id!==item.bufferPostId) fail('Buffer 未確認撤回，保留原狀態',502);
        const verified=(await buffer(env,POST,{id:item.bufferPostId},account)).post;
        if(verified) fail('Buffer 仍有此貼文，保留原狀態並請同步核對',409);
      }
      results.push(await patch(env,'items',item.id,{status:'held',dueAt:null,bufferPostId:null,publishedId:null,approvedAt:null}));
    }
    return {items:results,withdrawn:results.length};
  }
  if(name==='sync') {
    const items=await readCollection(env,'items'); const updated=[]; const errors=[];
    const accounts=await readCollection(env,'accounts');
    for(const item of items) {
      let postId=item.bufferPostId || item.publishedId;
      if(!postId&&item.status!=='unknown'&&item.status!=='dispatching') continue;
      try {
        if(!postId) {
          const account=accounts.find(a=>a.id===item.accountId);
          const remote=await remoteQueue(env,account);
          const matches=remote.filter(p=>p.text===item.text&&p.dueAt&&item.dueAt&&stamp(p.dueAt)===stamp(item.dueAt));
          if(matches.length!==1) { errors.push({id:item.id,message:'無法唯一確認上傳結果，保留待核對狀態'}); continue; }
          postId=matches[0].id;
        }
        const account=accounts.find(a=>a.id===item.accountId);
        const data=await buffer(env,POST,{id:postId},account); const post=data.post;
        if(!post) { errors.push({id:item.id,message:'Buffer 找不到此貼文；原狀態已保留'}); continue; }
        if(account?.channelId && post.channelId!==account.channelId) { errors.push({id:item.id,message:'Buffer channel 不符；原狀態已保留'}); continue; }
        if(post.text!==item.text&&post.status!=='sent'&&!(item.pendingText===post.text&&post.dueAt&&item.pendingEditDueAt&&stamp(post.dueAt)===stamp(item.pendingEditDueAt))) { errors.push({id:item.id,message:'Buffer 正文與庫存不同；原狀態已保留'}); continue; }
        if(item.pendingText&&post.text!==item.pendingText&&post.status!=='sent') { errors.push({id:item.id,message:'Buffer 尚未顯示預期修改，保留待核對狀態'}); continue; }
        const status={sent:'sent',scheduled:'scheduled',sending:'sending',error:'failed',draft:'review'}[post.status];
        if(!status) { errors.push({id:item.id,message:'Buffer 狀態未識別；原狀態已保留'}); continue; }
        updated.push(await patch(env,'items',item.id,{status,text:post.text,pendingText:null,pendingEditDueAt:null,pendingRulePreview:null,bufferPostId:postId,dueAt:post.dueAt||null,sentAt:post.sentAt||null,url:post.externalLink||item.url||null,error:post.error?.message||null,bufferSyncedAt:now()}));
      } catch(error) { errors.push({id:item.id,message:error.message}); }
    }
    return {updated:updated.length,items:updated,errors,verifiedAt:now()};
  }
  if(name==='account-rules-save') {
    const account=await get(env,'accounts',body.id);const version=account.rulesVersion||1;
    if(body.version!==version) fail('規則已更新，請重新載入',409);
    if(!Array.isArray(body.rules)||body.rules.length>20||body.rules.some(r=>!r||typeof r.find!=='string'||!r.find||r.find.length>1000||typeof r.replace!=='string'||r.replace.length>1000)) fail('請填寫有效替換規則');
    const saved=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('accounts',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data,excluded.data) WHERE COALESCE(json_extract(overrides.data,'$.rulesVersion'),?)=?").bind(account.id,JSON.stringify({rules:body.rules,rulesVersion:version+1,updatedAt:now()}),version,version).run();
    if(saved.meta?.changes!==1) fail('規則已更新，請重新載入',409);
    return {account:await get(env,'accounts',account.id),existingItemsChanged:false};
  }
  if(name==='run-now'||name==='retry') {
    const workflow=await get(env,'workflows',body.id);
    if(workflow.schedulerOwner!=='platform'||!workflow.enabled||workflow.paused) fail('請先接管並啟用流程',409);
    if(name==='run-now'&&(workflow.type||workflow.id)==='x-comments')return runComments(env,{workflowId:workflow.id});
    const account=await get(env,'accounts',workflow.accountId);
    const controlKey='ui:control:'+workflow.id,controlLease=new Date(Date.now()+60000).toISOString();
    const lock=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(overrides.data,'$.until') < ?").bind(controlKey,JSON.stringify({until:controlLease}),now()).run();
    if(lock.meta?.changes!==1) fail('流程正在提交執行，請稍後查看',409);
    try {
    const runs=(await readCollection(env,'runs')).filter(r=>r.workflowId===workflow.id);
    let previous;
    if(name==='retry') {
      previous=runs.find(r=>r.id===body.runId);
      if(!previous||previous.status!=='failed'||!['collect','draft'].includes(previous.type)) fail('只可重試明確失敗的收集或擬稿任務；待核對任務不可重試',409);
      if(runs.some(r=>r.retryOf===previous.id)) fail('此任務已重試，請查看新任務',409);
    }
    if(runs.some(r=>['waiting','running'].includes(r.status))) fail('此流程已有執行中的任務',409);
    const collect=account.role==='reader'||['draft-review','collect'].includes(workflow.type||workflow.id);
    if(collect) {
      const run=await insert(env,'runs',{workflowId:workflow.id,accountId:account.id,type:'collect',status:'waiting',at:now(),configVersion:workflow.configVersion||1,config:workflow.config||{},retryOf:previous?.id||null,message:'等待雲端收集原帖'});
      return {run,message:'已加入來源收集佇列'};
    }
    if(['buffer-hourly','buffer-other','x-comments'].includes(workflow.type||workflow.id)) fail('此流程沒有人工擬稿入口；排程請使用預覽確認',409);
    const items=(await readCollection(env,'items')).filter(i=>i.workflowId===workflow.id&&i.accountId===account.id&&(i.sourceText||i.parentText));
    const item=body.itemId?items.find(i=>i.id===body.itemId):items.sort((a,b)=>Date.parse(b.sourceAt||b.createdAt||0)-Date.parse(a.sourceAt||a.createdAt||0))[0];
    if(!item) fail('此流程尚未有來源，請先執行來源收集',409);
    return await ai(env,'/api/ai/draft',{itemId:item.id,retryOf:previous?.id});
    } finally {await env.DB.prepare("DELETE FROM overrides WHERE kind='settings' AND id=? AND json_extract(data,'$.until')=?").bind(controlKey,controlLease).run();}
  }
  fail('不支援的操作',400);
}
// Only opted-in, platform-owned posts may reach Buffer. Never send shareNow.
export async function processQueue(env) {
  if(env.ALLOW_BUFFER_WRITES!=='enabled') return {processed:0,reason:'platform-writes-disabled'};
  const leaseUntil=new Date(Date.now()+10*60000).toISOString();
  const lock=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('settings','ui:queue-lease',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(overrides.data,'$.until') < ?").bind(JSON.stringify({until:leaseUntil}),now()).run();
  if(lock.meta?.changes!==1) return {processed:0,reason:'queue-busy'};
  try {
  const [items,workflowRows,accountRows]=await Promise.all(['items','workflows','accounts'].map(k=>readCollection(env,k)));
  const workflows=new Map(workflowRows.map(w=>[w.id,w])); const accounts=new Map(accountRows.map(a=>[a.id,a]));
  const results=[]; const queues=new Map(); const hourlyTouched=new Set();
  // Reject source-ineligible stock before it can occupy an automatic queue slot.
  const sourceExclusions=[];
  for(const item of items){
    const workflow=workflows.get(item.workflowId),account=accounts.get(item.accountId);
    if(!owned(item)||!['ready','waiting'].includes(item.status)||item.kind&&item.kind!=='post'||item.bufferPostId||item.publishedId||item.id.startsWith('buffer:')||!publicationEnabled(workflow,account))continue;
    if(!await socialSourceAllowed(env,item,new Set(),{required:requiresSocialSource(item,workflow)})){
      const change={id:item.id,status:'excluded',reason:'交友原帖須有至少 600 views',error:null,dueAt:null,spreadScheduledAt:null};
      sourceExclusions.push(change);Object.assign(item,change);
    }
  }
  await patchMany(env,'items',sourceExclusions);
  const waitingInput=item=>item.status==='waiting'&&(!item.kind||item.kind==='post')&&item.dueAt&&!item.schedulePreviewId&&!item.bufferPostId&&!item.publishedId&&!item.id.startsWith('buffer:')&&(!isSpreadScheduled(item)||item.automaticSchedule===true&&stamp(item.dueAt)<=Date.now());
  const candidateAccounts=new Set();
  for(const item of items){
    const workflow=workflows.get(item.workflowId),account=accounts.get(item.accountId);
    if(!publicationEnabled(workflow,account)||!owned(item))continue;
    if((item.status==='waiting'&&item.dueAt)||readyForQueue(item,workflow,account))candidateAccounts.add(account.id);
  }
  // Rotate the bounded remote reads so new publishers also get queue time.
  const eligible=[...candidateAccounts].sort();
  const offset=Math.floor(Date.now()/300000)*2%Math.max(eligible.length,1);
  const queueErrors=[];
  for(const id of eligible.slice(offset).concat(eligible.slice(0,offset)).slice(0,2)){
    try { queues.set(id,await remoteQueue(env,accounts.get(id))); }
    catch(error){ queueErrors.push({accountId:id,message:error.message}); }
  }
  if(queueErrors.length&&!queues.size)throw Error(queueErrors.map(e=>e.accountId+' '+e.message).join(', '));
  // A missing receipt reserves only its future slot until Buffer shows a match or the time passes.
  const reservations=new Map();
  for(const [id,remote] of queues){
    const slots=new Set(items.filter(i=>i.accountId===id&&(!i.kind||i.kind==='post')&&['unknown','sending','dispatching'].includes(i.status)&&stamp(i.dueAt)>Date.now()
      &&!remote.some(p=>(i.bufferPostId&&p.id===i.bufferPostId)||(p.text===i.text&&stamp(p.dueAt)===stamp(i.dueAt)))).map(i=>stamp(i.dueAt)));
    reservations.set(id,slots);
  }
  const feedback=await readFeedbackState(env,items);
  const learned=feedbackSlotPlan(items,workflowRows,feedback.observations,{accounts:accountRows,queues});
  const learnedChanges=new Map(learned.patches.map(p=>[p.id,p]));
  const plannedItems=items.map(item=>({...item,...learnedChanges.get(item.id)}));
  const needsTiming=new Set();
  const allocationInput=plannedItems.map(item=>{
    if(!waitingInput(item)||!queues.has(item.accountId))return item;
    // A provider match may be awaiting reconciliation after an interrupted sync.
    if(queues.get(item.accountId).some(p=>p.text===item.text&&Date.parse(p.dueAt)===Date.parse(item.dueAt)))return item;
    const draft={...item,kind:'post',status:'ready'};
    if(!readyForQueue(draft,workflows.get(item.workflowId),accounts.get(item.accountId)))return item;
    needsTiming.add(item.id);
    return draft;
  });
  const assignments=readySlotPlan(allocationInput,workflowRows,accountRows,queues,{observations:feedback.observations});
  const changes=new Map();
  for(const p of [...learned.patches,...assignments])changes.set(p.id,{...changes.get(p.id),...p});
  await patchMany(env,'items',[...changes.values()]);
  await patchMany(env,'workflows',learned.workflows);
  for(const item of items)Object.assign(item,changes.get(item.id)||{});
  let attempted=0;const deferred=[];
  const refillBucket=bucket(Date.now());
  const processedItems=new Set();const blockedHourly=new Set();
  const shortCampaignAccounts=new Set(items.filter(item=>{
    const workflow=workflows.get(item.workflowId);
    if((workflow?.type||item.workflowId)!=='social30'||!publicationEnabled(workflow,accounts.get(item.accountId)))return false;
    return item.status==='waiting'||(['scheduled','sending','dispatching','unknown'].includes(item.status)&&stamp(item.dueAt)>Date.now());
  }).map(item=>item.accountId));
  const promoReservedAccounts=new Set(workflowRows.filter(w=>(w.type||w.id)==='promo'&&publicationEnabled(w,accounts.get(w.accountId))).map(w=>w.accountId));
  const articleReservedAccounts=new Set(workflowRows.filter(w=>(w.type||w.id)==='promo-article'&&publicationEnabled(w,accounts.get(w.accountId))).map(w=>w.accountId));
  for(const item of items.filter(v=>owned(v)&&!['reply','comment'].includes(v.kind)&&v.status==='waiting'&&v.dueAt).sort((a,b)=>stamp(a.dueAt)-stamp(b.dueAt))) {
    if(needsTiming.has(item.id)&&!isSpreadScheduled(item))continue;
    const workflow=workflows.get(item.workflowId);
    if(!workflow) continue;
    if(workflow.schedulerOwner!=='platform'||!workflow.enabled||workflow.paused) continue;
    if(hourly(workflow)&&(workflow.lastRefillBucket??(workflow.lastRefillAt?bucket(stamp(workflow.lastRefillAt)):-Infinity))>=refillBucket) continue;

    const account=accounts.get(item.accountId);
    if(!publicationEnabled(workflow,account)) continue;
    if(!queues.has(account.id))continue;
    if(hourly(workflow)) hourlyTouched.add(workflow.id);
    const remote=queues.get(account.id);
    const limit=Number.isInteger(account.queueLimit)&&account.queueLimit>0?account.queueLimit:10;
    // Recover a known receipt even when the queue is full.
    const matches=remote.filter(p=>p.text===item.text&&p.dueAt&&stamp(p.dueAt)===stamp(item.dueAt));
    if(matches.length===1) { const p=matches[0]; deferred.push({id:item.id,bufferPostId:p.id,status:({sent:'sent',scheduled:'scheduled',sending:'sending',error:'failed'})[p.status]||'unknown',sentAt:p.sentAt||null,url:p.externalLink||null}); continue; }
    if(matches.length>1) { deferred.push({id:item.id,status:'unknown',error:'Buffer 存在多筆相同內容與時段，需要人工核對'}); continue; }
    if(stamp(item.dueAt)<=Date.now()) { deferred.push({id:item.id,status:'failed',error:'已錯過原定時段；請重新預覽排程'}); continue; }
    const reserved=reservations.get(account.id);
    if(reserved.has(stamp(item.dueAt)))continue;
    const count=remote.filter(p=>['scheduled','sending'].includes(p.status)).length+reserved.size;
    if(count>=limit)continue;
    const reserve=hourly(workflow)?Math.min(limit-1,(shortCampaignAccounts.has(item.accountId)?2:0)+(promoReservedAccounts.has(item.accountId)?5:0)+(articleReservedAccounts.has(item.accountId)?1:0)):0;
    if(count>=limit-reserve)continue;
    if(remote.some(p=>['scheduled','sending'].includes(p.status)&&p.dueAt&&Math.abs(stamp(p.dueAt)-stamp(item.dueAt))<60000)) { deferred.push({id:item.id,status:'failed',error:'Buffer 原時段已有其他貼文，請重新預覽'}); continue; }
    if(attempted>=5) break;
    attempted++;
    try {contentPolicy(item,workflow);}catch(error){deferred.push({id:item.id,status:'failed',error:error.message});processedItems.add(item.id);continue;}
    // Atomic lease: overlapping cron invocations cannot create the same post twice.
    const lease=await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('items',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(overrides.data, excluded.data) WHERE json_extract(overrides.data,'$.status')='waiting'").bind(item.id,JSON.stringify({status:'dispatching',dispatchAt:now()})).run();
    if(lease.meta?.changes!==1) continue;
    processedItems.add(item.id);
    let receipt;
    try {
      const data=await buffer(env,CREATE,{channelId:account.channelId,text:validText(item.text),schedulingType:'automatic',mode:'customScheduled',dueAt:item.dueAt},account);
      const result=data.createPost;
      if(result?.__typename!=='PostActionSuccess'||!result.post?.id) { await patch(env,'items',item.id,{status:'failed',error:result?.message||'Buffer 未接受排程'}); continue; }
      const post=result.post;
      receipt=post;remote.push(post);
      if(post.status!=='scheduled'||stamp(post.dueAt)!==stamp(item.dueAt)||post.text!==item.text) { blockedHourly.add(workflow.id); await patch(env,'items',item.id,{status:'unknown',bufferPostId:post.id,error:'Buffer 回傳與原定內容或時間不同，需要人工核對'}); continue; }
      await patch(env,'items',item.id,{status:'scheduled',bufferPostId:post.id,dueAt:post.dueAt,error:null}); results.push(item.id);
      await log(env,item.workflowId,'success','Buffer 已確認排程');
    } catch(error) { blockedHourly.add(workflow.id);if(!receipt)reserved.add(stamp(item.dueAt)); await patch(env,'items',item.id,{status:'unknown',error:'上傳結果未能確認；請先核對 Buffer，勿直接重試'}); await log(env,item.workflowId,'unknown','Buffer 上傳結果未能確認'); }
  }
  await patchMany(env,'items',deferred);
  const completions=[];
  for(const id of hourlyTouched) {
    const workflow=workflows.get(id),account=accounts.get(workflow.accountId)||accounts.get(items.find(i=>i.workflowId===id)?.accountId);
    const remote=queues.get(account?.id)||[];const limit=account?.queueLimit||10;
    const target=limit-(shortCampaignAccounts.has(account?.id)?Math.min(2,limit):0);
    const remaining=items.some(i=>i.workflowId===id&&owned(i)&&i.status==='waiting'&&i.dueAt&&stamp(i.dueAt)>Date.now()&&!processedItems.has(i.id)&&!deferred.some(d=>d.id===i.id));
    const full=remote.filter(p=>['scheduled','sending'].includes(p.status)).length>=target;
    // Social drafts finish asynchronously. Keep this refill open until Buffer is full.
    const exhausted=!remaining&&workflow.config?.sourceLibrary!=='social';
    if(!blockedHourly.has(id)&&((full&&target===limit)||exhausted)) completions.push({id,lastRefillAt:new Date(Date.now()).toISOString(),lastRefillBucket:refillBucket});
  }
  await patchMany(env,'workflows',completions);
  return {processed:results.length,ids:results,...(queueErrors.length?{queueErrors}:{})};
  } finally { await env.DB.prepare("DELETE FROM overrides WHERE kind='settings' AND id='ui:queue-lease' AND json_extract(data,'$.until')=?").bind(leaseUntil).run(); }
}
