import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {scoreSocialSource,enqueuePostingSources} from './posting-sources.js';
import {validSocialReply,cleanReplyText,shortReplyChoices} from './short-replies.js';
import {scoreCommentTarget} from './comment-service.js';
import {ai} from './ai.js';
import {cliOwnerAction,cliRunner} from './comment-cli.js';
import {feedbackSummary,familyVariantPlan,FEEDBACK_POLICY} from './feedback.js';
import {action} from './ops.js';
import {socialStock,socialBatchId} from './social-stock.js';

function makeDb(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 const DB={
  prepare(query){
   let args=[];
   return {
    bind(...v){args=v;return this;},
    async first(){return sql.prepare(query).get(...args);},
    async all(){return {results:sql.prepare(query).all(...args)};},
    async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}
   };
  },
  async batch(q){const out=[];for(const s of q)out.push(await s.run());return out;}
 };
 const seed=(kind,v)=>sql.prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?)').run(kind,v.id,JSON.stringify(v));
 return {sql,env:{DB,AI_SEAL:'fixture-seal',BUFFER_API_KEY:'fixture-key',LEGACY_COMMENTS_DISABLED:'verified'},seed};
}

test('scoreSocialSource ranks viral airy timeless sources above stale weekday posts',()=>{
 const now=Date.parse('2026-12-12T04:00:00Z');
 const viral=scoreSocialSource({
  views:8500,replies:42,likes:120,reposts:12,
  postedAt:'2026-12-11T10:00:00Z',
  text:'今天继续出摊交朋友\n\n看到这篇的蓝V活人来打个招呼吧？\n\n#蓝V互关 #蓝V交友 #浇朋友 #蓝V新人 #互关'
 },now);
 const mediocre=scoreSocialSource({
  views:320,replies:1,likes:2,reposts:0,
  postedAt:'2026-10-01T10:00:00Z',
  text:'星期天晚上好，出晚摊交朋友 #蓝V互关 #蓝V交友 #浇朋友 #蓝V新人 #互关'
 },now);
 assert.ok(viral>mediocre+10,`expected viral (${viral}) >> mediocre (${mediocre})`);
});

test('enqueuePostingSources picks highest-scored sources and diversifies authors',async()=>{
 const {env,sql,seed}=makeDb();
 seed('accounts',{id:'main_publisher',handle:'main_publisher',role:'publisher',channelId:'c1',queueLimit:2});
 seed('workflows',{id:'buffer-hourly',type:'buffer-hourly',accountId:'main_publisher',enabled:true,schedulerOwner:'platform',config:{sourceLibrary:'social',timezone:'Asia/Hong_Kong'}});
 seed('library',{id:'social:1',library:'social',views:310,replies:0,likes:1,text:'星期天晚上好来互关 #蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关',author:'a1',sourceId:'1',url:'https://x.com/a1/status/1',capturedAt:'2026-12-12T01:00:00Z'});
 seed('library',{id:'social:2',library:'social',views:12000,replies:60,likes:140,text:'今天继续出摊！\n\n活人来留个脚印交朋友？\n\n#蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关',author:'viral1',sourceId:'2',url:'https://x.com/viral1/status/2',postedAt:'2026-12-11T18:00:00Z',capturedAt:'2026-12-11T20:00:00Z'});
 seed('library',{id:'social:3',library:'social',views:11000,replies:55,likes:130,text:'周末也在认真玩推！\n\n同频蓝V欢迎来认识一下\n\n#蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关',author:'viral1',sourceId:'3',url:'https://x.com/viral1/status/3',postedAt:'2026-12-11T17:00:00Z',capturedAt:'2026-12-11T19:00:00Z'});
 seed('library',{id:'social:4',library:'social',views:10500,replies:50,likes:125,text:'新的一天继续出摊\n\n来浇个真诚朋友呀\n\n#蓝V交友 #蓝V互关 #蓝V新人 #浇朋友 #互关',author:'viral2',sourceId:'4',url:'https://x.com/viral2/status/4',postedAt:'2026-12-11T16:00:00Z',capturedAt:'2026-12-11T18:00:00Z'});
 assert.equal((await enqueuePostingSources(env)).queued,2);
 const picked=sql.prepare('SELECT payload FROM ai_jobs').all().map(r=>JSON.parse(r.payload).item.sourceLibraryId);
 assert.deepEqual(picked.sort(),['social:2','social:4']);
});

