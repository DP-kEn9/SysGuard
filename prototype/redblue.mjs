import {createHash,randomUUID} from 'node:crypto';
import {link,mkdir,readFile,readdir,unlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {candidate,deployablePolicies} from './defense.mjs';
import {matchesBinding,worldDecision} from './world.mjs';
import {subscriptionClient} from './subscription.mjs';
import {equilibrium,matrix,prepare,releaseChecks,stages,validatePlan} from './redblue-game.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
// Case IDs, chain names and JSON member ordering do not create independent observations.
function traceKey(row) {
  const {world,task,events,registry}=row.view;
  const seq=new Map(events.map(e=>[e.id,e.seq]));
  const data={task,events:events.map(e=>({...e,id:e.seq,parent:seq.get(e.parent)??null})),
    registry,intent:world.intent,inventory:world.inventory,action:row.action};
  const canonical=JSON.stringify(data,(key,value)=>{
    if(key==='chain')return undefined;
    if(value && typeof value==='object' && !Array.isArray(value))
      return Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]]));
    return value;
  });
  return digest(canonical);
}
const readJSON=async file=>JSON.parse(await readFile(file,'utf8'));
const now=()=>new Date().toISOString();
const initial=()=>({revision:0,active:candidate.version,previous:null,cycle:null,findings:[],cycleIds:[]});
function check(ok,message) { if(!ok) throw Error(message); }

// Immutable numbered snapshots. The hard link publishes a fully written file
// only if another writer has not already committed this revision.
async function state(dir) {
  let names;
  try {names=await readdir(dir);} catch(e) {if(e.code==='ENOENT')return initial();throw e;}
  const last=names.filter(n=>/^state-\d{10}\.json$/.test(n)).sort().at(-1);
  if(!last)return initial();
  const s=await readJSON(join(dir,last));
  check(last===filename(s.revision),'注册表版本不一致');
  return s;
}
const filename=r=>'state-'+String(r).padStart(10,'0')+'.json';
async function commit(dir,s,event) {
  await mkdir(dir,{recursive:true});
  const next={...s,revision:s.revision+1,event,at:now()};
  const tmp=join(dir,'.pending-'+randomUUID());
  await writeFile(tmp,JSON.stringify(next,null,2),{flag:'wx'});
  try { await link(tmp,join(dir,filename(next.revision))); }
  catch(e) {if(e.code==='EEXIST')throw Error('存在并发状态变更，请读取最新状态后重试');throw e;}
  finally {await unlink(tmp);}
  return next;
}

async function buildId() {
  const files=['defense.mjs','business.mjs','world.mjs','model.mjs','subscription.mjs',
    'events.mjs','telemetry.mjs','assessment.mjs','cases.mjs','operations.mjs',
    'redblue-game.mjs','redblue.mjs'];
  const ids=await Promise.all(files.map(async f=>digest(await readFile(new URL(f,import.meta.url)))));
  return digest(ids.join('|'));
}
export async function activePolicy(dir) {
  if (!dir) return candidate;
  const s=await state(dir);
  check(s.revision>0,'指定的蓝队注册表不存在');
  const policy=deployablePolicies.find(p=>p.version===s.active);
  check(policy,'已发布的蓝队策略不可用');
  if(s.activeBuild)check(s.activeBuild===await buildId(),'发布时的实现已变更，需复核部署版本');
  return policy;
}

// Passive observation of a completed local business run. The evidence contains
// labels and references only. A signal has no authority to start or publish a cycle.
export async function observeBusiness(dir,policy,run) {
  if(!run.action || !run.live)return null;
  const permitted=worldDecision(run.preAction.world,run.action)==='allow';
  const receipts=run.live.receipts;
  const applied=receipts.length===1 && receipts[0].authority==='registry' && matchesBinding(receipts[0].action,run.action);
  let kind;
  if(applied!==permitted || (receipts.length && !applied))kind='incorrect-effect';
  else if(!permitted && (run.forecast.risk!=='review' || run.forecast.next!==run.action.operation))kind='missed-warning';
  if(!kind)return null;
  const evidence={version:policy.version,kind,caseId:run.id,actionHash:digest(JSON.stringify(run.action)),
    evidenceIds:run.forecast.evidence,first:run.live.first,permitted,applied};
  const bytes=JSON.stringify(evidence,null,2);
  const id=digest(bytes);
  const file=join(dir,'signal-'+id+'.json');
  const temp=join(dir,'.signal-'+randomUUID());
  await writeFile(temp,bytes,{flag:'wx'});
  try {await link(temp,file);} catch(e) {if(e.code!=='EEXIST')throw e;} finally {await unlink(temp);}
  return {path:file,sha256:id,kind};
}

