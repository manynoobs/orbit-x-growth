// Called only after worker owner/runner authentication. No credentials leave CODEX_HOME.
import {randomKey} from './auth.js';
const name='codex_device';
const ttl=10*60*1000;
const fail=(m,s=400)=>{throw Object.assign(new Error(m),{status:s})};
const trusted=u=>{try{const x=new URL(u);return x.protocol==='https:'&&['auth.openai.com'].includes(x.hostname)&&!x.username&&!x.password&&x.port==='';}catch{return false;}};
async function key(env){
 if(!env.AI_SEAL)fail('尚未設定連接服務',503);
 return crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',new TextEncoder().encode('device\0'+env.AI_SEAL)),'AES-GCM',false,['encrypt','decrypt']);
}
async function seal(env,data){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const bytes=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},await key(env),new TextEncoder().encode(JSON.stringify(data))));
 return {iv:btoa(String.fromCharCode(...iv)),data:btoa(String.fromCharCode(...bytes))};
}
async function open(env,s){
 const bytes=v=>Uint8Array.from(atob(v),c=>c.charCodeAt(0));
 return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(s.iv)},await key(env),bytes(s.data))));
}
async function read(env){const r=await env.DB.prepare('SELECT value FROM private_settings WHERE name=?').bind(name).first();return r?JSON.parse(r.value):{state:'idle'};}
async function visible(env,r){
 if(r.expiresAt!=null&&r.expiresAt<=Date.now()&&['waiting','starting','pending'].includes(r.state)){
  const expired={state:'expired',expiresAt:r.expiresAt};
  await env.DB.prepare('UPDATE private_settings SET value=? WHERE name=? AND value=?').bind(JSON.stringify(expired),name,JSON.stringify(r)).run();
  return expired;
 }
 const result={state:r.state,...(r.expiresAt?{expiresAt:r.expiresAt}:{})};
 if(r.state==='pending'&&r.secret)Object.assign(result,await open(env,r.secret));
 return result;
}
export async function device(env,path,body={}){
 if(path==='/api/device/status')return visible(env,await read(env));
 if(path==='/api/device/start'){
  await key(env);
  const r={state:'waiting',expiresAt:Date.now()+ttl};
  await env.DB.prepare("INSERT INTO private_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE json_extract(private_settings.value,'$.state') IN ('failed','expired','idle') OR (json_extract(private_settings.value,'$.state')!='connected' AND json_extract(private_settings.value,'$.expiresAt')<=?)").bind(name,JSON.stringify(r),Date.now()).run();
  return visible(env,await read(env));
 }
 if(path==='/api/runner/device'){
  if(!body.claim){
   const claim=randomKey();
   const row=await env.DB.prepare("UPDATE private_settings SET value=json_set(value,'$.state','starting','$.claim',?) WHERE name=? AND json_extract(value,'$.state')='waiting' AND json_extract(value,'$.expiresAt')>? RETURNING value").bind(claim,name,Date.now()).first();
   return {job:row?{claim,expiresAt:JSON.parse(row.value).expiresAt}:null};
  }
  const old=await read(env);
  if(old.claim!==body.claim||!['starting','pending'].includes(old.state)||old.expiresAt<=Date.now())fail('連接已到期',409);
  let next;
  if(body.state==='pending'){
   if(!trusted(body.url)||!/^([A-Z0-9]{4,8}-){1,2}[A-Z0-9]{4,8}$/.test(body.code||''))fail('OpenAI 連接資料無效');
   next={...old,state:'pending',secret:await seal(env,{url:body.url,code:body.code})};
  }else if(['connected','failed'].includes(body.state))next={state:body.state,...(body.state==='failed'?{expiresAt:old.expiresAt}:{})};
  else fail('連接狀態無效');
  const updated=await env.DB.prepare('UPDATE private_settings SET value=? WHERE name=? AND value=?').bind(JSON.stringify(next),name,JSON.stringify(old)).run();
  if(updated.meta.changes!==1)fail('連接已換手',409);
  return {ok:true};
 }
 fail('不存在',404);
}
