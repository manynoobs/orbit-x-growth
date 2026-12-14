import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {imported} from './import.js';
import {channels,syncActivity,aggregatedSettings} from './live.js';
import {addBufferLink} from './buffer-links.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec('CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE overrides(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));CREATE TABLE private_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE buffer_links(id TEXT PRIMARY KEY,buffer_account_id TEXT UNIQUE,name TEXT,organizations TEXT,sealed_key TEXT)');
 let statements=0;
 const DB={prepare(query){let args=[];return {bind(...a){args=a;return this},async all(){statements++;return {results:sql.prepare(query).all(...args)}},async first(){statements++;return sql.prepare(query).get(...args)},async run(){statements++;return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(stmts){sql.exec('BEGIN');try{const out=[];for(const s of stmts)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 return {env:{DB,BUFFER_API_KEY:'stub'},seed:(kind,r)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,r.id,JSON.stringify(r)),rows:kind=>sql.prepare('SELECT data FROM objects WHERE kind=?').all(kind).map(r=>JSON.parse(r.data)),sql,count:()=>statements};
}
const snapshot=items=>({items,syncedAt:'2026-12-03T01:00:00Z',settings:{sourceHealth:{buffer:{status:'ok'},'github-workflows':{status:'ok'}}}});
test('actual 100+30 manifests import with three bound values per collection; older snapshot cannot replace source',async()=>{
 const s=setup(),rows=[];
 for(const [file,wf] of [['posts.json','buffer-hourly'],['social30.json','social30']]){
  const source=JSON.parse(readFileSync(new URL('../'+file,import.meta.url)));
  assert.equal(source.length,wf==='social30'?30:100);
  for(const p of source)rows.push({id:wf+':'+p.number,accountId:'main_publisher',workflowId:wf,kind:'post',text:p.text,dueAt:p.due,bufferPostId:p.publishedId,status:'waiting'});
 }
 await imported(s.env,snapshot(rows));assert.equal(s.rows('items').length,130);assert.equal(s.count(),3);
 assert.equal((await imported(s.env,{...snapshot([]),syncedAt:'2026-12-02T00:00:00Z'})).skipped,'older');assert.equal(s.rows('items').length,130);
});
test('later manifest enriches Buffer-only identity without dropping provenance, org, sent state or overlays',async()=>{
 const s=setup();s.seed('accounts',{id:'a',organizationId:'org'});
 s.seed('items',{id:'buffer:p',accountId:'a',kind:'post',workflowId:'buffer-other:a',bufferPostId:'p',status:'sent',text:'live',url:'https://x.com/a/status/1',sourceUrl:'source',sourceText:'original',providerUpdatedAt:'2026-12-03T02:00:00Z',evidence:[{source:'buffer',id:'p'}]});
 s.sql.prepare('INSERT INTO overrides VALUES(?,?,?)').run('items','buffer:p',JSON.stringify({note:'keep'}));
 await imported(s.env,{...snapshot([{id:'flow:1',accountId:'a',kind:'post',workflowId:'flow',bufferPostId:'p',status:'waiting',text:'old',sourceUrl:null,evidence:[{source:'posts.json',number:1}]}]),accounts:[{id:'a',organizationId:null}]});
 const [r]=s.rows('items');assert.equal(r.id,'buffer:p');assert.equal(r.status,'sent');assert.equal(r.text,'live');assert.equal(r.workflowId,'flow');assert.equal(r.sourceUrl,'source');assert.equal(r.evidence.length,2);assert.equal(s.rows('accounts')[0].organizationId,'org');assert.match(s.sql.prepare('SELECT data FROM overrides').get().data,/keep/);
});
test('failed source still imports archive metadata and never demotes sent delivery',async()=>{
 const s=setup();s.seed('items',{id:'flow:1',status:'sent',sentAt:'2026-12-01',text:'sent',accountId:'a',kind:'post'});
 const p=snapshot([{id:'flow:1',status:'waiting',text:'old',accountId:'a',kind:'post',sourceUrl:'provenance'}]);p.settings.sourceHealth.buffer.status='unavailable';
 await imported(s.env,p);assert.equal(s.rows('items')[0].status,'sent');assert.equal(s.rows('items')[0].sourceUrl,'provenance');
});
test('batch import rolls back all collections on failure',async()=>{
 const s=setup();s.sql.exec("CREATE TRIGGER reject_import BEFORE INSERT ON objects WHEN NEW.kind='settings' BEGIN SELECT RAISE(ABORT,'fail'); END");
 await assert.rejects(imported(s.env,snapshot([{id:'one'}])));assert.equal(s.rows('items').length,0);
});
test('multiaccount refresh is read-only, grouped atomic writes, cached, retains counts on partial source failure',async()=>{
 const s=setup(),calls=[];delete s.env.BUFFER_API_KEY;s.env.AI_SEAL='test-only-encryption-key';
 globalThis.fetch=async(url,opts)=>{const id=opts.headers.Authorization.endsWith('aaaaaaaaaaaa')?'a':'b';return {ok:true,json:async()=>({data:{account:{id:'buffer-'+id,organizations:[{id:'org'+(id==='a'?'1':'2')}]}}})}};
 const links={};for(const [id,org] of [['a','org1'],['b','org2']]){
  links[id]=await addBufferLink(s.env,{name:id,key:id.repeat(12)});
  s.seed('accounts',{id,handle:id,channelId:id,organizationId:org,bufferConnectionId:links[id].id});
 }
 const manifest=JSON.parse(readFileSync(new URL('../social30.json',import.meta.url)))[0];
 globalThis.fetch=async(url,opts)=>{
  const {query,variables}=JSON.parse(opts.body);calls.push({query,variables});assert.ok(query.startsWith('query'));
  const credential=opts.headers.Authorization.endsWith('aaaaaaaaaaaa')?'a':'b';
  let data;if(query.includes('organizations'))data={account:{organizations:[{id:credential==='a'?'org1':'org2'}]}};
  else if(query.includes('Channels')){const id=variables.input.organizationId==='org1'?'a':'b';data={channels:[{id,name:id,service:'twitter'}]};}
  else {const id=variables.input.filter.channelIds[0];assert.equal(id,credential);data={posts:{edges:Array.from({length:id==='a'?130:1},(_,i)=>({node:{id:`${id}${i}`,channelId:id,text:manifest.text,status:'sent',dueAt:manifest.due,sentAt:'2026-12-01T00:00:00Z'}})),pageInfo:{hasNextPage:false}}};}
  return {ok:true,json:async()=>({data})};
 };
 const result=await syncActivity(s.env);assert.equal(result.updated,131);assert.equal(s.rows('items').length,131);assert.ok(s.count()<65);assert.equal(calls.length,6);
 await syncActivity(s.env);assert.equal(calls.length,6);
 // A newly due post bypasses the long history cache only for its own account.
 s.seed('items',{id:'due-a',accountId:'a',kind:'post',status:'scheduled',dueAt:new Date(Date.now()-60000).toISOString()});
 s.sql.prepare("UPDATE objects SET data=json_set(data,'$.lastAttemptAt',?) WHERE kind='settings' AND id IN ('live:a','live:b')").run(new Date(Date.now()-6*60000).toISOString());
 await syncActivity(s.env);assert.equal(calls.length,7);assert.deepEqual(calls.at(-1).variables.input.filter.channelIds,['a']);
 await syncActivity(s.env);assert.equal(calls.length,7);
 s.sql.exec("DELETE FROM objects WHERE kind='items' AND id='due-a'");
 assert.equal((await aggregatedSettings(s.env)).sourceHealth.a.status,'ok');
 // A forced attempt after its cooldown may fail: prior 131 observations survive.
 s.sql.exec("UPDATE objects SET data=json_set(data,'$.lastAttemptAt','2000-01-01') WHERE kind='settings'");
 globalThis.fetch=async()=>{throw Error('offline')};
 const failed=await syncActivity(s.env,true);assert.equal(failed.partial,true);assert.equal(s.rows('items').length,131);
});
test('manifest account aliases reuse existing connection account and preserve its linkage',async()=>{
 const s=setup();s.seed('accounts',{id:'custom',channelId:'channel',organizationId:'org',bufferConnectionId:'private-link'});
 await imported(s.env,{...snapshot([{id:'batch:1',accountId:'incoming',kind:'post',status:'waiting'}]),accounts:[{id:'incoming',channelId:'channel',organizationId:null,bufferConnectionId:'private-link'}],workflows:[{id:'batch',accountId:'incoming'}]});
 assert.equal(s.rows('accounts').length,1);assert.equal(s.rows('accounts')[0].id,'custom');assert.equal(s.rows('accounts')[0].bufferConnectionId,'private-link');assert.equal(s.rows('items')[0].accountId,'custom');assert.equal(s.rows('workflows')[0].accountId,'custom');
});
test('new publisher without Buffer connection never inherits legacy credential',async()=>{
 const s=setup(),requests=[];s.seed('accounts',{id:'new',handle:'new',channelId:'channel',organizationId:'org'});
 globalThis.fetch=async(url,opts)=>{const body=JSON.parse(opts.body);requests.push(body);return {ok:true,json:async()=>({data:body.query.includes('organizations')?{account:{organizations:[{id:'org'}]}}:{channels:[{id:'channel',name:'new',service:'twitter'}]}})}};
 const result=await syncActivity(s.env);assert.equal(result.sourceHealth.new.status,'unavailable');assert.equal(s.rows('items').length,0);assert.ok(requests.every(r=>!r.query.includes('query Posts')));
});

test('aggregatedSettings suppresses obsolete unavailable local keys and active twitter-cli suppresses replies warning',async()=>{
 const s=setup();
 s.seed('settings',{id:'import',syncedAt:'2026-12-06T00:00:00Z',sourceHealth:{buffer:{status:'ok'},'manifest-provenance':{status:'unavailable'},'comment-state':{status:'unavailable'},promo:{status:'unavailable'}}});
 s.seed('workflows',{id:'promo',accountId:'main_publisher',enabled:false,paused:true});
 s.seed('workflows',{id:'x-comments',accountId:'main_publisher',type:'x-comments',commentTransport:'twitter-cli',schedulerOwner:'platform',enabled:true,paused:false});
 s.seed('accounts',{id:'main_publisher',handle:'main_publisher',role:'publisher'});
 const agg=await aggregatedSettings(s.env);
 assert.equal(agg.sourceHealth['manifest-provenance'],undefined);
 assert.equal(agg.sourceHealth['comment-state'],undefined);
 assert.equal(agg.sourceHealth.promo,undefined);
 assert.equal(agg.partial,false);
 const syncResult=await syncActivity(s.env,true);
 assert.equal(syncResult.sourceHealth.replies.status,'ok');
});
