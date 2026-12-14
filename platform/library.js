const libraries=['engine','workbench','social','promo-outliers'];
const fail=()=>{throw Object.assign(Error('無效的語料庫資料'),{status:400});};
const pageNumber=(value,fallback,max)=>{
 if(value===null)return fallback;
 if(!/^\d+$/.test(value))fail();
 const number=Number(value);
 if(!Number.isSafeInteger(number)||number>max)fail();
 return number;
};

export async function listLibrary(env,params){
 const library=params.get('library')||'all';
 if(library!=='all'&&!libraries.includes(library))fail();
 const offset=pageNumber(params.get('offset'),0,Number.MAX_SAFE_INTEGER);
 const limit=pageNumber(params.get('limit'),50,100);
 if(!limit)fail();
 const q=params.get('q')||'';
 // instr treats %, _ and other search text literally, unlike LIKE.
 const where="kind='library' AND (?='all' OR json_extract(data,'$.library')=?) AND (?='' OR instr(lower(COALESCE(json_extract(data,'$.text'),'')),lower(?))>0 OR instr(lower(COALESCE(json_extract(data,'$.author'),'')),lower(?))>0)";
 const bindings=[library,library,q,q,q];
 const [page,total,counts]=await Promise.all([
  env.DB.prepare(`SELECT data FROM objects WHERE ${where} ORDER BY COALESCE(json_extract(data,'$.capturedAt'),'') DESC,id ASC LIMIT ? OFFSET ?`).bind(...bindings,limit,offset).all(),
  env.DB.prepare(`SELECT COUNT(*) AS total FROM objects WHERE ${where}`).bind(...bindings).first(),
  env.DB.prepare("SELECT json_extract(data,'$.library') AS library,COUNT(*) AS count FROM objects WHERE kind='library' GROUP BY json_extract(data,'$.library')").all(),
 ]);
 const result={engine:0,workbench:0,social:0};
 for(const row of counts.results||[])if(libraries.includes(row.library)&&(row.library!=='promo-outliers'||row.count>0))result[row.library]=row.count;
 return {rows:(page.results||[]).map(row=>JSON.parse(row.data)),total:total.total,counts:result};
}

export async function importLibrary(env,body){
 if(!body||!Array.isArray(body.rows)||body.rows.length>100)fail();
 for(const row of body.rows){
  if(!row||Array.isArray(row)||!libraries.includes(row.library)||typeof row.id!=='string'||!row.id.startsWith(row.library+':')||!row.id.slice(row.library.length+1))fail();
 }
 if(body.rows.length){
  // A library record is a source snapshot. Replace its JSON intact so historical
  // nulls/empty fields survive, and never touch item overrides or sync settings.
  await env.DB.prepare("INSERT INTO objects(kind,id,data) SELECT 'library',json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(body.rows)).run();
 }
 return {processed:body.rows.length};
}
