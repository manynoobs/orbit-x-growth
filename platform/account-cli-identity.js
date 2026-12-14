import {readCollection} from './ops.js';
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
const handle=value=>typeof value==='string'?value.replace(/^@/,'').toLowerCase():'';
export async function recordAccountCliIdentity(env,body={}) {
 const expectedHandle=handle(body.expectedHandle);
 if(!/^[a-z0-9_]{1,15}$/.test(expectedHandle)||expectedHandle==='legacy_reader'||!['verified','unavailable','mismatch'].includes(body.status))fail('CLI 帳號核對結果無效');
 const accounts=(await readCollection(env,'accounts')).filter(a=>handle(a.handle)===expectedHandle);
 if(accounts.length===1&&accounts[0].role==='reader')fail('Reader 不可用作發送帳號');
 if(accounts.length!==1)fail('找不到唯一的現有帳號',409);
 const username=typeof body.username==='string'&&/^@?[A-Za-z0-9_]{1,15}$/.test(body.username)?body.username.replace(/^@/,''):null;
 const userId=typeof body.userId==='string'&&/^[1-9][0-9]{0,19}$/.test(body.userId)?body.userId:Number.isSafeInteger(body.userId)&&body.userId>0?String(body.userId):null;
 let status=body.status;
 if(username&&handle(username)!==expectedHandle)status='mismatch';
 else if(status==='verified'&&(!username||!userId))status='unavailable';
 const cliIdentity={expectedHandle,status,username,userId,checkedAt:new Date().toISOString()};
 await env.DB.prepare("INSERT INTO overrides(kind,id,data) VALUES('accounts',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=json_set(overrides.data,'$.cliIdentity',json_extract(excluded.data,'$.cliIdentity'))").bind(accounts[0].id,JSON.stringify({cliIdentity})).run();
 return {ok:true,accountId:accounts[0].id,cliIdentity};
}
