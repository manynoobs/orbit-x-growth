import {authenticated, login, hash, sessionIdentity} from './auth.js';
import {action, readCollection, processQueue} from './ops.js';
import {ai, fallback} from './ai.js';
import {enqueuePostingSources,enqueuePromoSources} from './posting-sources.js';
import {weeklyPromoDigest,promoStock} from './promo-engine.js';
import {runner} from './runner.js';
import {enqueueFamilyVariants} from './variants.js';
import {device} from './device.js';
import {wakePlan,recordWakeObservation,wakeLifecycleSummary} from './wake.js';
import {imported} from './import.js';
import {listReaders,registerReader,readerRunner,desktopUrl} from './readers.js';
import {historyConfig, historyFeedbackTargets, ingestHistory, recordHistoryEvidence, collectorDashboard} from './history.js';
import {channels, syncActivity, aggregatedSettings} from './live.js';
import {listBufferLinks, addBufferLink} from './buffer-links.js';
import {listLibrary, importLibrary} from './library.js';
import {socialStock,socialBatchId} from './social-stock.js';
import {promoTraining, importTraining} from './training.js';
import {readFeedbackState, collectPlatformFeedback} from './feedback.js';
import {commentStatus, commentAction, runComments, quiet} from './comment-service.js';
import {cliPlan,cliRunner,cliStatus} from './comment-cli.js';
import {commentOAuthStart,commentOAuthCallback} from './comment-oauth.js';

const types = ['accounts','workflows','items','runs'];
const aiRunnerRoutes = new Set(['/api/runner/claim','/api/runner/finish','/api/runner/heartbeat']);
const json = (data,status=200) => new Response(JSON.stringify(data),{status,headers:{
  'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store',
  'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'
}});

async function writerPlanStatus(env) {
  const [plan, accounts, workflows] = await Promise.all([
    cliPlan(env), readCollection(env,'accounts'), readCollection(env,'workflows')
  ]);
  const workflowMap=new Map(workflows.map(w=>[w.id,w]));
  const annotatedPlanWorkflows=plan.workflows.map(item=>{
    const wf=workflowMap.get(item.workflowId);
    const inQuietHours=!!wf&&quiet(wf.config||{});
    const quietHours=wf?.config?.quietHours??'00:00–06:00 Asia/Hong_Kong';
    return {...item,inQuietHours,quietHours};
  });
  const writers = await Promise.all(accounts.filter(a => !a.archived && a.role !== 'reader' && a.handle && a.handle.replace(/^@/,'').toLowerCase() !== 'legacy_reader').map(async account => {
    const handle = account.handle.replace(/^@/,'').toLowerCase();
    const flow = account && workflows.find(w => w.accountId === account.id && (w.type === 'x-comments' || w.id === 'x-comments' || w.templateId === 'x-comments'));
    const identity = account?.cliIdentity?.status || 'unavailable';
    const connection = flow && await cliStatus(env,flow);
    const due = !!flow && plan.workflows.some(w => w.workflowId === flow.id);
    const inQuietHours = !!flow && quiet(flow.config || {});
    const quietHours = flow?.config?.quietHours ?? '00:00–06:00 Asia/Hong_Kong';
    return {handle,identity,authorized:connection?.connection?.authorizationProvided === true,inQuietHours,quietHours,
      ready:identity === 'verified' && due && !inQuietHours && flow.enabled === true && !flow.paused && connection?.sendingAvailable === true};
  }));
  return {...plan,workflows:annotatedPlanWorkflows,writers};
}

