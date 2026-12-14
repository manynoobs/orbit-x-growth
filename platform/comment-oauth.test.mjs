import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {commentOAuthStart,commentOAuthCallback,commentAccessToken,tokenBox} from './comment-oauth.js';
import {commentAction,commentStatus} from './comment-service.js';
const context={origin:'https://workspace.example',sessionId:'owner-session'};
const input={workflowId:'x-comments',clientId:'app-id',clientSecret:'private-app-secret',providerAuthorized:true,billingAuthorized:true};
function setup(t){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(q){let a=[];return {bind(...v){a=v;return this},async first(){return sql.prepare(q).get(...a)},async all(){return {results:sql.prepare(q).all(...a)}},async run(){return {meta:{changes:Number(sql.prepare(q).run(...a).changes)}}}}}};
 sql.prepare('INSERT INTO objects VALUES(?,?,?)').run('accounts','owner',JSON.stringify({id:'owner',handle:'main_publisher'}));
 sql.prepare('INSERT INTO objects VALUES(?,?,?)').run('workflows','x-comments',JSON.stringify({id:'x-comments',accountId:'owner'}));
 const env={DB,AI_SEAL:'fixture'},calls=[],original=globalThis.fetch;
 let count=0;
 globalThis.fetch=async(url,o)=>{calls.push({url,o});if(url.endsWith('/users/me'))return {ok:true,json:async()=>({data:{id:'42',username:'main_publisher'}})};count++;return {ok:true,json:async()=>({access_token:'access-'+count,refresh_token:'refresh-'+count,token_type:'bearer',expires_in:7200,scope:'tweet.read tweet.write users.read offline.access'})};};
 t.after(()=>{globalThis.fetch=original;sql.close();});
 const get=()=>JSON.parse(sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get().value);
 const put=c=>sql.prepare("UPDATE private_settings SET value=? WHERE name='x-comments:x-comments'").run(JSON.stringify(c));
 const start=async(body=input)=>{const result=await commentOAuthStart(env,body,context);const auth=new URL(result.authorizationUrl);return {auth,callback:result.redirectUri+'?'+new URLSearchParams({state:auth.searchParams.get('state'),code:'fixture-code'})};};
 return {env,sql,calls,get,put,start};
}
test('full PKCE callback, encrypted credentials, one use and refresh rotation',async t=>{
 const f=setup(t),{auth,callback}=await f.start();assert.equal(auth.origin,'https://x.com');assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
 await assert.rejects(commentOAuthCallback(f.env,callback,{...context,sessionId:'other'}));assert.equal(f.calls.length,0);
 assert.deepEqual(await commentOAuthCallback(f.env,callback,context),{workflowId:'x-comments',connected:true});
 const exchange=f.calls[0];assert.equal(exchange.url,'https://api.x.com/2/oauth2/token');assert.equal(exchange.o.headers.Authorization,'Basic '+btoa('app-id:private-app-secret'));
 const verifier=exchange.o.body.get('code_verifier'),digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier));assert.equal(auth.searchParams.get('code_challenge'),Buffer.from(digest).toString('base64url'));
 assert.equal((await commentStatus(f.env)).workflows[0].sendingAvailable,true);
 const raw=JSON.stringify(f.get());for(const value of ['access-1','refresh-1','private-app-secret'])assert(!raw.includes(value));
 await assert.rejects(commentOAuthCallback(f.env,callback,context));assert.equal(f.calls.length,2);
 let c=f.get();c.expiresAt=0;f.put(c);assert.equal(await commentAccessToken(f.env,'x-comments',c),'access-2');assert.equal(await tokenBox(f.env,f.get().refreshToken,'x-comments',true),'refresh-2');
 assert.equal(f.calls[2].o.body.get('refresh_token'),'refresh-1');assert.equal(await commentAccessToken(f.env,'x-comments',c),'access-2');assert.equal(f.calls.length,3);
});
test('cost, session, origin and wrong account gates prevent connection',async t=>{
 const f=setup(t);await assert.rejects(f.start({...input,billingAuthorized:false}));await assert.rejects(commentOAuthStart(f.env,input,{...context,sessionId:''}));await assert.rejects(commentOAuthStart(f.env,input,{...context,origin:'https://workspace.example/other'}));assert.equal(f.calls.length,0);
 const {callback}=await f.start();await assert.rejects(commentOAuthCallback(f.env,callback.replace('workspace.example','evil.example'),context));
 const upstream=globalThis.fetch;globalThis.fetch=async(u,o)=>u.endsWith('/users/me')?{ok:true,json:async()=>({data:{id:'42',username:'wrong'}})}:upstream(u,o);
 await assert.rejects(commentOAuthCallback(f.env,callback,context),/帳號/);assert.equal(f.sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get(),undefined);
});
test('refresh ambiguity persists fence and never repeats token; concurrent refresh sends once',async t=>{
 const f=setup(t),{callback}=await f.start({...input,clientSecret:''});await commentOAuthCallback(f.env,callback,context);assert.equal(f.calls[0].o.body.get('client_id'),'app-id');
 const c=f.get();c.expiresAt=0;f.put(c);let count=0;globalThis.fetch=async()=>{count++;await new Promise(r=>setTimeout(r,10));throw Error('private provider error');};
 const results=await Promise.allSettled([commentAccessToken(f.env,'x-comments',{...c}),commentAccessToken(f.env,'x-comments',{...c})]);assert(results.every(r=>r.status==='rejected'));assert.equal(count,1);assert.equal(f.get().refreshPending,true);
 await assert.rejects(commentAccessToken(f.env,'x-comments',c));assert.equal(count,1);
});
test('disconnect invalidates pending authorization and preserves stopped workflow',async t=>{
 const f=setup(t),{callback}=await f.start();await commentAction(f.env,{action:'comments-disconnect'});await assert.rejects(commentOAuthCallback(f.env,callback,context),/連線已變更/);assert.equal(f.sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get(),undefined);
});
test('reauthorization ignores obsolete approval references and cannot change verified user ID',async t=>{
 const f=setup(t);let s=await f.start({...input,aiApprovalReference:'obsolete-ignored'});await commentOAuthCallback(f.env,s.callback,context);
 assert.equal(f.get().aiApprovalReference,undefined);
 s=await f.start();await commentOAuthCallback(f.env,s.callback,context);assert.equal(f.get().aiApprovalReference,undefined);
 s=await f.start();const upstream=globalThis.fetch;globalThis.fetch=async(u,o)=>u.endsWith('/users/me')?{ok:true,json:async()=>({data:{id:'77',username:'main_publisher'}})}:upstream(u,o);
 await assert.rejects(commentOAuthCallback(f.env,s.callback,context),/帳號/);assert.equal(f.get().userId,'42');
});
test('refresh completion cannot resurrect a disconnected grant',async t=>{
 const f=setup(t),s=await f.start();await commentOAuthCallback(f.env,s.callback,context);const c=f.get();c.expiresAt=0;f.put(c);
 const upstream=globalThis.fetch;globalThis.fetch=async(u,o)=>{await commentAction(f.env,{action:'comments-disconnect'});return upstream(u,o);};
 await assert.rejects(commentAccessToken(f.env,'x-comments',c),/連線已變更/);assert.equal(f.sql.prepare("SELECT value FROM private_settings WHERE name='x-comments:x-comments'").get(),undefined);
});
