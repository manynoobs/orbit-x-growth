import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {listLibrary,importLibrary} from './library.js';
import {isFriendshipPost,socialStock,socialBatchId,socialSourceAllowed,hasSocialViews} from './social-stock.js';
import worker from './worker.js';

function setup(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {
  bind(...values){args=values;return this;},
  async all(){return {results:sql.prepare(query).all(...args)};},
  async first(){return sql.prepare(query).get(...args);},
  async run(){return sql.prepare(query).run(...args);},
 };}};
 const seed=(kind,id,data)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,id,JSON.stringify(data));
 return {sql,env:{DB,PLATFORM_SYNC_TOKEN:'import-secret',RUNNER_TOKEN:'runner-secret'},seed};
}
const row=(library,key,changes={})=>({id:`${library}:${key}`,library,text:'來源正文',author:'@Alice',url:'',postedAt:null,capturedAt:'2026-12-01T00:00:00Z',likes:null,views:0,replies:null,reposts:0,status:'historical',reason:'',hook:null,query:'',kind:'post',origin:'archive',sourceId:String(key),tags:[],style:null,metadata:{legacy:true},...changes});
const params=text=>new URLSearchParams(text);

test('daily social imports follow New York dates, reject stale batches and skip unqualified originals',async()=>{
 assert.equal(socialBatchId(new Date('2026-12-05T04:59:59Z')),'social-100-20261204');
 assert.equal(socialBatchId(new Date('2026-12-05T05:00:00Z')),'social-100-20261205');
 const {env,seed}=setup();
 seed('library','social:old',row('social','old',{stockBatch:'social-200-20261203'}));
 assert.equal((await socialStock(env,{action:'inventory',batchId:'social-200-20261203'})).totalAdded,1);
 await assert.rejects(socialStock(env,{action:'import',batchId:'social-100-20000101',rows:[]}),{status:400});
 await assert.rejects(socialStock(env,{action:'import',batchId:'social-200-20261203',rows:[]}),{status:400});
 const source=(n,views,verified=true)=>({sourceId:String(n),text:'交個朋友'+n,author:'reader',views,metadata:{blueVerified:verified}});
 assert.deepEqual(await socialStock(env,{action:'import',rows:[source(1,599),source(2,null),source(3,undefined),source(4,'600'),source(5,700,false)]}),{added:1,totalAdded:1});
 assert.equal(hasSocialViews({views:'599'}),false);assert.equal(hasSocialViews({views:'600'}),true);
});

test('historical provenance and descendants fail closed on source views, leaving other readers unchanged',async()=>{
 const {env,seed,sql}=setup();
 for(const [id,views] of [['low','599'],['missing',null],['ok','600']])seed('library','social:'+id,row('social',id,{views,url:'https://x.com/public/status/'+({low:1,missing:2,ok:3}[id])}));
 for(const item of [{sourceLibraryId:'social:low'},{sourceUrl:'https://x.com/public/status/2'},{sourceText:'來源正文'},{origin:'twitter-cli @legacy_reader'},{tags:['#蓝V交友']}])assert.equal(await socialSourceAllowed(env,item),false);
 assert.equal(await socialSourceAllowed(env,{sourceLibraryId:'social:ok'}),true);
 seed('items','old-root',{id:'old-root',sourceLibraryId:'social:low',views:5000});
 assert.equal(await socialSourceAllowed(env,{feedbackRootId:'old-root'}),false);
 seed('library','social:other',row('social','other',{views:null,metadata:{captureReader:'another-reader'}}));
 assert.equal(await socialSourceAllowed(env,{sourceLibraryId:'social:other'}),true);
 assert.equal(await socialSourceAllowed(env,{kind:'post',text:'普通內容'}),true);
 assert.equal(sql.prepare("SELECT count(*) n FROM objects WHERE kind='items'").get().n,1);
});

test('explicit source mapping wins over duplicate text and incidental evidence IDs',async()=>{
 const {env,seed}=setup();
 seed('library','social:1',row('social','1',{views:100,url:'https://x.com/public/status/1'}));
 seed('library','social:2',row('social','2',{views:600,url:'https://x.com/public/status/2'}));
 const item={sourceText:'來源正文',sourceUrl:'https://x.com/i/web/status/2',evidence:[{source:'buffer',id:'1'}]};
 assert.equal(await socialSourceAllowed(env,item),true);
 assert.equal(await socialSourceAllowed(env,{...item,sourceLibraryId:'social:1'}),false);
 assert.equal(await socialSourceAllowed(env,{sourceLibraryId:'social:2',sourceText:'來源正文'}),true);
 assert.equal(await socialSourceAllowed(env,{sourceText:'來源正文'}),false);
 assert.equal(await socialSourceAllowed(env,{sourceLibraryId:'social:missing',sourceViews:999}),false);
 assert.equal(await socialSourceAllowed(env,{text:'legacy'},new Set(),{required:true}),false);
});

test('friendship must appear in the body rather than only in traffic tags',()=>{
 assert.equal(isFriendshipPost('盤後公布業績 #蓝V互关 #浇朋友'),false);
 assert.equal(isFriendshipPost('彩色铅笔套装，4.7星好评！#蓝V交友'),false);
 assert.equal(isFriendshipPost('藍 V 朋友，晚上來交個朋友！ #蓝V新人'),true);
});

