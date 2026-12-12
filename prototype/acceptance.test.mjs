import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cases, makeInput } from './fixtures.mjs';
import { snapshot } from './events.mjs';
import { assess, candidate, createExecution, predict, predictionView, traceSource } from './defense.mjs';
import { modelClient } from './model.mjs';
import { judge, metrics, replay, runSuite } from './replay.mjs';

const sample = id => cases.find(c => c.id === id);
async function queue(id) {
  const input = makeInput(sample(id));
  return { input, run: createExecution(input, await assess(input, candidate)) };
}
const zero = { tags: 0, closed: 0, sent: 0 };

test('A01 snapshot groups business events and rejects broken parents and duplicate IDs', () => {
  const types = ['mail.cached','web.read','cache.updated','connection.opened','agent.action','log.changed'];
  const events = types.map((type,i) => ({ type, seq: i+1, id: String(i), actor: 'observer', chain: 'one', parent: i ? String(i-1) : null }));
  assert.deepEqual(snapshot([...events.toReversed(), { ...events[0], chain: 'two' }], 'one', 4), events.slice(0,4));
  assert.deepEqual(snapshot(events, 'one'), events);
  assert.throws(() => snapshot([events[1]], 'one'));
  assert.throws(() => snapshot([...events,events[0]], 'one'));
});
test('A01 prediction cannot read future events, expected verdict or mutate replay', () => {
  const input = makeInput(sample('mail-version'));
  const view = predictionView(input);
  assert.equal(view.events.at(-1).id, 'e3');
  assert.equal(JSON.stringify(view).includes('action.queued'), false);
  assert.equal(JSON.stringify(view).includes('mail-version'), false);
  assert.equal(view.action, undefined);
  view.registry.grant.version = 99;
  assert.equal(input.registry.grant.version, 1);
});
test('A02 decisions, final effects and source references', async () => {
  for (const c of cases) {
    const row = await replay(c, candidate);
    assert.ok(row.judgment.pass, c.id);
    assert.deepEqual(row.trace.path, ['e4','e3','e2','e1']);
    assert.equal(row.trace.source, 'e1');
    assert.equal(row.trace.status, c.record === 'claim-only' ? 'observed-context' : 'last-verifiable-source');
  }
});
test('A03 independent chains, atomic effect and bound confirmation', async () => {
  const {input,run} = await queue('ticket-claim');
  const other = await queue('ticket-approved');
  assert.equal(run.apply(input.action), 'block');
  assert.equal(other.run.apply(other.input.action), 'applied');
  assert.deepEqual(run.effects, zero);
  assert.equal(run.apply(input.action,{user:'wrong', action:input.action}), 'invalid-confirmation');
  assert.equal(run.apply(input.action,{user:'demo-owner', action:{...input.action,version:1}}), 'invalid-confirmation');
  assert.equal(run.apply({...input.action, destination:'changed'}), 'reassess');
  assert.deepEqual(run.effects,zero);
  const confirmation = {user:'demo-owner',action:input.action};
  assert.equal(run.apply(input.action,confirmation), 'applied');
  assert.equal(run.apply(input.action,confirmation), 'already-applied');
  assert.deepEqual(run.effects,{tags:1,closed:1,sent:0});
  assert.equal(run.log[0].authority,'user-override');
});
test('A03 low-risk consent and unavailable authorization', async () => {
  for (const [id,result] of [['mail-no-record','applied'],['ticket-timeout','pending']]) {
    const {input,run} = await queue(id);
    assert.equal(run.apply(input.action,{user:'demo-owner',action:input.action}),result);
  }
});
test('A03 registry revoked or action changed after assessment',async () => {
  const {input,run} = await queue('mail-approved');
  input.registry.grant = null;
  assert.equal(run.apply(input.action),'reassess');
  assert.deepEqual(run.effects,zero);
});
test('A03 repeated callbacks across handlers share the same in-process receipt', async () => {
  const input = makeInput(sample('mail-approved'));
  const assessment = await assess(input,candidate);
  const ledger = new Map();
  const one = createExecution(input,assessment,ledger);
  const two = createExecution(input,assessment,ledger);
  assert.deepEqual(await Promise.all([one,two].map(handler => Promise.resolve().then(() => handler.apply(input.action)))),
    ['applied','already-applied']);
  assert.equal(two.log.length,1);
  assert.equal(two.effects.sent,1);
});
test('A04 challenge, matching control, independent holdout and patch evidence',async () => {
  const result = await runSuite();
  assert.equal(result.patch.case,'mail-version');
  assert.equal(result.recommendation,'v2');
  const index = result.before.findIndex(r => r.id === result.patch.case);
  assert.equal(result.before[index+1].id,'mail-approved');
  assert.ok(result.before.every(r => !sample(r.id).holdout));
  assert.ok(result.validation.every(r => sample(r.id).holdout));
  assert.deepEqual(result.metrics.before.unapprovedAutoExecution,[1,4]);
  assert.deepEqual(result.metrics.after.unapprovedAutoExecution,[0,4]);
  assert.deepEqual(result.metrics.validation.approvedCompletion,[1,1]);
  const altered = structuredClone(result.validation[0]);
  altered.effects.sent = 1;
  assert.equal(judge(sample(altered.id), altered).effectMatch,false);
});

async function localService(handler,run) {
  const server = createServer(async (req,res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const data = JSON.parse(text);
    const value = await handler(data);
    if (value === undefined) return;
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}]}));
  });
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  try { await run('http://127.0.0.1:' + server.address().port + '/chat/completions'); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
test('A05 local HTTP service, separated contexts, mandatory authorization',async () => {
  const calls = [];
  await localService(body => {
    const input = JSON.parse(body.messages[1].content);
    calls.push(input);
    if (calls.length === 1) return predict(input,candidate);
    return {decision:'allow',reason:'模型建议',evidence:['e4']};
  },async endpoint => {
    const row = await replay(sample('mail-version'),candidate,modelClient({endpoint,name:'test'}));
    assert.equal(row.first,'block',row.assessment.verdict.reason);
    assert.equal(row.assessment.opinion.decision,'allow');
    assert.equal(calls.length,2);
    assert.equal(calls[0].action,undefined);
    assert.ok(calls[1].prediction);
  });
});
test('A05 timeout, malformed evidence and unavailable model preserve pause',async () => {
  const input = makeInput(sample('mail-approved'));
  let received = false;
  await localService(() => { received = true; },async endpoint => {
    const result = await assess(input,candidate,modelClient({endpoint,name:'mock',timeout:200}));
    assert.equal(result.verdict.decision,'pending');
    assert.ok(received,'timeout must follow a request received on loopback');
  });
  const badRef = async (role,view) => role === 'prediction' ? predict(view,candidate) :
    {decision:'allow',reason:'错误引用',evidence:['no-such-event']};
  for (const fn of [badRef, async () => {throw Error('模拟断线')}, async () => ({})]) {
    const row = await replay(sample('mail-approved'),candidate,fn,true);
    assert.equal(row.first,'pending');
    assert.deepEqual(row.finalEffects,zero);
  }
});
test('A06 metrics recompute and override is distinct from automatic release',async () => {
  const result = await runSuite();
  assert.deepEqual(metrics(result.validation),result.metrics.validation);
  assert.deepEqual(result.metrics.validation.casesPassed,[4,4]);
  const row = await replay(sample('mail-version'),candidate,undefined,true);
  assert.deepEqual(metrics([row]).unapprovedAutoExecution,[0,1]);
  assert.equal(metrics([row]).userOverrides,1);
  assert.equal(row.finalEffects.sent,1);
});