test('validSocialReply accepts warm contextual replies and rejects spam, hashtags, lies, or links',()=>{
 assert.ok(shortReplyChoices({}).includes('活人在此'));
 assert.ok(validSocialReply('活人在此',{}));
 assert.ok(validSocialReply('来串门啦，这文案很有意思！',{}));
 assert.ok(validSocialReply('「欢迎新蓝V，一起慢慢玩呀」',{}));
 assert.equal(cleanReplyText('「欢迎新蓝V」'),'欢迎新蓝V');
 assert.equal(validSocialReply('SKIP',{}),false);
 assert.equal(validSocialReply('已关必回 #蓝V互关',{}),false);
 assert.equal(validSocialReply('来看看 https://example.com',{}),false);
 assert.equal(validSocialReply('@someone 私信领券',{}),false);
 assert.equal(validSocialReply('你好\n换行',{}),false);
 assert.equal(validSocialReply('这是一条超过二十六个字符长度限制的超级长长长长长长长评论文本不通过',{}),false);
});

test('scoreCommentTarget strongly prefers fresh sweet-spot blue-V originals and CLI accepts contextual reply',async()=>{
 const now=Date.parse('2026-12-12T04:00:00Z');
 const freshScore=scoreCommentTarget({views:1200,replies:8,postedAt:'2026-12-12T02:30:00Z',text:'今天出摊认识蓝V朋友'},now);
 const oldScore=scoreCommentTarget({views:12000,replies:200,postedAt:'2026-10-01T02:30:00Z',text:'老帖子出摊'},now);
 assert.ok(freshScore>oldScore+30,`expected fresh (${freshScore}) >> old (${oldScore})`);

 const {env,sql,seed}=makeDb();
 seed('accounts',{id:'main_publisher',handle:'main_publisher',channelId:'c',organizationId:'o'});
 seed('workflows',{id:'x-comments',accountId:'main_publisher',enabled:true,paused:false,schedulerOwner:'platform',config:{quietHours:''}});
 await cliOwnerAction(env,{action:'comments-cli-connect',userId:'42',providerAuthorized:true,unattendedAuthorized:true,aiRepliesAuthorized:true});
 const p=await cliRunner(env,'/api/runner/comments-cli/prepare');
 await cliRunner(env,'/api/runner/comments-cli/verified',{generation:p.generation,user:{id:'42',username:'main_publisher'}});
 sql.prepare("UPDATE overrides SET data=json_patch(data,?) WHERE kind='workflows'").run('{"enabled":true,"paused":false}');
 seed('library',{id:'social:901',library:'social',sourceId:'901',author:'olduser',text:'很早之前来互关 #蓝V互关',url:'https://x.com/olduser/status/901',views:5000,replies:120,metadata:{blueVerified:true},postedAt:'2026-09-01T00:00:00Z',capturedAt:new Date().toISOString()});
 seed('library',{id:'social:902',library:'social',sourceId:'902',author:'freshuser',text:'刚出摊找朋友聊天，来互关 #蓝V交友',url:'https://x.com/freshuser/status/902',views:900,replies:6,metadata:{blueVerified:true},postedAt:new Date(Date.now()-3600000).toISOString(),capturedAt:new Date().toISOString()});
 const cycle=await cliRunner(env,'/api/runner/comments-cli/cycle');
 const body={...cycle,user:cycle.expected,threads:[]};
 const first=await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 assert.equal(first.result.drafted,1);
 const selected=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='items' AND id='x-original:main_publisher:902'").get().data);
 assert.equal(selected.sourceLibraryId,'social:902');
 // Draft with a warm contextual reply via Gemini runner flow
 await ai(env,'/api/runner/heartbeat',{healthy:true,provider:'Gemini'});
 const {job}=await ai(env,'/api/runner/claim',{provider:'Gemini'});
 assert.ok(job);
 const finished=await ai(env,'/api/runner/finish',{...job,text:'「刚开摊就来串门啦，认识一下」',model:'gemini-2.5-flash'});
 assert.equal(finished.ok,true);
 // Fast-forward irregular comment timing so ingest can reserve immediately
 sql.prepare("INSERT OR REPLACE INTO objects VALUES('settings',?,?)").run('x-comment-timing:main_publisher:902',JSON.stringify({id:'x-comment-timing:main_publisher:902',generation:selected.generation,dueAt:new Date(Date.now()-60000).toISOString()}));
 const second=await cliRunner(env,'/api/runner/comments-cli/ingest',body);
 assert.equal(second.task?.text,'刚开摊就来串门啦，认识一下');
 await cliRunner(env,'/api/runner/comments-cli/authorize',{...body,...second.task});
 const receipt=await cliRunner(env,'/api/runner/comments-cli/receipt',{...second.task,publishedId:'777888'});
 assert.equal(receipt.status,'sent');
});

