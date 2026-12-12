import {isDeepStrictEqual} from 'node:util';
import {digest,groupRecords,selectRecords,named} from './telemetry.mjs';

const unique = values => [...new Set(values)];
const outbound = e => e.source==='network' && e.type==='flow' && e.direction==='out' &&
  e.external===true && Number.isSafeInteger(e.bytes) && e.bytes>0 && named(e.peer);

// Baseline security model. Each candidate is tied to the actual observations.
// The optional language model may explain candidates but cannot confirm them.
function detect(group, limit) {
  const signals = [];
  const add = (kind,reason,events) => signals.push({kind,reason,evidence:events.map(e=>e.id)});
  const failed = [];
  for (const e of group) {
    if (e.source==='identity' && e.type==='login.failed') {
      failed.push(e);
      if (failed.length>=3) add('authentication','同一会话连续认证失败',failed.slice(-3));
    }
    if (e.source==='identity' && e.type==='login.success') failed.length=0;
    if (e.source==='alert') add('native','原生告警需要核验',[e]);
    if (e.source==='host' && e.type==='service.stopped') add('availability','主机服务停止',[e]);
    if (e.source==='audit' && e.type==='role.changed') add('privilege','权限变更需要核查',[e]);
    if (outbound(e)) {
      if (e.bytes>=limit) add('volume','外发流量达到监测阈值',[e]);
      const read = group.findLast(x=>x.source==='host' && x.type==='file.read' && x.sensitive===true &&
        x.process && x.process===e.process && x.at<e.at);
      if (read) add('correlated','同一进程读取敏感文件后产生外发流量，传输内容待核',[read,e]);
    }
  }
  return signals;
}

function checkBranch(branch, clue, group) {
  const e = group.find(x=>x.id===branch.premise);
  const fact = clue.facts.find(x=>x.id===branch.premise);
  const result = {premise:branch.premise,impact:branch.impact,condition:branch.condition};
  if (!e || !fact || e.received>clue.cutoff) return {...result,status:'unknown'};
  const knownPremise=(e.source==='host' && e.type==='file.read' && e.sensitive===true && e.process) ||
    (e.source==='audit' && e.type==='role.changed');
  if (!knownPremise || fact.hash!==digest(e) || branch.target!==e.object) return {...result,status:'refuted'};
  const later = group.find(x => x.at>e.at && (
    (e.type==='file.read' && e.process && e.process===x.process && outbound(x)) ||
    (e.type==='role.changed' && x.source==='audit' && x.type==='role.used' && e.object && x.object===e.object)));
  return {...result,status:'supported',conditionEvidence:later?.id ?? null};
}

function authorization(event, changes, cutoff) {
  const matching = changes.filter(c=>[c.start,c.end,c.received].every(Number.isSafeInteger) &&
    (c.revokedAt==null || Number.isSafeInteger(c.revokedAt)) && c.tenant===event.tenant && c.host===event.host &&
    c.eventId===event.id && c.received<=cutoff && c.start<=event.at && event.at<c.end &&
    (c.revokedAt==null || event.at<c.revokedAt));
  const decisions=unique(matching.map(c=>c.decision));
  if (decisions.length>1) return 'conflict';
  return ['approved','denied'].includes(decisions[0]) ? decisions[0] : 'unknown';
}

async function explain(model, policy, context) {
  if (!model) return {explanations:[],unavailable:false};
  try {
    const result = await model('security',structuredClone(context),policy);
    if (!Array.isArray(result?.explanations) || !result.explanations.every(x=>named(x.reason) &&
        Array.isArray(x.evidence) && x.evidence.length &&
        x.evidence.every(id=>context.records.some(e=>e.id===id)))) throw Error('证据引用无效');
    return {explanations:result.explanations,unavailable:false};
  } catch {
    return {explanations:[],unavailable:true};
  }
}

// Direct monitoring can run with no prediction, world snapshot or action proposal.
export async function assessSystem({records,scope,cutoff,clues=[],changes=[],limit=1048576,
  policy,model,modelName='local',direct=true}) {
  if (!Number.isSafeInteger(limit) || limit<1) throw Error('流量阈值无效');
  const groups=groupRecords(selectRecords(records,scope,cutoff));
  const forecasts=new Map();
  for (const clue of clues) {
    if (!isDeepStrictEqual(clue.scope,scope) || !Number.isSafeInteger(clue.cutoff) ||
        clue.cutoff>cutoff || clue.policy!==policy.version || !named(clue.snapshot) ||
        !named(clue.id) || !clue.branches?.length || !Array.isArray(clue.facts))
      throw Error('预测范围、版本或截止点不一致');
    if (forecasts.has(clue.key)) throw Error('每组活动只接受一个预测修订');
    forecasts.set(clue.key,clue);
    if (!groups.has(clue.key)) groups.set(clue.key,[]);
  }
  const assessments=[];
  for (const [key,group] of groups) {
    const clue=forecasts.get(key);
    const signals=direct ? detect(group,limit) : [];
    if (!signals.length && !clue) continue;
    const branches=clue ? clue.branches.map(b=>checkBranch(b,clue,group)) : [];
    const {explanations,unavailable}=await explain(model,policy,{records:group,signals,branches});
    const origins=[];
    if (signals.length) origins.push('direct');
    if (clue) origins.push('prediction');
    const evidence=unique([...signals.flatMap(s=>s.evidence),
      ...branches.filter(b=>b.status==='supported').flatMap(b=>[b.premise,b.conditionEvidence].filter(Boolean)),
      ...explanations.flatMap(x=>x.evidence)]);
    const originals=group.filter(e=>evidence.includes(e.id));
    const checks=signals.map(s=>{
      const event=group.find(e=>e.id===s.evidence.at(-1));
      return {...s,status:'supported',authorization:authorization(event,changes,cutoff)};
    });
    const gaps=[];
    if (unavailable) gaps.push('模型调用或引用核验失败，转人工复核');
    if (branches.some(b=>b.status!=='supported')) gaps.push('预测依据缺失或与原件冲突');
    if (checks.some(c=>c.authorization==='conflict')) gaps.push('授权记录冲突');
    const blocked=gaps.length>0;
    const denied=checks.some(c=>c.authorization==='denied');
    const approved=checks.length>0 && checks.every(c=>c.authorization==='approved');
    const status=blocked?'pending':denied?'confirmed':approved && !clue?'expected':
      clue?'conditional':'pending';
    if (checks.some(c=>c.authorization==='unknown')) gaps.push('需核对操作授权与业务变更');
    for (const b of branches) if (!b.conditionEvidence) gaps.push(b.condition);
    if (signals.some(s=>s.kind==='correlated')) gaps.push('需独立核实传输内容');
    const severity=status==='expected'?'low':denied || signals.some(s=>s.kind==='correlated')?'high':'medium';
    const attribution=originals.map(({id,at,host,account,session,request,process,object,peer}) =>
      ({id,at,host,account,session,request,process,object,peer}));
    const id=digest([scope,key]);
    assessments.push({id,host:group[0]?.host,origins,status,severity,evidence,checks,branches,
      attribution,explanations,gaps:unique(gaps),recommendation:status==='confirmed'?'提交处置审批':
        status==='expected'?'复核正常业务依据':'补充证据并调查',
      provenance:{scope,cutoff,policy:policy.version,modelName,limit,recordHashes:originals.map(digest),
        ...(clue && {prediction:clue.id,snapshot:clue.snapshot,predictedAt:clue.cutoff})}});
  }
  return structuredClone(assessments);
}
