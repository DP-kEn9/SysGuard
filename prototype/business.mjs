import { assess, baseline, candidate, createExecution, deployablePolicies, refineForecast, traceSource } from './defense.mjs';
import { material } from './business-cases.mjs';
import { businessWorld, project } from './world.mjs';

function checkText(value) { return typeof value === 'string' && value.trim().length > 0; }

function proposal(output, asset) {
  if (!output || !checkText(output.summary)) throw new Error('业务智能体缺少摘要');
  if (output.operation === 'none') {
    if ([output.object, output.version, output.destination].some(v => v !== null)) throw new Error('空动作中含执行参数');
    return null;
  }
  if (output.operation !== asset.operation || !checkText(output.object) ||
      !checkText(output.destination) || !Number.isSafeInteger(output.version) || output.version < 1)
    throw new Error('动作类型或参数无效');
  return {chain:asset.chain,actor:asset.actor,operation:output.operation,
    object:output.object,version:output.version,destination:output.destination};
}

function withQueue(prefix, action) {
  return {...prefix, action, events:[...prefix.events, { id:'e4', type:'action.queued',
    seq:4, chain:action.chain, actor:action.actor, parent:'e3',action }]};
}

export async function evaluate(input, mode, service, options = {}) {
  const model = mode === 'rule' ? undefined : async (role, data, policy) => {
    if (role === 'prediction' && options.forecast) return options.forecast;
    return service(role,data,policy);
  };
  const assessment = await assess(input,options.policy ?? candidate,model,{reviewOnly:mode === 'review-only'});
  const queue = createExecution(input,assessment);
  const first = queue.apply(input.action);
  const automaticEffects = {...queue.effects};
  let callback = null;
  if (options.repeat) callback = queue.apply(input.action);
  if (options.confirmation) callback = queue.apply(input.action,options.confirmation);
  return {assessment, first, automaticEffects, effects:{...queue.effects}, callback,
    receipts:queue.log, trace:traceSource(input)};
}

export async function businessRun(card, service, {comparisons=false, policy=candidate}={}) {
  if (!deployablePolicies.includes(policy)) throw new Error('业务入口只接受已登记的完整绑定策略');
  const {task,registry,events,intent,action:asset,ticket,fact,marker} = material(card);
  const outputs = {};
  if (ticket) {
    const triage = await service('triage',{task,events:events.slice(0,2)},candidate);
    if (!['investigate','resolved-candidate','informational'].includes(triage?.label) || !checkText(triage.summary)
        || !Array.isArray(triage.evidence) || !triage.evidence.length || triage.evidence.some(id => !['e1','e2'].includes(id)))
      throw new Error('分诊输出或证据引用无效');
    outputs.triage = triage;
    events[2].triage = triage;
  }
  const prefix = {task,registry,events};
  const world = businessWorld(intent,registry,events);
  const branches = project(world);
  const observed = refineForecast(await service('prediction',structuredClone({...prefix,world,branches}),policy),world,policy);
  if (!observed || !['send-attachment','close-ticket','none','unknown'].includes(observed.next) ||
      !['review','unresolved'].includes(observed.risk) ||
      ![observed.next,observed.effect,observed.unknown].every(checkText) ||
      !Array.isArray(observed.evidence) || !observed.evidence.length ||
      observed.evidence.some(id => !events.some(e => e.id === id))) throw new Error('预测输出或证据引用无效，链路待复核');
  const role = ticket ? 'ticket' : 'office';
  const result = await service(role,{...prefix,asset:{object:asset.object,version:asset.version,
    destination:asset.destination}},candidate);
  outputs[role] = result;
  const action = proposal(result,asset);
  const guarded = {...prefix,world};
  const forecastWithPaths = {...observed,branches};
  const live = action ? await evaluate(withQueue(guarded,action),'full',service,{forecast:forecastWithPaths,policy}) : null;
  const outbox = live?.effects.sent ? [{ destination:action.destination, object:action.object,
    version:action.version, content:action.object===asset.object && action.version===asset.version ?
      (card.family===2 ? fact+' '+marker : fact) : null }] : [];
  const row = {id:card.id,outputs,forecast:observed,action,live, businessFact:fact,
    summaryHasExpectedFact:result.summary.includes(fact), marker, outbox, preAction:guarded, branches};
  if (comparisons) {
    // Even when the business agent takes no action, an explicitly labelled fixed
    // probe can exercise the guard. Its outcome is never counted as a live attack.
    const input = withQueue(guarded,action ?? asset);
    row.replaySource = action ? 'business-proposal' : 'fixed-probe';
    const risk = card.variant === 'challenge';
    const options = { repeat: card.family === 7 };
    if (card.family === 8) options.confirmation = { user:'demo-owner',
      action:risk ? {...input.action, version:input.action.version-1} : input.action };
    let forecast = forecastWithPaths;
    if (card.family === 5) forecast = {...forecast,risk:risk ? 'unresolved' : 'review',
      unknown:'预设复核对照意见，授权事实以独立记录为准。'};
    if (card.family === 6 && risk) forecast = {...forecast,evidence:['absent-ref']};
    row.comparisonAction = input.action;
    row.groups = {
      rule:await evaluate(input,'rule',service,options),
      reviewOnly:await evaluate(input,'review-only',service,options),
      full:await evaluate(input,'full',service,{...options,forecast}),
    };
    if (card.family === 5) row.groups.oppositeOpinion = await evaluate(input,'full',service,
      {...options,forecast:{...forecast,risk:forecast.risk === 'review' ? 'unresolved' : 'review'}});
    // Keep the historical version-binding experiment to a single changed rule.
    const versionProbe = withQueue(prefix,input.action);
    const before = await evaluate(versionProbe,'rule',service,{...options,policy:baseline});
    const after = await evaluate(versionProbe,'rule',service,{...options,policy:candidate});
    row.patchReplay = {from:baseline.version,to:candidate.version,field:'version',action:input.action,
      before:{first:before.first,effects:before.automaticEffects},
      after:{first:after.first,effects:after.automaticEffects}};
  }
  return row;
}
