// The cloud reader can add original posts to the social library in bounded batches.
const social = "kind='library' AND json_extract(data,'$.library')='social'";
const key = text => text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+|[#＃][\p{L}\p{N}_]+/gu,'').replace(/[^\p{L}\p{N}]+/gu,'');
const fail = () => {throw Object.assign(new Error('交友原帖批次格式錯誤'),{status:400});};
export const socialBatchId=(date=new Date())=>'social-100-'+new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(date).replaceAll('-','');
export function hasSocialViews(source){
  const value=source?.views;
  return (typeof value==='number'||typeof value==='string'&&/^\d+$/.test(value.trim()))&&Number.isSafeInteger(Number(value))&&Number(value)>=600;
}
export function isSocialOriginal(source){
  if(!source)return false;
  const reader=source.reader||source.readerAccount||source.metadata?.reader||source.metadata?.readerAccount||source.metadata?.captureReader;
  if(reader){
    const clean=String(reader).replace(/^@/,'').toLowerCase();
    if(!/^[a-z0-9_]{1,15}$/.test(clean)||['main_publisher','archived_account'].includes(clean))return false;
  }
  const markers=JSON.stringify([source.origin,source.tags,source.sourceLibrary,source.metadata,source.evidence]);
  return source.library==='social'||String(source.sourceLibraryId||'').startsWith('social:')||/legacy_reader|social-library|互關交友原帖|[蓝藍]V(?:交友|互[关關])|#(?:交友|互关|互關|浇朋友)/i.test(markers)||source.sourceLibrary==='social'||source.metadata?.sourceLibrary==='social'||source.metadata?.library==='social';
}
const tweetId=url=>String(url||'').match(/(?:x\.com|twitter\.com)\/(?:i\/web|[^/]+)\/status\/(\d+)/)?.[1];
// Prefer a mapped original over incidental evidence IDs or duplicate source text.
export async function socialSourceAllowed(env,item,seen=new Set(),{required=false}={}){
  if(!item||item.id&&seen.has(item.id))return !required;
  if(item.id)seen.add(item.id);
  const evidence=Array.isArray(item.evidence)?item.evidence:[];
  const urlId=tweetId(item.sourceUrl||item.parentUrl);
  const sourceIds=[item.sourceId,...evidence.filter(e=>e.source!=='buffer').map(e=>e.libraryId||e.id)].filter(Boolean).map(String);
  const social=isSocialOriginal(item)||required;
  if(!item.sourceLibraryId&&!sourceIds.length&&!urlId&&!item.sourceText&&!social&&![item.sourceItemId,item.feedbackRootId,item.feedbackParentId].some(Boolean))return true;
  const allowed=rows=>rows.filter(isSocialOriginal).every(hasSocialViews);
  const lookup=async ids=>{
    if(!ids.length)return [];
    const result=await env.DB.prepare("SELECT data FROM objects WHERE kind='library' AND id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...new Set(ids)])).all();
    return (result.results||[]).map(row=>JSON.parse(row.data));
  };
  // An explicit library mapping is authoritative, including another reader's corpus.
  const canonical=await lookup(item.sourceLibraryId?[String(item.sourceLibraryId)]:[]);
  if(canonical.length)return allowed(canonical);
  const mapped=await lookup(urlId?['social:'+urlId]:[]);
  if(mapped.length)return allowed(mapped);
  const rows=(await env.DB.prepare("SELECT data FROM objects WHERE kind='library' AND (json_extract(data,'$.library')='social' OR lower(data) LIKE '%legacy_reader%')").all()).results||[];
  const originals=rows.map(r=>JSON.parse(r.data));
  const byUrl=originals.filter(s=>urlId&&(tweetId(s.url)===urlId||String(s.sourceId)===urlId));
  if(byUrl.length)return allowed(byUrl);
  const referenced=await lookup(sourceIds.map(id=>/^\d+$/.test(id)?'social:'+id:id));
  if(referenced.length)return allowed(referenced);
  const byId=originals.filter(s=>sourceIds.includes(s.id)||sourceIds.includes(String(s.sourceId)));
  if(byId.length)return allowed(byId);
  const byText=originals.filter(s=>item.sourceText&&key(s.text||'')===key(item.sourceText));
  if(byText.length)return allowed(byText);
  let resolvedParent=false;
  for(const id of [item.sourceItemId,item.feedbackRootId,item.feedbackParentId].filter(Boolean)){
    const row=await env.DB.prepare("SELECT json_patch(o.data,coalesce(v.data,'{}')) data FROM objects o LEFT JOIN overrides v USING(kind,id) WHERE o.kind='items' AND o.id=?").bind(id).first();
    if(row){resolvedParent=true;if(!await socialSourceAllowed(env,JSON.parse(row.data),seen,{required:social}))return false;}
  }
  // A marker without a resolvable original cannot attest to the source's views.
  return resolvedParent||!social;
}
export function isFriendshipPost(text){
  if(typeof text!=='string')return false;
  const body=text.normalize('NFKC').replace(/https?:\/\/\S+|[#＃][\p{L}\p{N}_]+|@[A-Za-z0-9_]+/gu,' ');
  const invitation=/互[关關粉访訪]|回[关關粉]|[关關]必回|互相[关關注互动動]|交[个個些]?朋友|[交浇澆][朋友]*友|[浇澆]朋友|[擴扩]列|出(?:夜宵|夜|早|晚)?[摊攤]|[摊攤]位|[粉友]友互[动動]|[認认][識识].{0,8}[朋推好]友|[新朋推]友.{0,6}(?:打[個个]?招呼|[来來]坐|[来來]聊)|[来來]互[动動]|[关關]注.{0,8}回|[藍蓝]\s*v.{0,6}活人|[藍蓝]\s*v.{0,6}朋友|活人.{0,6}[藍蓝]\s*v|[藍蓝]\s*v.{0,8}(?:互助|[簽签]到)|一起[沖冲][千萬万百]粉/iu;
  if(!invitation.test(body))return false;
  return !/星好[評评]|[折優优]惠[券碼码]|领[券獎奖]|下[单單][鏈链接]|盘后|盤後|代充|合[約约][帶带][單单]|返佣|裸聊|成人影片/i.test(body);
}
export async function socialStock(env, body) {
  if (!['inventory','import'].includes(body?.action)) fail();
  const today=socialBatchId(),batchId=body.batchId||today;
  if (!/^social-(?:100|200)-\d{8}$/.test(batchId)||body.action==='import'&&batchId!==today) fail();
  const existing=(await env.DB.prepare(`SELECT id,json_extract(data,'$.text') text,json_extract(data,'$.stockBatch') batch FROM objects WHERE ${social}`).all()).results;
  const before=existing.filter(row=>row.batch===batchId).length;
  if (body.action==='inventory') return {ids:existing.map(row=>row.id.slice(7)),texts:existing.map(row=>row.text||''),totalAdded:before};
  if (!Array.isArray(body.rows)||body.rows.length>100) fail();
  const ids=new Set(existing.map(row=>row.id)),texts=new Set(existing.map(row=>key(row.text||'')));
  const rows=[];
  for (const source of body.rows) {
    const sourceId=String(source.sourceId||''), author=String(source.author||'').replace(/^@/,'');
    if (!/^\d{1,22}$/.test(sourceId)||!/^\w{1,15}$/.test(author)||typeof source.text!=='string'||source.text.length>30000) fail();
    const id='social:'+sourceId,bodyKey=key(source.text);
    const rawReader=typeof source.metadata?.captureReader==='string'?source.metadata.captureReader.replace(/^@/,'').toLowerCase():'legacy_reader';
    const captureReader=/^[a-z0-9_]{1,15}$/.test(rawReader)&&!['main_publisher','archived_account'].includes(rawReader)?rawReader:'legacy_reader';
    if (!hasSocialViews(source)||source.metadata?.blueVerified!==true||['legacy_reader','main_publisher','archived_account',captureReader].includes(author.toLowerCase())||!bodyKey||!isFriendshipPost(source.text)||ids.has(id)||texts.has(bodyKey)) continue;
    ids.add(id);texts.add(bodyKey);
    const row={library:'social',id,sourceId,author,text:source.text,url:`https://x.com/${author}/status/${sourceId}`,stockBatch:batchId,bodyKey,capturedAt:new Date().toISOString(),origin:`twitter-cli @${captureReader}`};
    for (const field of ['postedAt','query','style','kind']) if(typeof source[field]==='string') row[field]=source[field];
    for (const field of ['likes','views','replies','reposts']) row[field]=Number.isSafeInteger(Number(source[field]))&&source[field]!==null&&source[field]!==''&&source[field]!==undefined&&Number(source[field])>=0?Number(source[field]):null;
    row.tags=Array.isArray(source.tags)?source.tags.filter(tag=>typeof tag==='string').slice(0,30):[];
    if(source.metadata?.blueVerified===true) row.metadata={blueVerified:true,tab:'latest',captureReader};
    rows.push(row);
  }
  let added=0;
  if(rows.length&&before<100) {
    const result=await env.DB.prepare(`INSERT OR IGNORE INTO objects(kind,id,data)
      SELECT 'library',json_extract(src.value,'$.id'),src.value FROM json_each(?) src
      WHERE NOT EXISTS (SELECT 1 FROM objects WHERE kind='library' AND (id=json_extract(src.value,'$.id') OR json_extract(data,'$.bodyKey')=json_extract(src.value,'$.bodyKey')))
      ORDER BY CAST(src.key AS INTEGER)
      LIMIT (SELECT MAX(0,100-count(*)) FROM objects WHERE ${social} AND json_extract(data,'$.stockBatch')=?)`).bind(JSON.stringify(rows),batchId).run();
    added=result.meta?.changes??result.changes;
  }
  const {n}=await env.DB.prepare(`SELECT COUNT(*) n FROM objects WHERE ${social} AND json_extract(data,'$.stockBatch')=?`).bind(batchId).first();
  return {added,totalAdded:n};
}