export function ownerView(collections) {
  const sources = new Map(collections.items.map(item => [item.id, item]));
  const runs = new Map(collections.runs.map(run => [run.id, run]));
  const drafted = new Set();
  const items = collections.items.map(item => {
    if (!item.id.startsWith('ui:ai:')) return item;
    const run = runs.get(item.id.slice(3));
    const sourceId = item.sourceItemId || run?.itemId;
    const source = sources.get(sourceId);
    if (!source || source.accountId !== item.accountId || source.workflowId !== item.workflowId) return item;
    if (item.text?.trim() && !source.text?.trim() && source.status === 'review') drafted.add(source.id);
    return {
      ...item, sourceItemId: sourceId,
      sourceText: item.sourceText || source.sourceText || source.parentText,
      sourceUrl: item.sourceUrl || source.sourceUrl || source.parentUrl,
      parentText: item.parentText || source.parentText, parentUrl: item.parentUrl || source.parentUrl,
      directReplies: item.directReplies?.length ? item.directReplies : source.directReplies,
      evidence: item.evidence?.length ? item.evidence : source.evidence,
    };
  });
  return {
    ...collections,
    items: items.filter(item => !drafted.has(item.id)),
    runs: collections.runs.map(({lease, until, config, ...run}) => {
      if (run.type !== 'collect' || !run.id.startsWith('ui:') || !['success','failed'].includes(run.status)) return run;
      const batch = 'manual:' + run.id;
      const matches = item => item.batch === batch && item.accountId === run.accountId && item.workflowId === run.workflowId;
      const originals = collections.items.filter(item => matches(item) && /^(review|source):/.test(item.id));
      if (!originals.length) return run;
      const drafts = items.filter(item => matches(item) && item.id.startsWith('ui:ai:') && item.text?.trim());
      return {...run, counts:{imported:originals.length, ...run.counts, drafted:drafts.length}};
    }),
  };
}
async function state(env) {
  const entries=await Promise.all(types.map(async kind=>[kind,await readCollection(env,kind)]));
  const collections=Object.fromEntries(entries);
  const [settings,lifecycle,collectorSchedules,training,feedback,comments]=await Promise.all([aggregatedSettings(env),wakeLifecycleSummary(env),collectorDashboard(env),promoTraining(env),readFeedbackState(env,collections.items),commentStatus(env)]);
  const {observations,...feedbackView}=feedback;
  settings.feedback=feedbackView;
  settings.comments=comments;
  settings.collectorSchedules=collectorSchedules;
  if(training)settings.promoTraining=training;
  const last=lifecycle.observations.at(-1);
  const scheduledWake=lifecycle.confirmedScheduledWake||lifecycle.confirmedScheduledRunnerResume;
  settings.lifecycle={lastState:last?.state||null,status:last?.status||null,observedAt:last?.observedAt||null,scheduledWake,observationStatus:lifecycle.lastObservationStatus};
  const wakeTime=Date.parse(scheduledWake?.afterAt);
  const sampleTime=Date.parse(settings.observation.lastSampleAt);
  settings.observation.complete24Hours=!!(settings.observation.complete24Hours&&wakeTime>=sampleTime-86400000&&wakeTime<=sampleTime);
  const archived=new Set(collections.accounts.filter(a=>a.archived).map(a=>a.id));
  if(archived.size){
    collections.accounts=collections.accounts.filter(a=>!archived.has(a.id));
    for(const key of ['items','runs','workflows'])collections[key]=collections[key].filter(row=>!archived.has(row.accountId));
    if(settings.comments?.workflows)settings.comments.workflows=settings.comments.workflows.filter(row=>!archived.has(row.accountId));
    if(settings.feedback?.accounts)settings.feedback.accounts=settings.feedback.accounts.filter(row=>!archived.has(row.accountId));
  }
  const socialBatch=socialBatchId();
  const since24h=new Date(Date.now()-86400000).toISOString();
  const since48h=new Date(Date.now()-2*86400000).toISOString();
  const [todayRow,totalRow,viralRow,freshRow,newestRow,promoOutlierRow,dispatchRow,aiRow,metaRow]=await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social' AND json_extract(data,'$.stockBatch')=?").bind(socialBatch).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social' AND CAST(COALESCE(json_extract(data,'$.views'),0) AS INTEGER)>=600").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social' AND CAST(COALESCE(json_extract(data,'$.views'),0) AS INTEGER)>=1000").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social' AND CAST(COALESCE(json_extract(data,'$.views'),0) AS INTEGER)>=600 AND json_extract(data,'$.postedAt')>=?").bind(since48h).first(),
    env.DB.prepare("SELECT MAX(json_extract(data,'$.postedAt')) AS latest FROM objects WHERE kind='library' AND json_extract(data,'$.library')='social'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='library' AND json_extract(data,'$.library') IN ('promo-outliers','workbench')").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM objects WHERE kind='settings' AND id LIKE 'x-dispatch:%' AND json_extract(data,'$.at')>=?").bind(since24h).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE state IN ('waiting','running')").first(),
    env.DB.prepare("SELECT value FROM private_settings WHERE name='codex-runner-meta'").first(),
  ]);
  const commentWf=collections.workflows.find(w=>(w.type||w.id)==='x-comments'&&w.enabled&&!w.paused)||collections.workflows.find(w=>(w.type||w.id)==='x-comments');
  const postingWf=collections.workflows.find(w=>(w.type||w.id)==='buffer-hourly'&&w.enabled&&!w.paused)||collections.workflows.find(w=>(w.type||w.id)==='buffer-hourly');
  const commentCfg=commentWf?.config||{};
  settings.summary={
    socialBatch,
    socialStockToday:todayRow?.n||0,
    socialStockTotal:totalRow?.n||0,
    socialStockTarget:100,
    viralStockCount:viralRow?.n||0,
    freshStock48h:freshRow?.n||0,
    newestSocialPostAt:newestRow?.latest||null,
    promoOutlierCount:promoOutlierRow?.n||0,
    promoReport:weeklyPromoDigest(collections.items,feedback.observations),
    peakSlots:Array.isArray(postingWf?.config?.scheduleSlots)?postingWf.config.scheduleSlots:[],
    comments24hCount:dispatchRow?.n||0,
    comments24hLimit:Math.min(400,commentCfg.dailyLimit??400,commentCfg.rolling24HourLimit??400),
    inQuietHours:quiet(commentCfg),
    quietHours:commentCfg.quietHours??'00:00–06:00 Asia/Hong_Kong',
    aiJobsWaiting:aiRow?.n||0,
    runnerMeta:metaRow?.value?JSON.parse(metaRow.value):null,
  };
  return {...ownerView(collections),settings,syncedAt:settings.syncedAt||null};
}
async function authorized(req,env,isImport) {
  const header=req.headers.get('Authorization')||'';
  if (!header.startsWith('Bearer ') || header.length>520) return false;
  const fingerprint=await hash(header.slice(7));
  const configured=isImport?env.PLATFORM_SYNC_TOKEN:env.RUNNER_TOKEN;
  if(configured && fingerprint===await hash(configured))return true;
  return !isImport && !!env.CLOUD_RUNNER_HASH && fingerprint===env.CLOUD_RUNNER_HASH;
}
async function hourlyFeedback(env,scheduledTime){
  const hour=scheduledTime.toISOString().slice(0,13);
  const claim=await env.DB.prepare("INSERT INTO private_settings(name,value) VALUES('feedback-last-hour',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE private_settings.value<excluded.value").bind(hour).run();
  if(!claim.meta?.changes)return;
  try{
    const measurements=await collectPlatformFeedback(env);
    const variants=await enqueueFamilyVariants(env,{now:scheduledTime.getTime()});
    return {measurements,variants};
  }
  catch(error){
    await env.DB.prepare("DELETE FROM private_settings WHERE name='feedback-last-hour' AND value=?").bind(hour).run();
    throw error;
  }
}
export default {
  async fetch(req,env,ctx) {
    const {pathname:path,origin}=new URL(req.url);
    try {
      if(['/login','/activate','/logout'].includes(path))return await login(req,env);
      if(path==='/api/comments/oauth/callback' && req.method==='GET'){
        // Return to our origin before touching the owner's session or exchanging an X code.
        return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>連接 X</title><p id="status" role="status">正在連接 X 帳號…</p><a href="/#workflows">返回工作流程</a><script>
const query=location.search;history.replaceState(null,'',location.pathname);
fetch('/api/comments/oauth/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query})}).then(async r=>{const data=await r.json();if(!r.ok)throw Error(data.error||'未能連接 X');location.replace('/#workflows');}).catch(e=>document.querySelector('#status').textContent=e.message);
</script></html>`,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',"Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"}});
      }
      if(path==='/api/import/training') {
        if(req.method!=='POST'||!await authorized(req,env,true))return json({error:'未授權'},401);
        return json(await importTraining(env,await req.json()));
      }
      if(path==='/api/import/library') {
        if(req.method!=='POST'||!await authorized(req,env,true))return json({error:'未授權'},401);
        return json(await importLibrary(env,await req.json()));
      }
      if(path==='/api/wake-observation') {
        if(req.method!=='POST'||!await authorized(req,env,true))return json({error:'未授權'},401);
        return json(await recordWakeObservation(env,await req.json()));
      }
      if(path==='/api/wake-plan') {
        if(req.method!=='GET'||!await authorized(req,env,true))return json({error:'未授權'},401);
        const [plan, replies] = await Promise.all([wakePlan(env),cliPlan(env)]);
        const allWorkflows = replies.run ? await readCollection(env, 'workflows') : [];
        const repliesActive = replies.workflows.some(w => {
          const wf = allWorkflows.find(row => row.id === w.workflowId);
          return !quiet(wf?.config || {});
        });
        return json({...plan,wake:plan.wake || repliesActive});
      }
      if(path==='/api/cloud-cli-plan'){
        if(req.method!=='GET'||!await authorized(req,env,true))return json({error:'未授權'},401);
        return json(await writerPlanStatus(env));
      }
      if(path.startsWith('/api/runner/comments-cli/')){
        if(req.method!=='POST'||!(await authorized(req,env,true)||await authorized(req,env,false)))return json({error:'未授權'},401);
        return json(await cliRunner(env,path,await req.json()));
      }
      if(path==='/api/import'||path.startsWith('/api/runner/')) {
        if(req.method!=='POST'||!await authorized(req,env,path==='/api/import'))return json({error:'未授權'},401);
        const body=await req.json();
        if(path==='/api/import')return json(await imported(env,body));
        if(path==='/api/runner/writer-plan')return json(await writerPlanStatus(env));
        if(path==='/api/runner/device')return json(await device(env,path,body));
        if(path==='/api/runner/social-stock')return json(await socialStock(env,body));
        if(path==='/api/runner/promo-stock')return json(await promoStock(env,body));
        if(path==='/api/runner/readers'||path.startsWith('/api/runner/readers/'))return json(await readerRunner(env,path,body));
        if(path==='/api/runner/history-config')return json(await historyConfig(env));
        if(path==='/api/runner/history-feedback-targets')return json(await historyFeedbackTargets(env));
        if(path==='/api/runner/history')return json(await ingestHistory(env,body));
        return json(await (aiRunnerRoutes.has(path)?ai:runner)(env,path,body));
      }
      if(!await authenticated(req,env))return path.startsWith('/api/')?json({error:'請先登入'},401):Response.redirect(origin+'/login',302);
      if(req.method==='GET'){
        if(path==='/api/library')return json(await listLibrary(env,new URL(req.url).searchParams));
        if(path==='/api/state')return json(await state(env));
        if(path==='/api/comments/status')return json(await commentStatus(env,new URL(req.url).searchParams.get('accountId')));
        if(path==='/api/device/status')return json(await device(env,path,{}));
        if(path==='/api/ai/status')return json(await ai(env,path,{}));
        if(path==='/api/readers')return json({readers:await listReaders(env),desktopUrl});
        if(path==='/api/channels')return json(await channels(env));
        if(path==='/api/buffer/connections')return json({connections:await listBufferLinks(env)});
      }
      if(req.method==='POST') {
        if(req.headers.get('Origin')!==origin||!req.headers.get('Content-Type')?.startsWith('application/json'))return json({error:'請從工作區操作'},403);
        const body=await req.json();
        if(path==='/api/comments/oauth/start')return json(await commentOAuthStart(env,body,{origin,sessionId:await sessionIdentity(req)}));
        if(path==='/api/comments/oauth/complete'){
          if(typeof body.query!=='string'||!body.query.startsWith('?')||body.query.length>8192)return json({error:'授權回傳無效'},400);
          const callback=new URL('/api/comments/oauth/callback',origin);callback.search=body.query;
          return json(await commentOAuthCallback(env,callback,{origin,sessionId:await sessionIdentity(req)}));
        }
        if(path==='/api/comments/action')return json(await commentAction(env,body));
        if(path==='/api/feedback/refresh')return json(await collectPlatformFeedback(env));
        if(path==='/api/device/start')return json(await device(env,path,body));
        if(path==='/api/readers/register')return json(await registerReader(env,body));
        if(path==='/api/buffer/connections')return json(await addBufferLink(env,body));
        if(path==='/api/action'){
          if(body.action==='sync')return json(await syncActivity(env,true));
          const result=await action(env,body);
          if(body.action==='schedule-confirm')ctx.waitUntil(processQueue(env));
          return json(result);
        }
        if(path.startsWith('/api/ai/')){
          const res=await ai(env,path,body);
          if(['/api/ai/draft','/api/ai/preview'].includes(path))ctx.waitUntil(fallback(env));
          return json(res);
        }
      }
      if(path.startsWith('/api/'))return json({error:'找不到此操作'},404);
      const res=await env.ASSETS.fetch(req);
      const headers=new Headers(res.headers);
      headers.set('Cache-Control','private, no-store');
      headers.set('X-Frame-Options','DENY');
      headers.set('Referrer-Policy','same-origin');
      return new Response(res.body,{headers,status:res.status});
    } catch(error) {
      return json({error:error.status?error.message:'操作未完成，請重新整理後核對狀態。'},error.status||500);
    }
  },
  async scheduled(event,env,ctx) {
    // The scheduler records due publications independently from the AI queue.
    // Periodic bulk provider reads keep the home feed fresh while limiting API usage.
    const scheduledTime=new Date(event.scheduledTime);
    const tasks=[processQueue(env),enqueuePostingSources(env).then(()=>enqueuePromoSources(env)).then(()=>fallback(env)),syncActivity(env,false),runComments(env),hourlyFeedback(env,scheduledTime)];
    if(scheduledTime.getUTCMinutes()===0){
      const nowSec=Math.floor(scheduledTime.getTime()/1000);
      const staleWindow=Math.floor(nowSec/900)-96;
      tasks.push(recordHistoryEvidence(env,scheduledTime.toISOString()));
      tasks.push(env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(nowSec),
        env.DB.prepare('DELETE FROM login_limits WHERE window < ?').bind(staleWindow),
      ]));
    }
    ctx.waitUntil(Promise.all(tasks));
  }
};
