import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {device} from '../device.js';
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE private_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL)');
 return {AI_SEAL:'offline-test-seal',DB:{prepare(sql){return {bind(...args){return {async first(){return db.prepare(sql).get(...args)||null;},async run(){const r=db.prepare(sql).run(...args);return {meta:{changes:Number(r.changes)}};}};}};}},db};
}
test('atomic start/claim, sealed challenge, owner status, connected clears secret',async()=>{
 const env=fixture();
 await Promise.all(Array.from({length:8},()=>device(env,'/api/device/start')));
 const results=await Promise.all(Array.from({length:8},()=>device(env,'/api/runner/device')));
 const jobs=results.filter(r=>r.job);assert.equal(jobs.length,1);
 const claim=jobs[0].job.claim;
 await device(env,'/api/runner/device',{claim,state:'pending',url:'https://auth.openai.com/codex/device',code:'AAAA-BBBB'});
 const stored=env.db.prepare('SELECT value FROM private_settings').get().value;
 assert.ok(!stored.includes('AAAA-BBBB'));assert.ok(!stored.includes('auth.openai.com'));
 assert.deepEqual((await device(env,'/api/device/status')).code,'AAAA-BBBB');
 await assert.rejects(device(env,'/api/runner/device',{claim:'wrong',state:'connected'}));
 await device(env,'/api/runner/device',{claim,state:'connected'});
 assert.deepEqual(await device(env,'/api/device/status'),{state:'connected'});
 assert.ok(!env.db.prepare('SELECT value FROM private_settings').get().value.includes('secret'));
});
test('rejects untrusted link, expires challenge and prevents stale completion',async()=>{
 const env=fixture();await device(env,'/api/device/start');
 const {job}=await device(env,'/api/runner/device');
 await assert.rejects(device(env,'/api/runner/device',{claim:job.claim,state:'pending',url:'https://auth.openai.com.evil.test/device',code:'AAAA-BBBB'}));
 await device(env,'/api/runner/device',{claim:job.claim,state:'pending',url:'https://auth.openai.com/codex/device',code:'AAAA-BBBB'});
 env.db.prepare("UPDATE private_settings SET value=json_set(value,'$.expiresAt',0)").run();
 const r=await device(env,'/api/device/status');assert.equal(r.state,'expired');assert.equal(r.code,undefined);
 await assert.rejects(device(env,'/api/runner/device',{claim:job.claim,state:'connected'}));
 assert.equal((await device(env,'/api/device/start')).state,'waiting');
});
