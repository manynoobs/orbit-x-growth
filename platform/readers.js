import {readCollection} from './ops.js';
import {hash} from './auth.js';
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
export const desktopUrl='https://solid-space-parakeet-wv57pwgp5w94355qg-6080.app.github.dev';
const handleOf=v=>typeof v==='string'?v.replace(/^@/,'').toLowerCase():'';
const valid=h=>/^[a-z0-9_]{1,15}$/.test(h)&&h!=='main_publisher';
export async function listReaders(env){
 const rows=await env.DB.prepare("SELECT data FROM objects WHERE kind='reader_profiles'").all();
 return rows.results.map(r=>JSON.parse(r.data));
}
async function save(env,row){await env.DB.prepare("INSERT INTO objects VALUES('reader_profiles',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(row.accountId,JSON.stringify(row)).run();return row;}
export async function registerReader(env,body){
 const accounts=await readCollection(env,'accounts'),account=accounts.find(a=>a.id===body.accountId);
 const handle=handleOf(account?.handle);
 if(account?.role!=='reader'||!valid(handle))fail('請先新增有效的唯讀帳號');
 if(accounts.some(a=>a.role!=='reader'&&handleOf(a.handle)===handle))fail('發布帳號不可用作 reader',409);
 const rows=await listReaders(env),previous=rows.find(r=>r.accountId===account.id);
 if(rows.some(r=>r.accountId!==account.id&&r.handle===handle))fail('此 reader 已登記，請使用原有帳號重新連接',409);
 if(previous?.handle===handle&&previous.status!=='removed')return {reader:previous,desktopUrl};
 const row={accountId:account.id,handle,linuxUser:handle==='legacy_reader'?'xreader':'xr_'+(await hash(handle)).slice(0,16),status:'pending',actualHandle:null,verifiedAt:null,registeredAt:new Date().toISOString()};
 return {reader:await save(env,row),desktopUrl};
}
export async function readers(env,path,body={}){
 if(path==='/api/readers')return {readers:await listReaders(env),desktopUrl};
 if(path==='/api/readers/register')return registerReader(env,body);
 if(path==='/api/readers/remove'){
  const row=(await listReaders(env)).find(r=>r.accountId===body.accountId);
  if(!row)fail('找不到 reader',404);
  return {reader:await save(env,{...row,status:'removed',actualHandle:null,verifiedAt:null})};
 }
 fail('不存在',404);
}
export async function readerRunner(env,path,body={}){
 if(path==='/api/runner/readers'){
  const accounts=await readCollection(env,'accounts');
  return {readers:(await listReaders(env)).map(row=>{
   const account=accounts.find(a=>a.id===row.accountId);
   const allowed=account?.role==='reader'&&handleOf(account.handle)===row.handle&&!accounts.some(a=>a.role!=='reader'&&handleOf(a.handle)===row.handle);
   return allowed?row:{...row,status:'removed',actualHandle:null,verifiedAt:null};
  })};
 }
 if(path==='/api/runner/readers/remove')return readers(env,'/api/readers/remove',body);
 if(path==='/api/runner/readers/verify'){
  const row=(await listReaders(env)).find(r=>r.accountId===body.accountId);
  const account=(await readCollection(env,'accounts')).find(a=>a.id===body.accountId);
  if(!row||row.status==='removed'||account?.role!=='reader'||handleOf(account.handle)!==row.handle)fail('Reader 登記已變更',409);
  const actualHandle=handleOf(body.actualHandle);
  if(actualHandle!==row.handle)fail('登入帳號與 reader 登記不符',409);
  return {reader:await save(env,{...row,status:'verified',actualHandle,verifiedAt:new Date().toISOString()})};
 }
 fail('不存在',404);
}
