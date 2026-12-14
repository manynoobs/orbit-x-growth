const fail = (message, status) => { throw Object.assign(new Error(message), {status}); };
const normalize = handle => String(handle || '').replace(/^@/, '').toLowerCase();
const legacyHandle = env => normalize(env.LEGACY_BUFFER_ACCOUNT || 'main_publisher');
const identityQuery = 'query {account {id organizations {id}}}';

async function identity(key) {
  const res = await fetch('https://api.buffer.com', {
    method:'POST', headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({query:identityQuery}), signal:AbortSignal.timeout(20000)
  });
  if (!res.ok) fail('Buffer 未能核對這個帳號，請確認 API key 後重試。', 422);
  const data = await res.json(), account = data.data?.account;
  if (data.errors?.length || !account?.id || !account.organizations?.length) fail('這組金鑰未能讀取 Buffer 帳號及組織。',422);
  return {id:account.id, orgs:account.organizations.map(o=>o.id)};
}
const to64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const from64 = value => Uint8Array.from(atob(value),char=>char.charCodeAt(0));
async function storageKey(env) {
  if (!env.AI_SEAL) fail('工作區金鑰儲存尚未設定。',503);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('buffer-links:v1:'+env.AI_SEAL));
  return crypto.subtle.importKey('raw',digest,'AES-GCM',false,['encrypt','decrypt']);
}
async function seal(env,key,id) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(id)},await storageKey(env),new TextEncoder().encode(key));
  return to64(iv)+'.'+to64(encrypted);
}
async function unseal(env,secret,id) {
  const [iv,cipher]=secret.split('.');
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(iv),additionalData:new TextEncoder().encode(id)},await storageKey(env),from64(cipher)));
}
export async function scopedBuffer(env,account) {
  const discovery=typeof account==='string';
  const handle=normalize(account?.handle||account?.id);
  const id=discovery?account:account?.bufferConnectionId||(handle===legacyHandle(env)?'legacy':null);
  if (!id) fail('這個 X 帳號尚未綁定自己的 Buffer 帳號。',409);
  if (id==='legacy') {
    if (!discovery && handle!==legacyHandle(env)) fail('此 Buffer 帳號已綁定 @'+legacyHandle(env)+'。',409);
    if (!env.BUFFER_API_KEY) fail('原有 Buffer 連線缺少金鑰。',503);
    return {...env,BUFFER_API_KEY:env.BUFFER_API_KEY};
  }
  const row=await env.DB.prepare('SELECT sealed_key,organizations FROM buffer_links WHERE id=?').bind(id).first();
  if (!row?.sealed_key) fail('找不到這個帳號的 Buffer 連線。',409);
  if (!discovery && account.organizationId && !JSON.parse(row.organizations).includes(account.organizationId)) fail('Buffer 連線與所選組織不符。',409);
  if (row.sealed_key.startsWith('env:')) {
    const secretName=row.sealed_key.slice(4);
    if (!env[secretName]) fail('這個 Buffer 連線缺少雲端密鑰。',503);
    return {...env,BUFFER_API_KEY:env[secretName]};
  }
  return {...env,BUFFER_API_KEY:await unseal(env,row.sealed_key,id)};
}
export async function listBufferLinks(env) {
  const rows=(await env.DB.prepare('SELECT id,name,organizations FROM buffer_links ORDER BY name').all()).results;
  const accounts=(await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='accounts'").all()).results.map(r=>JSON.parse(r.data));
  const links=rows.map(r=>({id:r.id,name:r.name,organizations:JSON.parse(r.organizations)}));
  if (env.BUFFER_API_KEY && !links.some(l=>l.id==='legacy')) links.unshift({id:'legacy',name:'@'+legacyHandle(env)+' 的 Buffer',organizations:[]});
  return links.map(link=>{
    const account=accounts.find(a=>a.role!=='reader'&&(a.bufferConnectionId===link.id||(link.id==='legacy'&&normalize(a.handle)===legacyHandle(env))));
    return {...link,accountId:account?.id||null,handle:account?.handle||null,organizationId:account?.organizationId||link.organizations[0]||null};
  });
}
export async function addBufferLink(env,body) {
  const key=typeof body.key==='string'?body.key.trim():'';
  const name=typeof body.name==='string'?body.name.trim():'';
  if (!name || name.length>80 || key.length<12 || key.length>4096) fail('請填寫連線名稱與有效的 Buffer API key。',400);
  const candidate=await identity(key);
  if (env.BUFFER_API_KEY && !await env.DB.prepare("SELECT id FROM buffer_links WHERE id='legacy'").first()) {
    const legacy=await identity(env.BUFFER_API_KEY);
    await env.DB.prepare("INSERT OR IGNORE INTO buffer_links VALUES('legacy',?,?,?,NULL)").bind(legacy.id,'@'+legacyHandle(env)+' 的 Buffer',JSON.stringify(legacy.orgs)).run();
  }
  const id=crypto.randomUUID(), cipher=await seal(env,key,id);
  const added=await env.DB.prepare('INSERT OR IGNORE INTO buffer_links VALUES(?,?,?,?,?)').bind(id,candidate.id,name,JSON.stringify(candidate.orgs),cipher).run();
  if (!added.meta.changes) fail('這個 Buffer 帳號已經連接。請選用已有連線。',409);
  await env.DB.prepare("DELETE FROM objects WHERE kind='settings' AND id='live-channels'").run();
  return {id,name,message:'已核對 Buffer 帳號，請選擇它的 X 頻道。'};
}
