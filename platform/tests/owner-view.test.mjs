import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {ownerView} from '../worker.js';

test('historical generated replies show the source thread and count once in review',()=>{
  const source={id:'review:123',accountId:'a',workflowId:'r',kind:'reply',status:'review',text:'',parentText:'原文',parentUrl:'https://x.com/i/status/123',directReplies:[{id:'4',body:'留言'}]};
  const item={id:'ui:ai:auto:review:123',accountId:'a',workflowId:'r',status:'review',text:'草稿'};
  const run={id:'ai:auto:review:123',itemId:source.id,lease:'private',until:'private',config:{unused:'snapshot'}};
  const view=ownerView({items:[source,item],runs:[run]});
  assert.equal(view.items.length,1);
  assert.deepEqual(view.items[0].directReplies,source.directReplies);
  assert.equal(view.items[0].sourceUrl,source.parentUrl);
  assert.deepEqual(view.runs,[{id:run.id,itemId:source.id}]);
  assert.equal(source.text,'');
  assert.equal(2,ownerView({items:[{...source,text:'手改稿'},item],runs:[run]}).items.length);
  assert.equal(2,ownerView({items:[source,{...item,accountId:'other'}],runs:[run]}).items.length);
});

const dashboard=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const htmlShell=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');

test('minimalist dashboard removes commenting UI, keeps clean 4-tab nav, and exposes parameter sliders',()=>{
  assert.doesNotMatch(dashboard,/data-comment-cli|x-comments|commentSetup/);
  assert.doesNotMatch(htmlShell,/留言|排程日曆|執行記錄|系統設定/);
  assert.match(htmlShell,/data-page="home"/);
  assert.match(htmlShell,/data-page="queue"/);
  assert.match(htmlShell,/data-page="accounts"/);
  assert.match(htmlShell,/data-page="library"/);
  assert.match(dashboard,/type="range" name="dailyLimit"/);
  assert.match(dashboard,/type="range" name="intervalMinutes"/);
  assert.match(dashboard,/account-apply-flow/);
  assert.match(dashboard,/withdraw-exclude/);
});

test('dashboard distinguishes Buffer vs X sent states and computes valid peak slots for sliders',()=>{
  const ctx=runInNewContext(dashboard+';({statuses,workflowSupportsRunNow,computePeakSlots,speedLabel})',{URL});
  assert.equal(ctx.statuses.scheduled,'已排進 Buffer');
  assert.equal(ctx.statuses.sent,'X 已發出');
  assert.notEqual(ctx.statuses.ready,ctx.statuses.waiting);
  assert.notEqual(ctx.statuses.waiting,ctx.statuses.scheduled);
  assert.equal(ctx.workflowSupportsRunNow({id:'buffer-hourly',type:'buffer-hourly',enabled:true,paused:false,schedulerOwner:'platform'}),false);
  assert.deepEqual([...ctx.computePeakSlots(5,8,23)],['09:15','12:20','17:45','20:20','22:15']);
  const eight=ctx.computePeakSlots(8,8,22);
  assert.equal(eight.length,8);
  assert.ok(eight.every(s=>/^([01]\d|2[0-3]):[0-5]\d$/.test(s)));
  assert.equal(ctx.speedLabel(45),'極速衝量');
  assert.equal(ctx.speedLabel(120),'黃金平衡');
  assert.equal(ctx.speedLabel(180),'穩健自然');
});