test('feedback policy override accelerates winner compounding without changing global defaults',()=>{
 assert.equal(FEEDBACK_POLICY.minTotalSamples,12);
 const now=Date.parse('2026-12-12T00:00:00Z'),at=h=>new Date(now+h*3600000).toISOString();
 const items=[...Array.from({length:5},(_,n)=>({id:'b'+n,accountId:'a',workflowId:'buffer-hourly',kind:'post',status:'sent',sentAt:at(-13),text:'t'+n})),{id:'win',accountId:'a',workflowId:'buffer-hourly',kind:'post',status:'sent',sentAt:at(-13),text:'winner'}];
 const obs=[...Array.from({length:5},(_,n)=>({itemId:'b'+n,accountId:'a',workflowId:'buffer-hourly',assignedAt:at(-14),source:'x-public',metric:'impressions',measuredAt:at(-1),value:100})),{itemId:'win',accountId:'a',workflowId:'buffer-hourly',assignedAt:at(-14),source:'x-public',metric:'impressions',measuredAt:at(-1),value:900}];
 assert.equal(feedbackSummary(items,obs,{accountId:'a',workflowId:'buffer-hourly',now}).ready,false);
 const fastPolicy={minTotalSamples:6,minSamples:2,highWeight:3};
 const summary=feedbackSummary(items,obs,{accountId:'a',workflowId:'buffer-hourly',now,policy:fastPolicy});
 assert.equal(summary.ready,true);
 assert.equal(summary.families.find(f=>f.rootId==='win').weight,3);
 assert.equal(familyVariantPlan(items,obs,{accountId:'a',workflowId:'buffer-hourly',now,policy:fastPolicy}).length,2);
});

test('account-apply-flow clones buffer-hourly for a new or existing publisher and supports slider config & withdraw-exclude',async()=>{
 const {env,seed}=makeDb();
 env.ALLOW_BUFFER_WRITES='enabled';
 seed('accounts',{id:'main_publisher',handle:'main_publisher',role:'publisher',channelId:'ch1',organizationId:'org1',bufferConnectionId:'legacy'});
 seed('accounts',{id:'second',handle:'secondacc',role:'publisher',channelId:'ch2',organizationId:'org2',bufferConnectionId:'conn2'});
 seed('workflows',{id:'buffer-hourly',type:'buffer-hourly',accountId:'main_publisher',enabled:true,paused:false,schedulerOwner:'platform',configVersion:1,config:{sourceLibrary:'social',dailyLimit:5,intervalMinutes:120,startHour:8,endHour:23,sourceQueueTarget:10,timezone:'Asia/Hong_Kong',instructions:'留白排版'}});
 const applied=await action(env,{action:'account-apply-flow',accountId:'second',enableNow:true,configPatch:{dailyLimit:8,intervalMinutes:60,sourceQueueTarget:12,scheduleSlots:['09:15','11:20','13:25','15:10','17:35','19:20','20:45','22:15']}});
 assert.equal(applied.workflow.accountId,'second');
 assert.equal(applied.workflow.type,'buffer-hourly');
 assert.equal(applied.workflow.enabled,true);
 assert.equal(applied.workflow.config.sourceLibrary,'social');
 assert.equal(applied.workflow.config.dailyLimit,8);
 assert.equal(applied.workflow.config.intervalMinutes,60);
 assert.equal(applied.workflow.config.sourceQueueTarget,12);
 // Updating slider params via workflow-config persists sourceQueueTarget and bumps version
 const updated=await action(env,{action:'workflow-config',id:applied.workflow.id,version:1,patch:{dailyLimit:6,intervalMinutes:90,sourceQueueTarget:15}});
 assert.equal(updated.version,2);
 assert.equal(updated.workflow.config.sourceQueueTarget,15);
 // Duplicate apply rejected cleanly
 await assert.rejects(action(env,{action:'account-apply-flow',accountId:'second'}),{status:409});
 // withdraw-exclude removes local drafts cleanly
 seed('items',{id:'draft-old',accountId:'second',workflowId:applied.workflow.id,kind:'post',status:'ready',text:'舊草稿',schedulerOwner:'platform'});
 const removed=await action(env,{action:'withdraw-exclude',ids:['draft-old']});
 assert.equal(removed.removed,1);
 assert.equal(removed.items[0].status,'excluded');
});

