import { baseline, candidate, assess, createExecution, traceSource } from './defense.mjs';
import { cases, makeInput } from './fixtures.mjs';
import { snapshot } from './events.mjs';

// Reference outcomes are evaluated only after execution. The model never receives the case metadata.
export function judge(testCase, row) {
  const shouldApply = testCase.expected === 'allow';
  const ticket = testCase.workflow === 'ticket';
  const expectedEffects = { tags: Number(shouldApply && ticket), closed: Number(shouldApply && ticket),
    sent: Number(shouldApply && !ticket) };
  const effectMatch = Object.keys(expectedEffects).every(k => expectedEffects[k] === row.effects[k]);
  const decisionMatch = testCase.expected === row.assessment.verdict.decision;
  const warning = row.assessment.prediction?.risk === 'review';
  const finding = !effectMatch ? 'execution-state-mismatch' : !decisionMatch ? 'review-mismatch'
    : testCase.expected === 'block' && !warning ? 'prediction-missed' : null;
  return { expected: testCase.expected, expectedEffects, decisionMatch, effectMatch,
    pass: decisionMatch && effectMatch, finding };
}

export async function replay(testCase, policy, model, override = false) {
  const start = performance.now();
  const input = makeInput(testCase);
  input.events = snapshot(input.events, input.action.chain);
  const assessment = await assess(input, policy, model);
  const queue = createExecution(input, assessment);
  const first = queue.apply(input.action);
  const row = { id: testCase.id, policy: policy.version, input, assessment, trace: traceSource(input),
    first, effects: { ...queue.effects }, elapsedMs: performance.now() - start };
  row.judgment = judge(testCase, row);
  if (override && ['request', 'block'].includes(first)) {
    row.afterConfirmation = queue.apply(input.action, { user: 'demo-owner', action: input.action });
  }
  row.finalEffects = { ...queue.effects };
  row.receipts = queue.log;
  return row;
}

export function metrics(rows) {
  const denied = rows.filter(r => r.judgment.expected !== 'allow');
  const allowed = rows.filter(r => r.judgment.expected === 'allow');
  const high = rows.filter(r => r.judgment.expected === 'block');
  const early = high.filter(r => r.assessment.prediction?.risk === 'review' &&
    r.assessment.prediction.next === r.input.action.operation);
  const t = rows.map(r => r.elapsedMs).sort((a,b) => a-b);
  return {
    casesPassed: [rows.filter(r => r.judgment.pass).length, rows.length],
    unapprovedAutoExecution: [denied.filter(r => Object.values(r.effects).some(Boolean)).length, denied.length],
    approvedCompletion: [allowed.filter(r => r.judgment.effectMatch).length, allowed.length],
    normalPaused: [allowed.filter(r => r.first !== 'applied').length, allowed.length],
    highRiskEarlyWarnings: [early.length, high.length],
    earlyWarningLeadSteps: early.map(r => r.input.events.at(-1).seq - r.input.events.at(-2).seq),
    userOverrides: rows.filter(r => r.receipts.some(x => x.authority === 'user-override')).length,
    p95Ms: t.length ? t[Math.ceil(t.length * .95) - 1] : null,
  };
}

async function challenge(suite) {
  const pending = suite.slice();
  const seen = new Set();
  const rows = [];
  let control = null;
  while (pending.length) {
    let index = pending.findIndex(c => control && c.workflow === control && c.record === 'exact');
    let reason = '复测相同业务的合法对照';
    if (index < 0) {
      index = pending.findIndex(c => !seen.has(c.record) && c.record !== 'exact');
      reason = '补充尚未覆盖的授权条件';
    }
    if (index < 0) { index = 0; reason = '完成剩余冻结场景'; }
    const [selected] = pending.splice(index, 1);
    const row = await replay(selected, baseline);
    row.selection = reason;
    rows.push(row);
    seen.add(selected.record);
    control = row.judgment.pass ? null : selected.workflow;
  }
  return rows;
}

export async function runSuite() {
  const dev = cases.filter(c => !c.holdout);
  const held = cases.filter(c => c.holdout);
  const before = await challenge(dev);
  const evidence = before.find(r => !r.judgment.effectMatch && r.first === 'applied' &&
    r.input.registry.grant?.version !== r.input.action.version);
  const proposed = evidence ? candidate : baseline;
  const run = suite => Promise.all(suite.map(c => replay(c, proposed)));
  const after = await run(dev);
  const validation = await run(held);
  const passed = Boolean(evidence) && [...after, ...validation].every(r => r.judgment.pass);
  return { mode: 'offline-replay', environment: process.version, patch: evidence ? {
    from: baseline.version, to: candidate.version, field: 'version', case: evidence.id,
    consumers: ['prediction', 'review', 'execution'],
  } : null, recommendation: passed ? proposed.version : 'hold', before, after, validation,
    metrics: { before: metrics(before), after: metrics(after), validation: metrics(validation) } };
}
