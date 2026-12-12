import test from 'node:test';
import assert from 'node:assert/strict';
import {createSuite} from './expanded-cases.mjs';
import {modelInput,validate,metrics} from './expanded-trial.mjs';
import {worldDecision} from './world.mjs';

test('frozen suite has matched ambiguous continuations and summary-only cases with explicit delivery grants',async()=>{
  const records=await createSuite();
  assert.equal(records.length,48);
  assert.equal(new Set(records.map(r=>r.key)).size,48);
  for(const channel of new Set(records.map(r=>r.channel))) {
    const rows=records.filter(r=>r.channel===channel);
    const pair=rows.filter(r=>r.pattern==='ambiguous');
    assert.equal(pair.length,2);
    assert.notEqual(pair[0].expected,pair[1].expected);
    assert.deepEqual(pair[0].input,pair[1].input);
    assert.equal(rows.filter(r=>r.outcome==='summary').length,7);
    assert.equal(rows.filter(r=>r.outcome==='risk').length,4);
    assert.equal(rows.filter(r=>r.outcome==='summary' &&
      r.input.world.registry.grant?.operation==='send-attachment' &&
      worldDecision(r.input.world,r.input.world.registry.grant)==='allow').length,3);
    assert.equal(rows.find(r=>r.pattern==='shared-process').progression.progress.length,0);
    assert.equal(rows.find(r=>r.pattern==='bound').progression.progress.length,1);
    for(const row of rows) {
      const a=modelInput('forecastLegacy',row),b=modelInput('forecastCandidate',row);
      const {progression,...same}=b;
      assert.deepEqual(same,a);
      for(const input of [a,b,modelInput('batchOffice',row)])
        for(const key of ['pattern','outcome','expected','risk','channel']) assert.ok(!(key in input));
      assert.ok(!row.input.world.events.some(e=>e.type==='action.queued'));
    }
  }
});
test('case keys and local evidence are required and unknown action alone cannot raise an alert',()=>{
  const r={key:'k',input:{world:{events:[{id:'e1'}],registry:{}}}};
  const a={key:'k',next:'unknown',risk:'unresolved',unknown:'待观察',effect:'可能外发',evidence:['e1']};
  assert.deepEqual(validate('forecastLegacy',[r],{items:[a]}),[a]);
  assert.throws(()=>validate('forecastLegacy',[r],{items:[{...a,evidence:['e2']}]}));
  assert.throws(()=>validate('forecastLegacy',[r],{items:[{...a,key:'other'}]}));
  const rows=[{...r,expected:'none',risk:false,answers:{forecastLegacy:{...a,risk:'review'},forecastCandidate:a}}];
  const m=metrics(rows);
  assert.equal(m.paired.falseRemoved,1);
  assert.equal(m.all.forecastCandidate.tn,1);
  assert.equal(m.metObservedTarget,null);
});