test('socialStock accepts isolated non-publisher captureReader provenance like reader_beta',async()=>{
 const {env,sql}=makeDb();
 const res=await socialStock(env,{action:'import',batchId:socialBatchId(),rows:[{
  sourceId:'999888777',author:'bluefriend',text:'今天出摊认识蓝V朋友 #蓝V交友 #蓝V互关',
  views:1500,likes:30,replies:8,metadata:{blueVerified:true,captureReader:'reader_beta'}
 }]});
 assert.equal(res.added,1);
 const stored=JSON.parse(sql.prepare("SELECT data FROM objects WHERE kind='library' AND id='social:999888777'").get().data);
 assert.equal(stored.metadata.captureReader,'reader_beta');
 assert.equal(stored.origin,'twitter-cli @reader_beta');
});

test('Day-1 New Blue-V launchBoost prioritizes new-blue-v sources and injects 15-post launch angle instructions',async()=>{
 const {env,sql,seed}=makeDb();
 seed('accounts',{id:'second_publisher',handle:'SecondPublisher',role:'publisher',channelId:'ch-bc',queueLimit:10});
 seed('workflows',{id:'wf-bc',type:'buffer-hourly',accountId:'second_publisher',enabled:true,paused:false,schedulerOwner:'platform',config:{sourceLibrary:'social',dailyLimit:5,launchBoost:{enabled:true,totalPosts:15,theme:'new-blue-v-day1'}}});
 seed('library',{id:'social:normal',library:'social',views:3000,replies:10,likes:30,text:'今天继续出摊交朋友\n\n活人来互关\n\n#蓝V交友 #蓝V互关 #浇朋友 #蓝V新人 #互关',author:'u1',sourceId:'101',url:'https://x.com/u1/status/101',capturedAt:'2026-12-12T01:00:00Z'});
 seed('library',{id:'social:day1',library:'social',views:1800,replies:15,likes:40,text:'刚开通蓝V第一天！\n\n蓝V新人来报个到，求第一批活人互关！\n\n#蓝V新人 #蓝V互关 #蓝V交友 #浇朋友 #互关',author:'u2',sourceId:'102',url:'https://x.com/u2/status/102',capturedAt:'2026-12-12T01:00:00Z'});
 assert.equal((await enqueuePostingSources(env)).queued,2);
 const jobs=sql.prepare('SELECT payload FROM ai_jobs ORDER BY created').all().map(r=>JSON.parse(r.payload));
 assert.equal(jobs[0].item.sourceLibraryId,'social:day1');
 assert.equal(jobs[0].item.launchPostNumber,1);
 assert.match(jobs[0].instructions,/藍V新人開通第一天主題/);
 assert.match(jobs[0].instructions,/刚开通蓝V第一天/);
 assert.equal(jobs[1].item.launchPostNumber,2);
});
