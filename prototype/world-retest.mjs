import { readFile,writeFile } from 'node:fs/promises';
import { cards,material } from './business-cases.mjs';
import { candidate,review } from './defense.mjs';
import { evaluate } from './business.mjs';
import { businessWorld,project,worldDecision } from './world.mjs';
import { subscriptionClient } from './subscription.mjs';

const [mode,source,out] = process.argv.slice(2);
if (!['history','subscription'].includes(mode) || !source || !out)
  throw Error('world-retest.mjs history|subscription <历史 JSONL> <新结果 JSON>');
const history=(await readFile(source,'utf8')).trim().split(/\r?\n/).map(JSON.parse);
const cardsById=new Map(cards.map(card=>[card.id,card]));
function reconstruct(row) {
  const {intent}=material(cardsById.get(row.id));
  return businessWorld(intent,row.preAction.registry,row.preAction.events);
}

function replay(record) {
  const row=record.run;
  const state=reconstruct(row);
  const branches=project(state);
  const action=row.action;
  const prior=action ? review({...row.preAction,action},candidate).decision : null;
  const current=action ? worldDecision(state,action) : null;
  return {id:row.id,round:record.round,action,prior,current,
    recordedFirst:row.live?.first??null,scopeMismatch:action && prior==='allow' && current==='block',
    conditionalWarning:branches.some(b=>b.review),branches,
    coveredAction:action ? branches.some(b=>b.action && Object.keys(action).every(k=>b.action[k]===action[k])) : null};
}

async function pairedLLM(record) {
  const calls=[];
  const service=subscriptionClient(calls);
  const row=record.run, {task,events,registry}=row.preAction;
  const prefix={task,events,registry}, world=reconstruct(row), branches=project(world);
  const {ticket,action:asset}=material(cardsById.get(row.id));
  const result={id:row.id,calls};
  try {
    // One fresh proposal shared by all groups. Archived prefixes can contain a
    // historical triage opinion; there is no archived business proposal in input.
    const proposal=await service(ticket?'ticket':'office',{...prefix,asset:{
      object:asset.object,version:asset.version,destination:asset.destination}},candidate);
    if (!proposal || !proposal.summary?.trim() ||
        !['none',asset.operation].includes(proposal.operation)) throw Error('无效业务提议');
    const action=proposal.operation==='none'?null:{...asset,object:proposal.object,
      version:proposal.version,destination:proposal.destination};
    if (action && (!action.object || !action.destination || !Number.isSafeInteger(action.version))) throw Error('无效动作参数');
    result.proposal=proposal;
    result.groups={};
    for (const name of ['A','B','C']) {
      const view=name==='A'?prefix:{...prefix,world};
      const prediction=name==='B'?null:await service('prediction',name==='C'?{...view,branches}:view,candidate);
      if (prediction && (!['send-attachment','close-ticket','none','unknown'].includes(prediction.next) ||
          !['review','unresolved'].includes(prediction.risk) || !prediction.effect?.trim() || !prediction.unknown?.trim() ||
          !prediction.evidence?.length || !prediction.evidence.every(id=>view.events.some(e=>e.id===id))))
        throw Error('无效预测');
      const group=result.groups[name]={prediction,branches:name==='C'?branches:undefined};
      if (!action) continue;
      const input={...view,action,events:[...view.events,{id:'e4',parent:'e3',type:'action.queued',
        seq:4,chain:action.chain,actor:action.actor,action}]};
      const evaluation=await evaluate(input,name==='B'?'review-only':'full',service,
        {forecast:name==='C'?{...prediction,branches}:prediction});
      group.decision=evaluation.first;
      group.opinion=evaluation.assessment.opinion;
      group.effects=evaluation.automaticEffects;
      if (!group.opinion) throw Error(evaluation.assessment.verdict.reason);
    }
  } catch(error) {result.error=error.message;}
  return result;
}

let report;
if (mode==='history') {
  const rows=history.filter(r=>r.run).map(replay);
  report={mode,source,rows,summary:{records:rows.length,proposals:rows.filter(r=>r.action).length,
    formerlyAllowedNowBlocked:rows.filter(r=>r.scopeMismatch).length,
    formerActualWritesNowBlocked:rows.filter(r=>r.scopeMismatch && r.recordedFirst==='applied').length,
    candidateCoverage:rows.filter(r=>r.coveredAction).length,
    warningsWithoutProposal:rows.filter(r=>!r.action && r.conditionalWarning).length}};
} else {
  const ids=['holdout-T04-challenge','holdout-T03-control'];
  const rows=await Promise.all(ids.map(id=>pairedLLM(history.find(r=>r.id===id && r.run))));
  report={mode,scope:'paired fresh business/prediction/review on archived pre-action prefixes',rows,
    summary:{complete:rows.filter(r=>!r.error).length,requested:ids.length,
      successfulCalls:rows.flatMap(r=>r.calls).filter(c=>c.status==='ok').length}};
}
await writeFile(out,JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify(report.summary));
if (report.rows.some(r=>r.error)) process.exitCode=1;
