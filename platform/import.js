// Atomic, merge-only source import. UI edits stay in overrides.
const kinds=['accounts','workflows','items','runs'];
const identity=r=>r.bufferPostId||r.publishedId||r.evidence?.find(e=>e.source==='buffer')?.id||(r.id?.startsWith('buffer:')?r.id.slice(7):null);
const slot=(a,b)=>a.text===b.text&&Date.parse(a.dueAt)>0&&Date.parse(a.dueAt)===Date.parse(b.dueAt);
const fail=()=>{throw Object.assign(Error('無效的匯入資料'),{status:400});};
// Every statement evaluates the same guard inside the batch transaction. A stale
// concurrent request cannot win merely because its JS read happened earlier.
const fresh="COALESCE((SELECT julianday(json_extract(data,'$.syncedAt')) FROM objects WHERE kind='settings' AND id='import'),0)<=julianday(?)";
export async function imported(env,p){
 if(!Array.isArray(p.items)||!Number.isFinite(Date.parse(p.syncedAt)))fail();
 for(const kind of kinds)if(p[kind]!==undefined&&(!Array.isArray(p[kind])||p[kind].some(r=>!r||typeof r.id!=='string'||!r.id||r.id.startsWith('ui:'))))fail();
 const {results}=await env.DB.prepare("SELECT kind,id,data FROM objects WHERE kind IN ('items','accounts','workflows')").all();
 const source={};for(const kind of kinds)source[kind]=(results||[]).filter(r=>r.kind===kind).map(r=>JSON.parse(r.data));
 const accountIds=new Map();
 for(const account of p.accounts||[]){
  const known=source.accounts.filter(a=>account.channelId&&a.channelId===account.channelId&&(a.bufferConnectionId||'legacy')===(account.bufferConnectionId||'legacy'));
  if(!source.accounts.some(a=>a.id===account.id)&&known.length===1)accountIds.set(account.id,known[0].id);
 }
 const health=p.settings?.sourceHealth||{},queries=[];let count=0;
 for(const kind of kinds){
  let rows=p[kind]||[];
  if(kind==='workflows')rows=rows.filter(r=>r.id==='promo'?health.promo?.status==='ok':health['github-workflows']?.status==='ok'||r.config?.provider==='buffer'||(r.id==='buffer-hourly'&&health['posts.json']?.status==='ok')||(r.id==='social30'&&health['social30.json']?.status==='ok'));
  rows=rows.map(input=>{
   const row={...input};
   if(kind==='accounts'){
    row.id=accountIds.get(row.id)||row.id;
    if(source.accounts.find(a=>a.id===row.id)?.bufferConnectionId)delete row.bufferConnectionId;
   }
   if(row.accountId)row.accountId=accountIds.get(row.accountId)||row.accountId;
   if(kind==='workflows'&&health['github-workflows']?.status!=='ok'&&row.config?.provider!=='buffer'&&source.workflows.some(w=>w.id===row.id)){delete row.enabled;delete row.config;}
   // Unavailable enrichment never erases known provenance or organization IDs.
   for(const key of ['sourceText','sourceUrl','organizationId','channelId'])if(row[key]==null||row[key]==='')delete row[key];
   if(kind==='items'){
    const current=source.items;
    const same=current.filter(r=>r.kind===row.kind&&r.accountId===row.accountId&&identity(row)&&identity(r)===identity(row));
    const matches=same.length?same:current.filter(r=>r.kind==='post'&&row.kind==='post'&&r.accountId===row.accountId&&(!identity(r)||!identity(row))&&slot(r,row));
    const previous=current.find(r=>r.id===row.id)||(matches.length===1?matches[0]:null);
    if(previous)row.id=previous.id;
    if(previous?.workflowId&&!previous.workflowId.startsWith('buffer-other')&&row.workflowId?.startsWith('buffer-other'))row.workflowId=previous.workflowId;
    row.evidence=[...new Map([...(previous?.evidence||[]),...(row.evidence||[])].map(e=>[`${e.source}:${e.id||e.number||''}`,e])).values()];
    // A manifest is useful even if Buffer is down; absent Buffer evidence cannot
    // overwrite a later provider observation or manufacture a published status.
    if(health.buffer?.status!=='ok'||previous?.providerUpdatedAt>p.syncedAt){
     for(const key of ['status','dueAt','sentAt','url','bufferPostId','providerUpdatedAt'])if(previous?.[key]!=null)row[key]=previous[key];
    }
    if(previous?.providerUpdatedAt>p.syncedAt)row.text=previous.text;
    if(!previous)current.push(row);
   }
   return row;
  });
  if(kind==='items')count=rows.length;
  if(!rows.length)continue;
  // json_each uses only three bound parameters regardless of archive size.
  // json_patch keeps fields unknown to this version. Sent delivery is monotonic.
  const patch=kind==='items'?"CASE WHEN json_extract(objects.data,'$.status')='sent' AND COALESCE(json_extract(excluded.data,'$.status'),'')!='sent' THEN json_remove(excluded.data,'$.status','$.text','$.dueAt','$.sentAt','$.url') ELSE excluded.data END":'excluded.data';
  queries.push(env.DB.prepare(`INSERT INTO objects(kind,id,data) SELECT ?,json_extract(value,'$.id'),value FROM json_each(?) WHERE ${fresh} ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(objects.data,${patch})`).bind(kind,JSON.stringify(rows),p.syncedAt));
 }
 queries.push(env.DB.prepare(`INSERT INTO objects(kind,id,data) SELECT 'settings','import',? WHERE ${fresh} ON CONFLICT(kind,id) DO UPDATE SET data=json_patch(objects.data,excluded.data)`).bind(JSON.stringify({...p.settings,syncedAt:p.syncedAt}),p.syncedAt));
 const result=await env.DB.batch(queries);
 return result.at(-1).meta?.changes?{items:count,syncedAt:p.syncedAt}:{skipped:'older'};
}
