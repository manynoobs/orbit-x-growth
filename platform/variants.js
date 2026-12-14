import {familyVariantPlan,readFeedbackState} from './feedback.js';
import {publicationEnabled} from './queue-planner.js';
import {draftFamilyVariant} from './ai.js';

// Inventory stays ready until the existing slot planner assigns its normal times.
export async function enqueueFamilyVariants(env,{now=Date.now()}={}){
 const rows=(await env.DB.prepare("SELECT o.kind,o.id,json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind IN ('accounts','workflows','items')").all()).results||[];
 const values=kind=>rows.filter(r=>r.kind===kind).map(r=>({...JSON.parse(r.data),id:r.id}));
 const accounts=new Map(values('accounts').map(a=>[a.id,a])),items=values('items'),map=new Map(items.map(i=>[i.id,i]));
 const jobs=(await env.DB.prepare("SELECT id,state,created,payload FROM ai_jobs WHERE json_extract(payload,'$.familyVariant')=1").all()).results||[];
 // Failed and unfinished attempts consume their ordinal too. Completed outputs win.
 const daily=new Map();
 for(const job of jobs){
  const data=JSON.parse(job.payload),id='ui:ai:'+job.id,account=data.item.accountId;
  if(Date.parse(job.created)>=now-86400000)daily.set(account,(daily.get(account)||0)+1);
  if(!map.has(id))map.set(id,{...data.item,id,status:job.state});
 }
 const history=[...map.values()],{observations}=await readFeedbackState(env,items,{now}),results=[];
 for(const workflow of values('workflows')){
  const account=accounts.get(workflow.accountId);
  if(account?.role!=='publisher'||!publicationEnabled(workflow,account))continue;
  const scope=i=>i?.accountId===account.id&&i.workflowId===workflow.id&&i.kind==='post';
  const plans=familyVariantPlan(history,observations,{accountId:account.id,workflowId:workflow.id,now,policy:workflow.config?.feedbackPolicy});
  for(const plan of plans){
   // Four fresh tests per account per rolling day, leaving space for new originals.
   if((daily.get(account.id)||0)>=4)break;
   const root=map.get(plan.rootId),parent=map.get(plan.parentId);
   if(!scope(root)||!scope(parent)||root.excluded||root.withdrawn||root.withdrawnAt||parent.excluded||parent.withdrawn||parent.withdrawnAt)continue;
   const result=await draftFamilyVariant(env,{root,parent,plan,workflow,account,now});
   if(result?.queued)daily.set(account.id,(daily.get(account.id)||0)+1);
   if(result)results.push({...result,accountId:account.id,workflowId:workflow.id,...plan});
  }
 }
 return {queued:results.filter(r=>r.queued).length,jobs:results};
}
