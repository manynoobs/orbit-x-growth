import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {readers,readerRunner} from './readers.js';
function setup(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={prepare(query){let args=[];return {bind(...v){args=v;return this},async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}}}}},async batch(q){sql.exec('BEGIN');try{const out=[];for(const s of q)out.push(await s.run());sql.exec('COMMIT');return out}catch(e){sql.exec('ROLLBACK');throw e}}};
 const seed=(kind,v)=>sql.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 const env={DB,AI_SEAL:'test seal',DEEPSEEK_DAILY_LIMIT:'1'};
 seed('workflows',{id:'draft-review',enabled:true,paused:false,schedulerOwner:'platform',accountId:'main_publisher'});
 seed('accounts',{id:'main_publisher',rules:[{find:'舊',replace:'新'}],rulesVersion:1});
 return {env,sql,seed};
}

test('reader onboarding binds role, preserves pending and records matching identity only',async()=>{
 const {env,seed}=setup();seed('accounts',{id:'reader-a',handle:'new_reader',role:'reader'});
 const {reader}=await readers(env,'/api/readers/register',{accountId:'reader-a'});
 assert.equal(reader.status,'pending');assert.match(reader.linuxUser,/^xr_[a-f0-9]{16}$/);
 await assert.rejects(readerRunner(env,'/api/runner/readers/verify',{accountId:'reader-a',actualHandle:'other'}));
 const verified=await readerRunner(env,'/api/runner/readers/verify',{accountId:'reader-a',actualHandle:'@NEW_READER'});
 assert.equal(verified.reader.actualHandle,'new_reader');assert.ok(verified.reader.verifiedAt);
 await readers(env,'/api/readers/remove',{accountId:'reader-a'});
 assert.equal((await readerRunner(env,'/api/runner/readers')).readers[0].status,'removed');
 await assert.rejects(readerRunner(env,'/api/runner/readers/verify',{accountId:'reader-a',actualHandle:'new_reader'}));
});
test('publisher and actual writer cannot receive a reader profile',async()=>{
 const {env,seed}=setup();seed('accounts',{id:'bad',handle:'main_publisher',role:'reader'});
 await assert.rejects(readers(env,'/api/readers/register',{accountId:'bad'}));
 await assert.rejects(readers(env,'/api/readers/register',{accountId:'main_publisher'}));
});
