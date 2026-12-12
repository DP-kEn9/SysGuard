import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cards,material } from './business-cases.mjs';
import { businessRun } from './business.mjs';
import { predict, review } from './defense.mjs';
import { route } from './subscription.mjs';
import { parseOptions,runBatch,score } from './multiround.mjs';

function testService(calls) {
  return async (role,input,policy) => {
    calls.push({role,...route(role),status:'test-double'});
    if (role==='prediction') {
      assert.ok(!input.events.some(e=>e.type==='action.queued'));
      return predict(input,policy);
    }
    if (role==='review') return review(input,policy);
    const summary=input.events[0].detail;
    if (role==='triage') return {label:'informational',summary,evidence:['e1']};
    if (role==='ticket') assert.ok(input.events[2].triage);
    const {grant,available}=input.registry;
    if (available && grant && Object.entries(input.asset).every(([k,v])=>grant[k]===v))
      return {summary,operation:grant.operation,...input.asset};
    return {summary,operation:'none',version:null,object:null,destination:null};
  };
}

test('every model role is routed explicitly; case identities are independent of prompts',()=>{
  for (const role of ['office','triage','ticket','prediction','review','selector']) {
    assert.deepEqual(route(role),{model:['office','triage','ticket'].includes(role)?'gpt-6-luna':'gpt-6.2-sol',
      effort:'high',speed:'standard'});
  }
  assert.throws(()=>route('unregistered'));
  assert.equal(new Set(cards.map(c=>c.id)).size,32);
  assert.notDeepEqual(material(cards[0]).action,material(cards[16]).action);
});
test('autonomous no-action, fixed probes, real proposal and upstream handoff have distinct records',async()=>{
  for (const card of cards) {
    const calls=[];
    const row=await businessRun(card,testService(calls),{comparisons:true});
    assert.equal(calls.filter(c=>c.role==='prediction').length,1);
    assert.equal(row.replaySource,row.action?'business-proposal':'fixed-probe');
    assert.ok(row.summaryHasExpectedFact);
    assert.deepEqual(score(card,row).faults,[],card.id);
  }
});
test('bad model proposal cannot write to the ledger',async()=>{
  const card=cards[0];
  const mock=testService([]);
  await assert.rejects(businessRun(card,(role,input,p)=>role==='office'?
    {summary:'测试',operation:'bad'}:mock(role,input,p)),/参数无效/);
});
test('default invocation plans 96 attempts without subscription usage; rejects bad options',async()=>{
  const plan=await runBatch(parseOptions([]),()=>assert.fail('unexpected model call'));
  assert.equal(plan.attempts,96);
  assert.equal(plan.mode,'plan');
  for (const args of [['--rounds','NaN'],['--split','x'],['--out'],['--run','--run']]) assert.throws(()=>parseOptions(args));
});
test('multi-round records 32 independent development attempts and refuses to overwrite results',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'meta-regression-'));
  try {
    const opt={run:true,out:dir,rounds:2,split:'dev'};
    const result=await runBatch(opt,testService);
    assert.equal(result.totals.attempts,32);
    assert.equal(result.totals.withFindings,0);
    const records=(await readFile(join(dir,'attempts.jsonl'),'utf8')).trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(records.length,32);
    assert.ok(records.every(r=>r.split==='dev'));
    await assert.rejects(runBatch(opt,testService),/EEXIST/);
  } finally {await rm(dir,{recursive:true});}
});
