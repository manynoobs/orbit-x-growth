const tables=['engineRules','workbenchRules','workbenchFeedback','gold','feedbackHistory','trainingSessions','styles','patterns'];

export async function importTraining(env,snapshot){
  if(snapshot?.id!=='promo'||tables.some(key=>!Array.isArray(snapshot[key])||snapshot[key].some(row=>!row||typeof row!=='object'||Array.isArray(row)))){
    throw Object.assign(new Error('人工訓練紀錄格式不符'),{status:400});
  }
  const archive={id:'promo'};
  for(const key of tables)archive[key]=snapshot[key];
  await env.DB.prepare("INSERT INTO objects(kind,id,data) VALUES('training','promo',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").bind(JSON.stringify(archive)).run();
  return {counts:Object.fromEntries(tables.map(key=>[key,archive[key].length]))};
}

export async function promoTraining(env){
  const row=await env.DB.prepare("SELECT data FROM objects WHERE kind='training' AND id='promo'").first();
  return row?JSON.parse(row.data):null;
}
