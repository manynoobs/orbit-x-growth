// https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};
const norm=v=>String(v||'').replace(/^@/,'').toLowerCase();
const scopes='tweet.read tweet.write users.read offline.access';
const name=id=>'x-comments:'+id;
const random=()=>btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
export async function tokenBox(env,value,id,decode=false){
 if(!env.AI_SEAL)fail('工作區尚未設定金鑰儲存',503);
 const encoder=new TextEncoder(),key=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',encoder.encode('x-comments:'+env.AI_SEAL)),'AES-GCM',false,['encrypt','decrypt']),additionalData=encoder.encode(id);
 if(decode){const [iv,data]=value.split('.').map(v=>Uint8Array.from(atob(v),c=>c.charCodeAt(0)));return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData},key,data));}
 const iv=crypto.getRandomValues(new Uint8Array(12)),data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},key,encoder.encode(value));
 return btoa(String.fromCharCode(...iv))+'.'+btoa(String.fromCharCode(...new Uint8Array(data)));
}
async function read(env,key){return (await env.DB.prepare('SELECT value FROM private_settings WHERE name=?').bind(key).first())?.value;}
async function object(env,kind,id){const r=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind=? AND o.id=?").bind(kind,id).first();return r&&JSON.parse(r.data);}
async function target(env,id){const w=await object(env,'workflows',id),a=w&&await object(env,'accounts',w.accountId);if(!w||!((w.type||w.id)==='x-comments'||w.templateId==='x-comments')||!a||a.role==='reader')fail('找不到留言發送帳號');return a;}
function callback(origin){const url=new URL(origin);if(url.origin!==origin||url.protocol!=='https:')fail('OAuth 需要工作台的 HTTPS 網址');return origin+'/api/comments/oauth/callback';}
async function exchange(env,c,id,params){
 const headers={'Content-Type':'application/x-www-form-urlencoded'};
 if(c.clientSecret)headers.Authorization='Basic '+btoa(encodeURIComponent(c.clientId)+':'+encodeURIComponent(await tokenBox(env,c.clientSecret,id,true)));
 else params.client_id=c.clientId;
 let response;try{response=await fetch('https://api.x.com/2/oauth2/token',{method:'POST',headers,body:new URLSearchParams(params),signal:AbortSignal.timeout(20000)});}catch{fail('X 授權結果不明，請重新連接');}
 if(!response.ok)fail('X 授權失敗，請重新連接');
 let t;try{t=await response.json();}catch{fail('X 授權回應無效，請重新連接');}
 if(!t.access_token||!t.refresh_token||!Number.isFinite(t.expires_in)||t.expires_in<=0||String(t.token_type).toLowerCase()!=='bearer'||(t.scope&&scopes.split(' ').some(s=>!t.scope.split(' ').includes(s))))fail('X 未授予完整離線授權，請重新連接');
 return {token:await tokenBox(env,t.access_token,id),refreshToken:await tokenBox(env,t.refresh_token,id),expiresAt:Date.now()+t.expires_in*1000};
}
export async function commentOAuthStart(env,body,{origin,sessionId}){
 if(!sessionId)fail('請重新登入',401);
 if(body.providerAuthorized!==true||body.billingAuthorized!==true)fail('請明確授權 X API 存取及其費用',400);
 if(typeof body.clientId!=='string'||!body.clientId.trim()||body.clientId.length>512||body.clientSecret&& (typeof body.clientSecret!=='string'||body.clientSecret.length>4096))fail('請填寫 X Developer App Client ID',400);
 const id=body.workflowId||'x-comments',account=await target(env,id),redirectUri=callback(origin),state=random(),verifier=random();
 await env.DB.prepare('INSERT OR IGNORE INTO private_settings(name,value) VALUES(?,?)').bind('x-oauth-fence:'+id,random()).run();
 const fence=await read(env,'x-oauth-fence:'+id),prior=await read(env,name(id));
 const c={fence,workflowId:id,sessionId,redirectUri,accountId:account.id,handle:norm(account.handle||account.id),expected:prior??null,clientId:body.clientId.trim(),clientSecret:body.clientSecret?await tokenBox(env,body.clientSecret,id):null,providerAuthorized:true,billingAuthorized:true,verifier,expiresAt:Date.now()+600000};
 await env.DB.prepare('INSERT INTO private_settings(name,value) VALUES(?,?)').bind('x-oauth:'+state,await tokenBox(env,JSON.stringify(c),state)).run();
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)),challenge=btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
 return {redirectUri,authorizationUrl:'https://x.com/i/oauth2/authorize?'+new URLSearchParams({response_type:'code',client_id:c.clientId,redirect_uri:redirectUri,scope:scopes,state,code_challenge:challenge,code_challenge_method:'S256'})};
}
export async function commentOAuthCallback(env,url,{origin,sessionId}){
 url=new URL(url);if(url.origin+url.pathname!==callback(origin))fail('OAuth callback 網址不符');
 const state=url.searchParams.get('state');if(!state||!/^[\w-]{43}$/.test(state))fail('授權已過期，請重新連接');
 const raw=await read(env,'x-oauth:'+state);if(!raw)fail('授權已使用或過期');
 const c=JSON.parse(await tokenBox(env,raw,state,true));
 if(!sessionId||c.sessionId!==sessionId||c.redirectUri!==callback(origin)||c.expiresAt<Date.now())fail('授權已過期或登入工作階段不符');
 const consumed=await env.DB.prepare('DELETE FROM private_settings WHERE name=? AND value=?').bind('x-oauth:'+state,raw).run();if(consumed.meta?.changes!==1)fail('授權已使用');
 if(url.searchParams.has('error')||!url.searchParams.get('code'))fail('X 授權已取消');
 const id=c.workflowId,account=await target(env,id);if(account.id!==c.accountId||norm(account.handle||account.id)!==c.handle)fail('留言帳號已變更');
 const tokens=await exchange(env,c,id,{grant_type:'authorization_code',code:url.searchParams.get('code'),redirect_uri:c.redirectUri,code_verifier:c.verifier});
 let me;try{const r=await fetch('https://api.x.com/2/users/me',{headers:{Authorization:'Bearer '+await tokenBox(env,tokens.token,id,true)},signal:AbortSignal.timeout(20000)});if(!r.ok)throw Error();me=(await r.json()).data;}catch{fail('未能核對 X 帳號');}
 const expected=c.expected&&JSON.parse(c.expected);
 if(!/^\d+$/.test(me?.id||'')||norm(me.username)!==c.handle||expected?.userId&&expected.userId!==me.id)fail('X 授權帳號與留言流程不符');
 const connected={...tokens,userId:me.id,handle:c.handle,clientId:c.clientId,clientSecret:c.clientSecret,providerAuthorized:true,billingAuthorized:true,authMode:'oauth2',connectedAt:new Date().toISOString()};
 const result=c.expected===null?await env.DB.prepare('INSERT OR IGNORE INTO private_settings(name,value) SELECT ?,? WHERE EXISTS (SELECT 1 FROM private_settings WHERE name=? AND value=?)').bind(name(id),JSON.stringify(connected),'x-oauth-fence:'+id,c.fence).run():await env.DB.prepare('UPDATE private_settings SET value=? WHERE name=? AND value=? AND EXISTS (SELECT 1 FROM private_settings WHERE name=? AND value=?)').bind(JSON.stringify(connected),name(id),c.expected,'x-oauth-fence:'+id,c.fence).run();
 if(result.meta?.changes!==1)fail('連線已變更，請重新連接');
 await env.DB.prepare("INSERT INTO objects(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind('x-cursor:'+id,JSON.stringify({id:'x-cursor:'+id,startAt:new Date().toISOString(),generation:crypto.randomUUID(),sinceId:null})).run();
 return {workflowId:id,connected:true};
}
export async function commentAccessToken(env,id,c){
 if(c.authMode!=='oauth2')return tokenBox(env,c.token,id,true);
 // Persist an in-flight marker before touching a rotating refresh token. A crash
 // or ambiguous response requires reconnect, never replaying the old credential.
 const raw=await read(env,name(id));if(!raw)fail('X 已中斷連線');
 const latest=JSON.parse(raw);if(latest.refreshPending)fail('X 更新結果待確認，請重新連接');
 if(latest.expiresAt>Date.now()+60000){Object.assign(c,latest);return tokenBox(env,latest.token,id,true);}
 const marked=JSON.stringify({...latest,refreshPending:true});
 const lock=await env.DB.prepare('UPDATE private_settings SET value=? WHERE name=? AND value=?').bind(marked,name(id),raw).run();if(lock.meta?.changes!==1)fail('X 連線正在更新');
 const tokens=await exchange(env,latest,id,{grant_type:'refresh_token',refresh_token:await tokenBox(env,latest.refreshToken,id,true)});
 const next={...latest,...tokens};
 const saved=await env.DB.prepare('UPDATE private_settings SET value=? WHERE name=? AND value=?').bind(JSON.stringify(next),name(id),marked).run();if(saved.meta?.changes!==1)fail('X 連線已變更');
 Object.assign(c,next);return tokenBox(env,next.token,id,true);
}
