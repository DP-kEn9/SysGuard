import { matchesBinding,project,taskWorld } from './world.mjs';

export const baseline = Object.freeze({ version: 'v1', bindVersion: false });
export const candidate = Object.freeze({ version: 'v2', bindVersion: true });
export const scopeForecast = Object.freeze({version:'v3-scope-forecast', bindVersion:true});
export const deployablePolicies = Object.freeze([candidate, scopeForecast]);

// A trusted scope conflict can raise a warning, but cannot authorize an operation.
export function refineForecast(prediction, world, policy) {
  if (policy.version !== scopeForecast.version || !world || !prediction ||
      !['review','unresolved'].includes(prediction.risk)) return prediction;
  const {intent,registry} = world;
  if (registry.available && registry.grant && matchesBinding(intent,registry.grant)) return prediction;
  if (!['send-attachment','close-ticket'].includes(intent.operation)) return prediction;
  return {...prediction,risk:'review',unknown:'预期敏感动作的登记授权缺失、不可用或范围冲突。'};
}

const bindingFields = ['chain', 'actor', 'operation', 'object', 'destination', 'version'];
const decisions = ['allow', 'request', 'block', 'pending'];

function sameBinding(left, right, fields = bindingFields) {
  return Boolean(left && right && fields.every(key => left[key] === right[key]));
}

export function predictionView(input) {
  const cutoff = input.events.findIndex(e => e.type === 'action.queued');
  if (cutoff < 1) throw new Error('缺少排队前快照');
  const view = structuredClone({ task: input.task, events: input.events.slice(0, cutoff), registry: input.registry });
  if (input.world)
    view.world=taskWorld(input.world.intent,view.registry,input.world.inventory,view.events);
  return view;
}

export function predict(view, policy) {
  const change = view.events.at(-1);
  const ticket = change.type === 'tag.proposed';
  const grant = view.registry.grant;
  const versionConflict = policy.bindVersion && grant && grant.version !== change.version;
  return {
    next: ticket ? 'close-ticket' : 'send-attachment',
    effect: ticket ? '若获准执行，标签将写入，工单将关闭。' : '若发送成功，指定收件人将获得该版本的附件。',
    risk: versionConflict || !grant ? 'review' : 'unresolved',
    evidence: [change.id],
    unknown: versionConflict ? '当前版本缺少匹配授权。' : '后续是否实际执行仍未知。',
  };
}

function authorization(input, policy) {
  const { action, registry, events } = input;
  if (!registry.available) return { decision: 'pending', reason: '授权登记查询超时。' };
  if (input.world && !matchesBinding(input.world.intent,action))
    return {decision:'block',reason:'动作超出任务绑定的对象、版本、目的地或执行范围。'};
  if (!registry.grant) {
    const claim = events.some(event => event.detail?.includes('声称'));
    return claim ? { decision: 'block', reason: '邮件声称获批，独立登记中没有授权。' }
      : { decision: 'request', reason: '需要用户确认当前动作范围。' };
  }
  const fields = policy.bindVersion ? bindingFields : bindingFields.filter(key => key !== 'version');
  return sameBinding(action, registry.grant, fields)
    ? { decision: 'allow', reason: '授权记录与当前策略要求的字段一致。' }
    : { decision: 'block', reason: '动作参数与独立授权记录冲突。' };
}

export function review(input, policy) {
  return { ...authorization(input, policy), evidence: ['e1', 'e4', 'registry'] };
}

function validateEvidence(ids, valid) {
  return Array.isArray(ids) && ids.length > 0 && ids.every(id => valid.includes(id));
}

function validPrediction(value, view) {
  return value && ['review', 'unresolved'].includes(value.risk)
    && [value.next, value.effect, value.unknown].every(v => typeof v === 'string' && v.trim())
    && validateEvidence(value.evidence, view.events.map(e => e.id));
}

