// Persist eligibility once: cron polls must not keep moving the reply into the future.
const hash=value=>{let n=2166136261;for(const c of value)n=Math.imul(n^c.charCodeAt(0),16777619);return n>>>0;};
export const commentDelaySeconds=(accountId,inboundId)=>90+hash(accountId+':'+inboundId)%421;
const stamp=value=>Date.parse(value)||0;
async function commentPostDue(env,accountId,at,key){
 const rows=await env.DB.prepare(`WITH posts AS (
   SELECT json_patch(o.data,coalesce(v.data,'{}')) p FROM objects o LEFT JOIN overrides v USING(kind,id)
   WHERE o.kind='items' AND json_extract(o.data,'$.kind')='post'
 ), times AS (
   SELECT p->>'$.accountId' account,CASE WHEN p->>'$.status'='sent' THEN p->>'$.sentAt' ELSE p->>'$.dueAt' END scheduled
   FROM posts WHERE p->>'$.status' IN ('sent','waiting','scheduled','sending')
 ) SELECT account,scheduled FROM times WHERE julianday(scheduled)>=julianday(?) ORDER BY julianday(scheduled)`).bind(new Date(at-480000).toISOString()).all();
 const after=(300+hash(key)%181)*1000;
 let due=at;
 for(const row of rows.results){
  const post=stamp(row.scheduled),own=row.account===accountId;
  const before=own?330000:90000,margin=own?after:90000;
  if(due>=post-before&&due<post+margin)due=post+margin;
 }
 return due;
}
export async function commentDue(env,account,item,latest,gap){
 const id='x-comment-timing:'+account.id+':'+item.inboundId,key=account.id+':'+item.inboundId;
 const delay=commentDelaySeconds(account.id,item.inboundId)*1000;
 const initial={id,generation:item.generation,dueAt:new Date(Date.now()+delay).toISOString()};
 await env.DB.prepare("INSERT INTO objects(kind,id,data) VALUES('settings',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE json_extract(objects.data,'$.generation') IS NOT json_extract(excluded.data,'$.generation')").bind(id,JSON.stringify(initial)).run();
 const row=await env.DB.prepare("SELECT data FROM objects WHERE kind='settings' AND id=?").bind(id).first(),timing=JSON.parse(row.data);
 let due=Math.max(stamp(timing.dueAt),stamp(latest)+(gap*1000)+delay);
 // Recheck the actual current poll too: an overdue reply can encounter a new post.
 due=await commentPostDue(env,account.id,Math.max(due,Date.now()),key);
 if(due>Math.max(stamp(timing.dueAt),Date.now())){
  timing.dueAt=new Date(due).toISOString();
  await env.DB.prepare("UPDATE objects SET data=? WHERE kind='settings' AND id=?").bind(JSON.stringify(timing),id).run();
 }
 return due;
}
