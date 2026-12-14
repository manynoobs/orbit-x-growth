const cookieName = '__Host-xops';
const hex = b => [...new Uint8Array(b)].map(n=>n.toString(16).padStart(2,'0')).join('');
export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async s => hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)));
const passwordHash = async (text,salt) => {
  const key = await crypto.subtle.importKey('raw',new TextEncoder().encode(text),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',salt:new TextEncoder().encode(salt),iterations:100000,hash:'SHA-256'},key,256));
};
const clock = () => Math.floor(Date.now()/1000);
const token = req => (req.headers.get('Cookie')||'').match(/(?:^|; )__Host-xops=([a-f0-9]{64})(?:;|$)/)?.[1];
export const sessionIdentity=req=>hash(token(req)||'');
export async function authenticated(req,env){
  const t=token(req);
  return !!t && !!await env.DB.prepare('SELECT 1 FROM sessions WHERE token_hash=? AND expires>?').bind(await hash(t),clock()).first();
}
// A same-origin HTML form needs its Origin on navigation POST. The browser
// strips it under "no-referrer"; cross-origin destinations still get no referrer.
const headers={'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store','X-Frame-Options':'DENY','Referrer-Policy':'same-origin'};
function page(form,message=''){
  return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>X 營運台 · 登入</title><style>*{box-sizing:border-box}body{background:#eff2f6;color:#142538;font:16px/1.55 -apple-system,BlinkMacSystemFont,sans-serif;margin:0;min-height:100svh;display:grid;place-items:center}main{background:white;width:min(92vw,405px);padding:40px 32px;border:1px solid #dce1e7;border-radius:20px}h1{font-size:29px;letter-spacing:-1px;margin:6px 0 22px}label,input,button{display:block;width:100%}input,button{font:inherit;border-radius:10px;padding:10px 14px;margin:8px 0 20px}input{border:1px solid #9faab8}button{border:0;background:#1b3e67;color:white;cursor:pointer;font-weight:600}small{color:#536578}p{color:#9d351d}</style><main><small>私人工作區</small><h1>X 營運台</h1>${message?`<p role="alert">${message}</p>`:''}${form}</main></html>`,{headers});
}
export async function login(req,env){
  const db=env.DB, url=new URL(req.url);
  if(url.pathname==='/logout'){
    if(req.method==='POST'&&token(req)) await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await hash(token(req))).run();
    if(req.method==='GET')return page('<form method="post"><button>登出此裝置</button></form>');
    return new Response(null,{status:303,headers:{Location:'/login','Set-Cookie':cookieName+'=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'}});
  }
  const setup=url.pathname==='/activate';
  const form=setup?`<form method="post"><input id="invite" type="hidden" name="invite"><label>設定你的登入密碼<input type="password" name="password" minlength="12" maxlength="128" required autocomplete="new-password"></label><button>啟用私人工作區</button></form><script>const i=document.getElementById('invite');i.value=location.hash.slice(1);history.replaceState(null,'','/activate');</script>`:'<form method="post"><label>工作區密碼<input type="password" name="password" required autocomplete="current-password"></label><button>登入</button></form>';
  if(req.method==='GET')return page(form);
  if(req.method!=='POST')return new Response(null,{status:405});
  if(req.headers.get('Origin')!==url.origin)return new Response(null,{status:403});
  const ip=await hash(req.headers.get('CF-Connecting-IP')||'local');
  const window=Math.floor(clock()/900);
  const rate=await db.prepare('INSERT INTO login_limits VALUES(?,?,1) ON CONFLICT(ip) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END,window=excluded.window RETURNING hits').bind(ip,window).first();
  if(rate.hits>15)return new Response('請稍後再試',{status:429});
  const f=await req.formData(), pass=String(f.get('password')||'');
  if(!pass||pass.length>128)return page(form,'請輸入工作區密碼');
  if(setup){
    if(pass.length<12 || !env.BOOTSTRAP_HASH || await hash(String(f.get('invite')||''))!==env.BOOTSTRAP_HASH)return page(form,'請重新開啟私人啟用連結，再設定至少 12 字元的密碼。');
    const salt=randomKey(), derived=await passwordHash(pass,salt);
    const result=await db.prepare("INSERT OR IGNORE INTO private_settings VALUES('owner',?)").bind(salt+'.'+derived).run();
    if(!result.meta.changes)return page('<a href="/login">前往登入</a>','此工作區已啟用');
  }else{
    const owner=await db.prepare("SELECT value FROM private_settings WHERE name='owner'").first();
    const [salt,expected]=(owner?.value||'').split('.');
    if(!salt || await passwordHash(pass,salt)!==expected)return page(form,'密碼不正確，或工作區尚待啟用。');
  }
  const session=randomKey(), age=30*86400;
  await db.prepare('INSERT INTO sessions VALUES(?,?)').bind(await hash(session),clock()+age).run();
  return new Response(null,{status:303,headers:{Location:'/','Cache-Control':'no-store','Set-Cookie':cookieName+'='+session+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age}});
}