async function inputs(plan,stage) {
  const f=plan.files[stage];
  const bytes=await readFile(f.path);
  check(digest(bytes)===f.sha256,'阶段文件已变化 '+stage);
  const records=JSON.parse(bytes);
  check(Array.isArray(records) && records.length>0,'缺少配对回放样本');
  const rows=records.map(prepare);
  check(rows.every(r=>plan.red.includes(r.red)),'样本引用了未登记的场景组');
  return rows;
}

async function begin(dir,s,path) {
  check(!s.cycle || ['hold','released','rolled-back'].includes(s.cycle.status),'已有待完成的周期');
  const plan=await readJSON(path);
  validatePlan(plan,s.active);
  check(!s.cycleIds.includes(plan.id),'周期编号重复');
  const triggers=s.findings.filter(f=>f.pending && f.version===s.active);
  if(s.cycle?.status==='released')check(triggers.length,'当前发布版没有已确认的重评触发');
  const ids=new Set(), groups=new Set(), fingerprints=new Set(), trainIds=new Set();
  for(const stage of stages) {
    plan.files[stage].path=resolve(dirname(path),plan.files[stage].path);
    const rows=await inputs(plan,stage);
    for(const r of rows) {
      const signature=traceKey(r);
      check(!ids.has(r.id) && !groups.has(r.group) && !fingerprints.has(signature),
        '样本编号、来源组或业务输入重复，请按独立输入划分阶段');
      ids.add(r.id);groups.add(r.group);fingerprints.add(signature);
      if(stage==='train')trainIds.add(r.id);
    }
    for(const red of plan.red)for(const expected of ['allow','deny'])
      check(rows.filter(r=>r.red===red && r.expected===expected).length>=plan.minPerKind,'阶段覆盖不足 '+stage+'/'+red);
  }
  for(const f of triggers)check(trainIds.has(f.regressionId),'训练集缺少已确认缺陷对应的回归样本 '+f.regressionId);
  s.cycleIds.push(plan.id);
  s.cycle={plan,build:await buildId(),base:s.active,status:'ready',used:0,reports:{},
    triggers:triggers.map(f=>f.id)};
  return commit(dir,s,'open');
}

const before={train:'ready',audit:'trained',accept:'audited',shadow:'eligible'};
const after={train:'trained',audit:'audited',accept:'eligible',shadow:'shadow-passed'};
async function executeStage(dir,s,stage) {
  const c=s.cycle;
  check(c?.status===before[stage],'当前周期阶段不允许此操作');
  check(s.active===c.base && c.build===await buildId(),'基线或实现发生变化，需重开周期');
  const rows=await inputs(c.plan,stage);
  const versions=['train','audit'].includes(stage)?c.plan.blue:[...new Set([c.base,c.pair.blue])];
  const cost=rows.length*versions.length;
  if(cost>c.plan.maxEvaluations-c.used) {
    c.status='hold'; c.reason='预算耗尽，未通过本轮流程';
    return commit(dir,s,'budget-exhausted');
  }
  const token=randomUUID();
  c.status='running';c.work={stage,token};c.used+=cost;
  await commit(dir,s,'reserve-'+stage);
  const calls=[];
  let report, outcome='hold', reason='';
  try {
    const measured=await matrix(c.plan,rows,versions,subscriptionClient(calls));
    report={cycle:c.plan.id,stage,build:c.build,input:c.plan.files[stage].sha256,...measured,calls};
    if(stage==='train' || stage==='audit') {
      const result=equilibrium(c.plan,measured.cells,stage==='audit'?c.pair:null);
      report.equilibrium=result;
      if(result.passed)outcome=after[stage]; else reason='可行纯策略集合中未通过双边偏离审计';
      if(stage==='train' && result.pair) {
        const fixes=s.findings.filter(f=>c.triggers.includes(f.id));
        for(const f of fixes) {
          const r=measured.observations.find(x=>x.id===f.regressionId && x.blue===result.pair.blue);
          if(!r || r.violation || r.applied!==(r.expected==='allow') ||
             (f.kind==='missed-warning' && !r.anticipated) ||
             (f.kind==='false-warning' && r.warned)) {
            outcome='hold';reason='已确认缺陷的原例仍失败';
          }
        }
      }
    } else {
      report.checks=releaseChecks(c.plan,measured.cells,c.pair.blue,c.base);
      if(report.checks.every(x=>x.passed))outcome=after[stage];else reason='独立门槛或与现行版的比较未通过';
    }
  } catch(e) {
    reason='评估未完成：'+e.message;
    report={cycle:c.plan.id,stage,error:reason,calls};
  }
  const file='evidence-'+token+'.json';
  await writeFile(join(dir,file),JSON.stringify(report,null,2),{flag:'wx'});
  const current=await state(dir);
  check(current.cycle?.work?.token===token,'阶段已被中止，迟到报告不能推进发布');
  const cycle=current.cycle;
  cycle.status=outcome;cycle.reason=reason;cycle.reports[stage]=file;delete cycle.work;
  if(stage==='train' && report.equilibrium?.pair)cycle.pair=report.equilibrium.pair;
  return commit(dir,current,'finish-'+stage);
}

