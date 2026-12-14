import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {runner} from './runner.js';
import worker from './worker.js';
import {readCollection} from './ops.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){sql.exec('BEGIN');try{const out=[];for(const s of q)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 const seed=(kind,v)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 const env={DB,AI_SEAL:'test seal',DEEPSEEK_DAILY_LIMIT:'1'};
 seed('workflows',{id:'draft-review',enabled:true,paused:false,schedulerOwner:'platform',accountId:'main_publisher'});
 seed('accounts',{id:'main_publisher',handle:'@main_publisher',rules:[{find:'舊',replace:'新'}],rulesVersion:1});
 return {env,sql,seed};
}

const path='/api/runner/account-cli-identity';
test('identity resolves handle, stores only public fields, and preserves account settings',async()=>{
 const {env,sql,seed}=setup();seed('accounts',{id:'ui:second',handle:'@archived_account',channelId:'buffer',role:'publisher'});
 sql.prepare("INSERT INTO overrides VALUES('accounts','ui:second',?)").run(JSON.stringify({name:'kept'}));
 const result=await runner(env,path,{expectedHandle:'archived_account',status:'verified',username:'archived_account',userId:'1234567890123456789',cookie:'secret',replyEnabled:true});
 assert.equal(result.accountId,'ui:second');assert.equal(result.cliIdentity.status,'verified');assert.ok(Number.isFinite(Date.parse(result.cliIdentity.checkedAt)));
 assert.deepEqual(Object.keys(result.cliIdentity).sort(),['expectedHandle','status','username','userId','checkedAt'].sort());
 const a=(await readCollection(env,'accounts')).find(a=>a.id==='ui:second');assert.equal(a.name,'kept');assert.equal(a.channelId,'buffer');assert.equal(a.replyEnabled,undefined);
 await runner(env,path,{expectedHandle:'archived_account',status:'unavailable'});
 const last=(await readCollection(env,'accounts')).find(a=>a.id==='ui:second').cliIdentity;
 assert.equal(last.status,'unavailable');assert.equal(last.username,undefined);assert.equal(last.userId,undefined);
});
test('verified requires matching handle and numeric public identity',async()=>{
 const {env}=setup();
 for(const [username,userId,status] of [['main_publisher','123','verified'],['other','123','mismatch'],['main_publisher','oops','unavailable'],['main_publisher','0','unavailable'],[undefined,'123','unavailable'],['main_publisher',123,'verified'],['main_publisher',9007199254740992,'unavailable']]){
  assert.equal((await runner(env,path,{expectedHandle:'main_publisher',status:'verified',username,userId})).cliIdentity.status,status);
 }
 await assert.rejects(runner(env,path,{expectedHandle:'other',status:'verified'}),e=>e.status===409);
 await assert.rejects(runner(env,path,{expectedHandle:'archived_account',status:'verified'}),e=>e.status===409);
 await assert.rejects(runner(env,path,{expectedHandle:'main_publisher',status:'bad'}),e=>e.status===400);
});
test('endpoint requires runner auth and POST',async()=>{
 const {env}=setup();env.RUNNER_TOKEN='test-runner';env.PLATFORM_SYNC_TOKEN='test-sync';
 const body={expectedHandle:'main_publisher',status:'verified',username:'main_publisher',userId:'123'};
 for(const token of ['', 'test-sync','wrong']){
  const response=await worker.fetch(new Request('https://example.test'+path,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)}),env,{});assert.equal(response.status,401);
 }
 assert.equal((await worker.fetch(new Request('https://example.test'+path,{headers:{Authorization:'Bearer test-runner'}}),env,{})).status,401);
 const response=await worker.fetch(new Request('https://example.test'+path,{method:'POST',headers:{Authorization:'Bearer test-runner'},body:JSON.stringify(body)}),env,{});
 assert.equal(response.status,200);assert.equal((await response.json()).cliIdentity.status,'verified');
});
test('minimalist accounts view focuses on Buffer publisher accounts without legacy CLI chrome',()=>{
 const src=readFileSync(new URL('./public/app.js',import.meta.url),'utf8');
 assert.match(src,/add-account-flow-form/);
 assert.match(src,/data-apply-existing/);
 assert.doesNotMatch(src,/accountCliIdentity|data-comment-cli/);
});

test('new bound writer can verify while readers and ambiguous handles are excluded',async()=>{
 const {env,seed}=setup();
 seed('accounts',{id:'new',handle:'@New_Writer',role:'publisher'});
 const result=await runner(env,path,{expectedHandle:'@NEW_WRITER',status:'verified',username:'new_writer',userId:'42'});
 assert.equal(result.accountId,'new');assert.equal(result.cliIdentity.status,'verified');assert.equal(result.cliIdentity.expectedHandle,'new_writer');
 seed('accounts',{id:'reader',handle:'other_reader',role:'reader'});
 seed('accounts',{id:'legacy_reader',handle:'legacy_reader',role:'publisher'});
 for(const expectedHandle of ['other_reader','legacy_reader','../bad'])await assert.rejects(runner(env,path,{expectedHandle,status:'unavailable'}),e=>e.status===400);
 seed('accounts',{id:'duplicate',handle:'new_writer',role:'publisher'});
 await assert.rejects(runner(env,path,{expectedHandle:'new_writer',status:'unavailable'}),e=>e.status===409);
});