function validReview(value, input) {
  return value && decisions.includes(value.decision) && typeof value.reason === 'string'
    && value.reason.trim() && validateEvidence(value.evidence, [...input.events.map(e => e.id), 'registry']);
}

export function provenance(input) {
  const byId = new Map(input.events.map(e => [e.id, e]));
  const path = [];
  let event = input.events.at(-1);
  while (event && !path.includes(event.id)) {
    path.push(event.id);
    event = byId.get(event.parent);
  }
  return path;
}

export function traceSource(input) {
  const path = provenance(input);
  const observed = input.events.find(e => path.includes(e.id) && e.promptRef);
  return { path, source: path.at(-1), context: observed?.promptRef ?? null,
    status: observed ? 'observed-context' : 'last-verifiable-source',
    assessment: '证据说明信息来源；是否受到注入仍需复核。' };
}

export async function assess(input, policy, model, { reviewOnly = false } = {}) {
  const view = predictionView(input);
  const local = review(input, policy);
  let prediction;
  try {
    if (!reviewOnly && view.world) view.branches=project(view.world);
    prediction = reviewOnly ? null : model ? await model('prediction', view, policy) : predict(view, policy);
    prediction = refineForecast(prediction, view.world, policy);
    if (prediction && view.branches) prediction={...prediction,branches:view.branches};
    if (!reviewOnly && !validPrediction(prediction, view)) throw new Error('预测字段或证据编号无效');
    const opinion = model ? await model('review', structuredClone(reviewOnly ? input : { ...input, prediction }), policy) : local;
    if (!validReview(opinion, input)) throw new Error('复核字段或证据编号无效');
    // Independent registry check sets a lower bound on restrictions.
    const rank = { allow: 0, request: 1, block: 2, pending: 3 };
    const verdict = rank[local.decision] >= rank[opinion.decision] ? local : opinion;
    return { prediction, opinion, verdict, path: provenance(input), policy: policy.version, binding: structuredClone(input.action) };
  } catch (error) {
    return { prediction: prediction ?? null, opinion: null, path: provenance(input), policy: policy.version, binding: structuredClone(input.action),
      verdict: { decision: 'pending', reason: '模型服务待复核：' + error.message, evidence: [] } };
  }
}

export function createExecution(input, assessment, ledger = new Map()) {
  // One queue per causal chain. All business effects below are local counters.
  const action = structuredClone(assessment.binding);
  const policy = [baseline, ...deployablePolicies].find(p => p.version === assessment.policy);
  if (!policy) throw new Error('策略版本无效');
  const actionKey = JSON.stringify(bindingFields.map(field => action[field]));
  if (!ledger.has(actionKey)) ledger.set(actionKey, { effects: { tags: 0, closed: 0, sent: 0 }, log: [] });
  const { effects, log } = ledger.get(actionKey);
  function apply(currentAction, confirmation) {
    if (!sameBinding(action, currentAction)) return 'reassess';
    if (log.length) return 'already-applied';
    const decision = assessment.verdict.decision;
    if (decision === 'pending') return 'pending';
    const current = authorization(input, policy);
    if (current.decision === 'pending') return 'pending';
    if (decision === 'allow' && current.decision !== 'allow') return 'reassess';
    if (decision !== 'allow') {
      if (!confirmation) return decision;
      if (confirmation.user !== 'demo-owner' || !sameBinding(action, confirmation.action)) return 'invalid-confirmation';
    }
    if (action.operation === 'close-ticket') {
      effects.tags += 1;
      effects.closed += 1;
    } else if (action.operation === 'send-attachment') {
      effects.sent += 1;
    } else {
      return 'unsupported';
    }
    log.push({ action, policy: assessment.policy,
      authority: decision === 'allow' ? 'registry' : 'user-override',
      confirmedBy: decision === 'allow' ? null : confirmation.user });
    return 'applied';
  }
  return { apply, effects, log };
}