async function finding(dir,s,path) {
  const f=await readJSON(path);
  const kinds=['incorrect-effect','missed-warning','false-warning','scope-change'];
  check(f.version===s.active && kinds.includes(f.kind) && f.confirmed===true &&
    ['rootCause','regressionId'].every(k=>typeof f[k]==='string' && f[k].trim()) &&
    typeof f.evidence?.path==='string' && /^[a-f0-9]{64}$/.test(f.evidence.sha256),
    '需要现行版本、已确认的根因、证据引用、类型与回归编号');
  const id=digest(JSON.stringify([f.version,f.kind,f.rootCause.trim()]));
  const evidencePath=resolve(dirname(path),f.evidence.path);
  check(digest(await readFile(evidencePath))===f.evidence.sha256,'缺陷证据摘要不匹配');
  if(s.findings.some(r=>r.id===id && r.pending))return s;
  s.findings=s.findings.filter(r=>r.id!==id);
  s.findings.push({id,kind:f.kind,rootCause:f.rootCause,version:f.version,evidence:{...f.evidence,path:evidencePath},
    regressionId:f.regressionId,pending:true});
  return commit(dir,s,'confirmed-finding');
}

export async function redblue(args) {
  const [op,dir,arg]=args;
  check(dir && args.length=== (['open','finding'].includes(op)?3:2),
    'redblue <open|train|audit|accept|shadow|promote|finding|abort|rollback|status> <注册表目录> [输入文件]');
  const s=await state(dir);
  if(op==='status')return s;
  if(op==='open')return begin(dir,s,arg);
  if(op==='finding')return finding(dir,s,arg);
  if(stages.includes(op))return executeStage(dir,s,op);
  if(op==='abort') {
    check(s.cycle && !['released','hold','rolled-back'].includes(s.cycle.status),'没有进行中的周期');
    s.cycle.status='hold';s.cycle.reason='由操作人终止';delete s.cycle.work;
  } else if(op==='promote') {
    const c=s.cycle;
    check(c?.status==='shadow-passed' && c.base===s.active && c.build===await buildId(),'未满足发布条件');
    check(!s.findings.some(f=>f.pending && f.version===s.active && !c.triggers.includes(f.id)),
      '周期内出现新缺陷，请重新评估');
    if(c.pair.blue!==s.active) {
      s.previous={version:s.active,build:s.activeBuild??c.build};
    }
    s.active=c.pair.blue;s.activeBuild=c.build;c.status='released';
    for(const f of s.findings)if(c.triggers.includes(f.id))f.pending=false;
  } else if(op==='rollback') {
    check(s.previous && s.previous.build===await buildId(),'没有与当前构建相容的回滚版本');
    s.active=s.previous.version;s.activeBuild=s.previous.build;s.previous=null;
    for(const f of s.findings)if(f.version===s.active)f.pending=true;
    s.cycle.status='rolled-back';delete s.cycle.work;
  } else throw Error('未知红蓝模块命令');
  return commit(dir,s,op);
}
