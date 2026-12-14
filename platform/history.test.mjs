import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {historyConfig,ingestHistory,recordHistoryEvidence,observationSummary} from './history.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec('CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE overrides(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));');
 const DB={prepare(q){let a=[];return {bind(...v){a=v;return this},async first(){return sql.prepare(q).get(...a)},async all(){return {results:sql.prepare(q).all(...a)}},async run(){return sql.prepare(q).run(...a)}}}};
 const seed=(k,v)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(k,v.id,JSON.stringify(v));const rows=k=>sql.prepare('SELECT data FROM objects WHERE kind=?').all(k).map(r=>JSON.parse(r.data));
 seed('accounts',{id:'a',handle:'A',role:'publisher'});seed('accounts',{id:'b',handle:'B',role:'publisher'});seed('accounts',{id:'reader',handle:'reader',role:'reader'});
 return {env:{DB},seed,rows};
}
const poll=(accountId='a',handle='a')=>({accountId,handle,observedAt:new Date().toISOString(),status:'ok',coverage:{complete:true},records:[{id:'123',handle,text:'actual',url:`https://x.com/${handle}/status/123`,sentAt:new Date().toISOString()}]});
test('all publisher config, external Buffer dedupe, review remains distinct, missing account partial',async()=>{
 const s=setup();assert.equal((await historyConfig(s.env)).accounts.length,2);
 s.seed('items',{id:'buffer:one',accountId:'a',kind:'post',status:'sent',bufferPostId:'bufferid',url:'https://x.com/a/status/123'});
 s.seed('items',{id:'review:one',accountId:'a',kind:'reply',status:'review',parentUrl:'https://x.com/i/status/99',parentText:'parent excerpt'});
 const a=poll();a.records.push({...a.records[0],id:'124',url:'https://x.com/a/status/124',parentId:'99'});
 const result=await ingestHistory(s.env,{accounts:[a]});assert.equal(result.partial,true);
 const rows=s.rows('items');assert.equal(rows.length,3);assert.equal(rows.find(r=>r.id==='review:one').status,'review');assert.equal(rows.find(r=>r.externalXId==='124').parentText,'parent excerpt');assert.equal(rows.find(r=>r.id==='buffer:one').externalXId,'123');
});
test('identity and missing timestamp rejected, stale state partial, bounded evidence cannot claim day',async()=>{
 const s=setup();const bad=poll('a','evil');let r=await ingestHistory(s.env,{accounts:[bad,poll('b','b')]});assert.equal(r.accounts.a.status,'unavailable');assert.equal(s.rows('items').length,1);
 const a=poll();a.records[0].sentAt=null;r=await ingestHistory(s.env,{accounts:[a]});assert.equal(r.accounts.a.rejected,1);assert.equal(r.partial,true);
 const e=await recordHistoryEvidence(s.env);assert.equal(e.samples.length,1);assert.equal(e.complete24Hours,false);
});
test('24 hour claim tolerates intentional idle and restart with hourly provider snapshots',async()=>{
 const s=setup(),base=Date.parse('2026-12-01T00:00:00Z');
 s.seed('workflows',{id:'collector',type:'collect',enabled:true,schedulerOwner:'platform',config:{timezone:'UTC',scheduleSlots:['00:00','06:00','12:00','18:00']}});
 let result;
 for(let n=0;n<=24;n++){
  const at=new Date(base+n*3600000+((n%3)*60000)).toISOString();
  await s.env.DB.prepare("INSERT INTO objects VALUES('settings','live',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify({id:'live',syncedAt:at,accounts:{a:{status:'ok',syncedAt:at},b:{status:'ok',syncedAt:at}}})).run();
  const plan=await historyConfig(s.env,Date.parse(at));
  const collectorSlots=plan.plannedCollectorSlots.filter(p=>Date.parse(p.scheduledAt)<=Date.parse(at)).map(p=>({...p,status:'success',completedAt:new Date(Date.parse(p.scheduledAt)+5*60000).toISOString()}));
  const history={id:'history',accounts:{a:{status:'ok',observedAt:at},b:{status:'ok',observedAt:at}},runner:{collectorSlots,healthy:true,bootId:n<12?'boot-a':'boot-b',startedAt:new Date(base-3600000).toISOString(),schedulerAt:at,...(n?{idleAt:new Date(base+1000).toISOString(),wakeAt:new Date(base+2000).toISOString()}:{})}};
  await s.env.DB.prepare("INSERT INTO objects VALUES('settings','history',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(history)).run();
  result=await recordHistoryEvidence(s.env,at);if(n===23)assert.equal(result.complete24Hours,false);
 }
 assert.equal(result.complete24Hours,true);assert.equal(result.samples.length,25);assert.equal(result.slotsHonored,true);
 await s.env.DB.prepare("UPDATE objects SET data=json_set(data,'$.runner.collectorSlots',json('[]')) WHERE kind='settings' AND id='history'").run();
 const missing=await recordHistoryEvidence(s.env,new Date(base+24*3600000+60000).toISOString());assert.equal(missing.complete24Hours,false);assert.equal(missing.slotsHonored,false);
});
test('100-row history uses one JSON item upsert per account with bounded binding count',async()=>{
 const s=setup(),prepare=s.env.DB.prepare;let itemWrites=0;
 s.env.DB.prepare=q=>{if(q.includes("SELECT 'items',json_extract"))itemWrites++;const stmt=prepare(q),bind=stmt.bind;stmt.bind=(...a)=>{assert.ok(a.length<=50);return bind.apply(stmt,a)};return stmt;};
 const a=poll();a.records=Array.from({length:100},(_,i)=>({...a.records[0],id:String(1000+i),url:`https://x.com/a/status/${1000+i}`}));
 const result=await ingestHistory(s.env,{accounts:[a,poll('b','b')]});assert.equal(result.updated,101);assert.equal(itemWrites,2);
});
async function dayEvidence(change=()=>{}){
 const s=setup(),base=Date.parse('2026-12-01T00:00:00Z');let result;
 s.env.ACTIVITY_SYNC_MINUTES='120';
 for(let n=0;n<=24;n++){
  const at=new Date(base+n*3600000).toISOString();
  const live={id:'live',syncedAt:at,sourceHealth:{replies:{status:'ok',syncedAt:at}},accounts:{a:{status:'ok',syncedAt:at},b:{status:'ok',syncedAt:at}}};
  const history={id:'history',accounts:{a:{status:'ok',observedAt:at},b:{status:'ok',observedAt:at}},runner:{idleAt:new Date(base+1000).toISOString(),wakeAt:new Date(base+2000).toISOString()}};
  change({s,n,at,live,history});
  for(const row of [live,history])await s.env.DB.prepare("INSERT INTO objects VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(row.id,JSON.stringify(row)).run();
  result=await recordHistoryEvidence(s.env,at);
 }
 return {s,result};
}
test('each publisher needs its own successful Buffer evidence; fresh replies never cover a failed or missing account',async()=>{
 for(const mode of ['failed','missing','aggregate']){
  const {result}=await dayEvidence(({n,live})=>{if(n===12){if(mode==='failed')live.accounts.b.status='unavailable';else if(mode==='missing')delete live.accounts.b;else delete live.accounts;}});
  assert.equal(result.complete24Hours,false,mode);
  assert.equal(result.samples[12].bufferAccounts.b.status,'unavailable');
 }
});
test('Buffer freshness follows configured period plus five-minute cron tolerance',async()=>{
 for(const [age,complete] of [[124,true],[126,false]]){
  const {result}=await dayEvidence(({n,at,live})=>{if(n===12)live.accounts.b.syncedAt=new Date(Date.parse(at)-age*60000).toISOString();});
  assert.equal(result.complete24Hours,complete,`age ${age}`);
 }
});
test('summary counts observed hourly intervals and actual timely due completions; legacy claims stay unverified',async()=>{
 const {result}=await dayEvidence();
 assert.deepEqual(observationSummary(result),{hoursRecorded:24,complete24Hours:true,lastSampleAt:'2026-12-02T00:00:00.000Z',latestReaderAt:'2026-12-02T00:00:00.000Z',slotsDue:0,slotsCompleted:0});
 assert.equal(observationSummary({samples:result.samples.slice(0,1)}).hoursRecorded,0);
 assert.equal(observationSummary({...result,samples:result.samples.filter((_,i)=>i!==12)}).hoursRecorded,22);
 assert.equal(observationSummary({...result,version:undefined}).complete24Hours,false);
 const s=setup(),at='2026-12-03T02:00:00Z';
 s.seed('workflows',{id:'collector',type:'collect',enabled:true,schedulerOwner:'platform',cutoverAt:'2026-12-03T00:30:00Z',config:{timezone:'UTC',scheduleSlots:['00:00','01:00']}});
 s.seed('settings',{id:'history',runner:{collectorSlots:[{slot:'collector:2026-12-03:01:00',status:'failed',completedAt:'2026-12-03T01:05:00Z'}]}});
 let evidence=await recordHistoryEvidence(s.env,at);
 assert.equal(evidence.dueCollectorSlots.length,1);assert.equal(evidence.slotsHonored,false);
 assert.equal(observationSummary(evidence).slotsCompleted,0);
 s.seed('runs',{id:'collector:actual',workflowId:'collector',type:'collect',trigger:'scheduled',slot:'collector:2026-12-03:01:00',status:'success',finishedAt:'2026-12-03T01:05:00Z'});
 evidence=await recordHistoryEvidence(s.env,at);
 assert.equal(observationSummary(evidence).slotsDue,1);assert.equal(observationSummary(evidence).slotsCompleted,1);assert.equal(evidence.complete24Hours,false);
});
test('expected public history follows completed scheduled slots through sleep and local day boundary',async()=>{
 const s=setup();
 for(const [at,expected] of [
  ['2026-12-02T15:59:00Z','2026-12-02T11:17:00.000Z'], // HK 23:59
  ['2026-12-02T16:01:00Z','2026-12-02T11:17:00.000Z'], // HK 00:01
  ['2026-12-02T23:50:00Z','2026-12-02T17:17:00.000Z'], // HK 07:50, collection still completing
  ['2026-12-03T00:07:00Z','2026-12-02T23:17:00.000Z'], // HK 08:07
 ])assert.equal((await historyConfig(s.env,Date.parse(at))).expectedHistoryAt,expected);
});
test('unversioned snapshots and a window shorter than 24 actual hours cannot certify a day',async()=>{
 const {s,result}=await dayEvidence();
 result.samples[0].version=undefined;
 await s.env.DB.prepare("UPDATE objects SET data=? WHERE kind='settings' AND id='history-evidence'").bind(JSON.stringify(result)).run();
 assert.equal((await recordHistoryEvidence(s.env,'2026-12-02T00:01:00Z')).complete24Hours,false);
 const fresh=await dayEvidence();fresh.result.samples[0].at='2026-12-01T00:10:00Z';
 await fresh.s.env.DB.prepare("UPDATE objects SET data=? WHERE kind='settings' AND id='history-evidence'").bind(JSON.stringify(fresh.result)).run();
 assert.equal((await recordHistoryEvidence(fresh.s.env,'2026-12-02T00:01:00Z')).complete24Hours,false);
});
test('collector dashboard observes future slots across timezone midnight and preserves missing, late and failed receipts separately',async()=>{
 const {collectorScheduleSummary}=await import('./history.js');
 const s=setup(),workflow={id:'collector',type:'collect',enabled:true,schedulerOwner:'platform',createdAt:'2026-12-02T00:00:00Z',config:{timezone:'Asia/Hong_Kong',scheduleSlots:['07:17','13:17','19:17']}};
 s.seed('workflows',workflow);
 const before=Date.parse('2026-12-02T22:00:00Z'),evidence=await recordHistoryEvidence(s.env,new Date(before).toISOString());
 assert.equal(evidence.version,2);
 assert.ok(evidence.collectorExpectations.every(r=>Date.parse(r.observedAt)<Date.parse(r.scheduledAt)));
 let plan=await historyConfig(s.env,Date.parse('2026-12-03T14:00:00Z'));
 let [view]=collectorScheduleSummary(plan,evidence,[],Date.parse('2026-12-03T14:00:00Z'));
 assert.equal(view.nextExpectedAt,'2026-12-03T23:17:00.000Z');
 assert.deepEqual(view.due.map(r=>r.status),['missing','missing','missing']);
 const receipts=[{id:'actual-failure',workflowId:'collector',type:'collect',trigger:'scheduled',slot:view.due[0].slot,status:'failed',finishedAt:'2026-12-02T23:20:00Z'},{workflowId:'collector',type:'collect',trigger:'scheduled',slot:view.due[1].slot,status:'success',finishedAt:'2026-12-03T06:20:00Z'}];
 [view]=collectorScheduleSummary(plan,evidence,receipts,Date.parse('2026-12-03T14:00:00Z'));
 assert.deepEqual(view.due.map(r=>r.status),['failed','delayed','missing']);
 assert.equal(view.due[0].receiptId,'actual-failure');
 // No historical backfill, and the same slot is not due during completion grace.
 assert.equal(collectorScheduleSummary(plan,{},[],Date.parse('2026-12-03T14:00:00Z'))[0].due.length,0);
 plan=await historyConfig(s.env,Date.parse('2026-12-02T23:30:00Z'));
 assert.equal(collectorScheduleSummary(plan,evidence,[],Date.parse('2026-12-02T23:30:00Z'))[0].due.length,0);
 assert.equal(s.rows('runs').length,0);
});
test('collector expectations drop paused, pre-creation, pre-cutover and changed configuration slots',async()=>{
 const {collectorScheduleSummary,collectorExpectations}=await import('./history.js');
 const s=setup(),workflow={id:'collector',type:'collect',enabled:true,schedulerOwner:'platform',createdAt:'2026-12-03T00:30:00Z',cutoverAt:'2026-12-03T01:30:00Z',config:{timezone:'UTC',scheduleSlots:['00:00','01:00','02:00','03:00']}};
 s.seed('workflows',workflow);
 const before=Date.parse('2026-12-03T01:40:00Z'),plan=await historyConfig(s.env,before);
 assert.ok(plan.plannedCollectorSlots.every(r=>Date.parse(r.scheduledAt)>=Date.parse(workflow.cutoverAt)));
 const evidence=await recordHistoryEvidence(s.env,new Date(before).toISOString());
 const later=Date.parse('2026-12-03T04:00:00Z');
 let current=await historyConfig(s.env,later);
 assert.equal(collectorScheduleSummary(current,evidence,[],later)[0].due.length,2);
 await s.env.DB.prepare("INSERT INTO overrides VALUES('workflows','collector',?)").bind(JSON.stringify({configVersion:2,updatedAt:'2026-12-03T03:30:00Z'})).run();
 current=await historyConfig(s.env,later);
 assert.equal(collectorScheduleSummary(current,evidence,[],later)[0].due.length,0);
 await s.env.DB.prepare("UPDATE overrides SET data=? WHERE id='collector'").bind(JSON.stringify({paused:true})).run();
 current=await historyConfig(s.env,later);
 assert.deepEqual(collectorScheduleSummary(current,evidence,[],later),[]);
 assert.deepEqual(collectorExpectations(current,evidence.collectorExpectations,later),[]);
});

test('native x-comments and paused draft-review have no legacy collector expectations; config is read-only',async()=>{
 const s=setup();
 for(const w of [{id:'native',type:'x-comments'},{id:'draft-review',paused:true},{id:'collect',type:'collect'}])s.seed('workflows',{enabled:true,schedulerOwner:'platform',...w});
 const config=await historyConfig(s.env);
 assert.deepEqual(config.collectorSchedules.map(w=>w.workflowId),['collect']);
 assert.ok(config.plannedCollectorSlots.every(s=>s.workflowId==='collect'));
 assert.equal(s.rows('feedback_assignments').length,0);
});
test('mocked Reader raw metadata through history to feedback uses exact publications, real zero, and enrollment time',async()=>{
 const {historyFeedbackTargets}=await import('./history.js');
 const {execFileSync}=await import('node:child_process');
 const s=setup(),sentAt=new Date(Math.floor((Date.now()-13*3600000)/1000)*1000).toISOString();
 for(const id of ['123','124','125','126'])s.seed('items',{id:'owned:'+id,accountId:'a',workflowId:'social30',kind:'post',status:'sent',text:'朋友',sentAt,url:`https://x.com/a/status/${id}`});
 // No read or dashboard call is allowed to enroll or backdate assignments.
 await historyConfig(s.env);assert.equal(s.rows('feedback_assignments').length,0);
 const config=await historyConfig(s.env);config.feedbackTargets=(await historyFeedbackTargets(s.env)).targets;
 assert.equal(config.feedbackTargets.length,4);
 const script=`
import json,sys,tempfile
from pathlib import Path
from types import SimpleNamespace as NS
sys.path.insert(0,str(Path('platform/scripts').resolve()))
from collect_sources import Reader
from history_agent import collect_history
request=json.load(sys.stdin)
class Client:
    def __init__(self): self.calls=0
    def _api_request(self,*args,**kwargs):
        return [{'rest_id':i,'legacy':{'full_text':'朋友'},'views':{'count':v}} for i,v in [('123','87'),('124','0'),('125',None)]]
    def fetch_search(self,query,**kwargs):
        self.calls+=1
        if not query.startswith('from:a '): return []
        self._api_request('https://x.com/graphql/mock/SearchTimeline')
        return [NS(id=i,text='朋友',author=NS(screen_name='a'),created_at=request['sentAt'],views=0) for i in ['123','124','125']]
client=Client()
with tempfile.TemporaryDirectory() as directory:
    reader=Reader(client,'reader',directory);reader.verified=True
    result=collect_history(client,request['config'])
result['requestCount']=client.calls
print(json.dumps(result))
`;
 const body=JSON.parse(execFileSync('/Users/macbook/.local/bin/python3.12',['-c',script],{cwd:new URL('../',import.meta.url),input:JSON.stringify({config,sentAt}),encoding:'utf8'}));
 assert.equal(body.requestCount,2); // one existing history query per publisher
 const result=await ingestHistory(s.env,body);
 assert.deepEqual(result.accounts.a.feedback,{processed:2,missing:2,reasons:{'impressions-unavailable':1,'publication-not-returned':1}});
 const state=s.rows('feedback')[0];assert.deepEqual(state.observations.map(o=>o.value),[87,0]);
 assert.ok(state.observations.every(o=>o.source==='x-public'&&o.measuredAt===body.accounts[0].observedAt&&Date.parse(o.assignedAt)<=Date.parse(o.measuredAt)));
 // A valid number on another publication cannot satisfy an owned target.
 assert.equal(state.observations.some(o=>o.itemId==='owned:126'),false);
});
test('history metrics cannot enroll after a fetch or backdate an assignment; denied polls remain missing',async()=>{
 const s=setup(),sentAt=new Date(Date.now()-13*3600000).toISOString();
 s.seed('items',{id:'owned',accountId:'a',workflowId:'social30',kind:'post',status:'sent',sentAt,url:'https://x.com/a/status/123'});
 const a=poll();a.records[0].sentAt=sentAt;a.records[0].impressions=15;
 let result=await ingestHistory(s.env,{accounts:[a]});
 assert.equal(result.accounts.a.feedback.processed,0);
 assert.equal(result.accounts.a.feedback.reasons['assignment-or-measurement-unavailable'],1);
 assert.equal(s.rows('feedback_assignments').length,0);assert.equal(s.rows('feedback').length,0);
 result=await ingestHistory(s.env,{accounts:[{accountId:'a',handle:'a',status:'unavailable',reason:'public-read-stopped',records:[]}]});
 assert.equal(result.accounts.a.status,'unavailable');assert.equal(result.accounts.a.feedback.reason,'public-read-stopped');
});

test('default public history cadence covers every six-hour feedback window without changing collector slots',async()=>{
 const s=setup();s.seed('workflows',{id:'collect',type:'collect',enabled:true,schedulerOwner:'platform'});
 const config=await historyConfig(s.env,Date.parse('2026-12-03T00:00:00Z'));
 assert.deepEqual(config.dutyCycle.scheduleSlots,['01:17','07:17','13:17','19:17']);
 assert.deepEqual(config.collectorSchedules[0].scheduleSlots,['07:17','13:17','19:17']);
 const times=config.plannedHistorySlots.map(Date.parse).sort();assert.ok(times.slice(1).every((at,n)=>at-times[n]===6*3600000));
});