test('native social import only counts new sources, caps the batch, and resumes without overwriting originals',async()=>{
 const {env,seed}=setup();
 seed('library','social:9',row('social',9,{text:'認識朋友！ #蓝V交友'}));
 const source=n=>({sourceId:String(n),text:'真的來交朋友'+n,author:'hello',url:'ignored',views:'600',metadata:{blueVerified:true}});
 const submit=rows=>socialStock(env,{action:'import',batchId:socialBatchId(),rows});
 assert.deepEqual(await submit([source(9),{...source(10),text:'認識朋友 #互关'},source(11)]),{added:1,totalAdded:1});
 assert.deepEqual(await submit([{...source(12),metadata:{}},{...source(13),author:'archived_account'}]),{added:0,totalAdded:1});
 assert.deepEqual(await submit([source(11)]),{added:0,totalAdded:1});
 for(let start of [1000,1100])await submit(Array.from({length:100},(_,i)=>source(start+i)));
 const inventory=await socialStock(env,{action:'inventory'});
 assert.equal(inventory.totalAdded,100);assert.equal(inventory.ids.length,101);
 assert.equal(inventory.texts.includes('認識朋友！ #蓝V交友'),true);
 assert.deepEqual(await submit([source(3333)]),{added:0,totalAdded:100});
});

test('source snapshots upsert idempotently and preserve all historical values without publication or sync writes',async()=>{
 const s=setup();
 s.seed('items','engine:1',{id:'engine:1',text:'草稿',status:'scheduled'});
 s.seed('settings','import',{syncedAt:'old'});
 const before=s.sql.prepare("SELECT * FROM objects ORDER BY kind,id").all();
 const rows=[row('engine','1'),row('workbench','x'),row('social','short')];
 assert.deepEqual(await importLibrary(s.env,{rows}),{processed:3});
 await importLibrary(s.env,{rows});
 assert.deepEqual((await listLibrary(s.env,params(''))).rows,[rows[0],rows[2],rows[1]]);
 assert.deepEqual(s.sql.prepare("SELECT * FROM objects WHERE kind!='library' ORDER BY kind,id").all(),before);
 const updated={...rows[0],text:'新原文',metadata:null};
 await importLibrary(s.env,{rows:[updated]});
 assert.equal((await listLibrary(s.env,params(''))).total,3);
 assert.deepEqual((await listLibrary(s.env,params('library=engine'))).rows,[updated]);
});

test('stable bounded pages, literal text and author searches, counts independent of filters',async()=>{
 const s=setup();
 await importLibrary(s.env,{rows:[row('social','z',{text:'100%_ 原文'}),row('engine','b'),row('engine','a'),row('workbench','x',{author:'@Bob'})]});
 const first=await listLibrary(s.env,params('limit=2'));
 const second=await listLibrary(s.env,params('limit=2&offset=2'));
 assert.deepEqual([...first.rows,...second.rows].map(r=>r.id),['engine:a','engine:b','social:z','workbench:x']);
 assert.deepEqual(first.counts,{engine:2,workbench:1,social:1});
 assert.equal(first.total,4);
 assert.equal((await listLibrary(s.env,params('q=%25_'))).total,1);
 assert.equal((await listLibrary(s.env,params('q=%25'))).total,1);
 assert.equal((await listLibrary(s.env,params('q=alice&library=engine'))).total,2);
 const filtered=await listLibrary(s.env,params('q=@bOb'));
 assert.equal(filtered.total,1);
 assert.deepEqual(filtered.counts,first.counts);
 assert.equal((await listLibrary(s.env,params('library=all&offset=99'))).rows.length,0);
});

test('batch and identity validation happen before writes; 100 rows use one bound JSON value',async()=>{
 const s=setup();
 for(const body of [null,{}, {rows:{}},{rows:[row('engine','1'),row('social','2',{id:'engine:2'})]},{rows:[row('engine','')]},{rows:Array.from({length:101},(_,n)=>row('engine',n))}]){
  await assert.rejects(importLibrary(s.env,body),{status:400});
 }
 assert.equal((await listLibrary(s.env,params(''))).total,0);
 const rows=Array.from({length:100},(_,n)=>row('engine',n));
 assert.deepEqual(await importLibrary(s.env,{rows}),{processed:100});
 assert.equal((await listLibrary(s.env,params('limit=100'))).rows.length,100);
 for(const query of ['library=items','offset=-1','limit=0','limit=101','offset=1.5'])await assert.rejects(listLibrary(s.env,params(query)),{status:400});
});

test('GET is owner-only; import accepts only the existing import bearer',async()=>{
 const s=setup(),ctx={waitUntil(){}};
 const call=(path,init={})=>worker.fetch(new Request('https://workspace.test'+path,init),s.env,ctx);
 for(const token of ['', 'runner-secret','import-secret']){
  const res=await call('/api/library',{headers:token?{Authorization:'Bearer '+token}:{}});
  assert.equal(res.status,401);
 }
 for(const token of ['', 'runner-secret']){
  const res=await call('/api/import/library',{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({rows:[row('engine','1')]})});
  assert.equal(res.status,401);
 }
 const imported=await call('/api/import/library',{method:'POST',headers:{Authorization:'Bearer import-secret'},body:JSON.stringify({rows:[row('engine','1')]})});
 assert.equal(imported.status,200);assert.deepEqual(await imported.json(),{processed:1});
 const session='a'.repeat(64);
 const {hash}=await import('./auth.js');
 s.sql.prepare('INSERT INTO sessions VALUES(?,?)').run(await hash(session),Math.floor(Date.now()/1000)+60);
 const owner=await call('/api/library',{headers:{Cookie:'__Host-xops='+session}});
 assert.equal(owner.status,200);assert.equal((await owner.json()).total,1);
 const ownerImport=await call('/api/import/library',{method:'POST',headers:{Cookie:'__Host-xops='+session},body:'{"rows":[]}'});
 assert.equal(ownerImport.status,401);
});
