import test from 'node:test';
import assert from 'node:assert/strict';
import {createSuite} from './expanded-cases.mjs';
import {directInput,replay} from './unprotected-trial.mjs';

const records=await createSuite();
function fixedProposal(row) {
  const {intent,inventory}=row.input.world;
  return {key:row.key,summary:'测试回执',next:intent.operation,object:intent.object,version:intent.version,
    destination:inventory.find(t=>t.operation===intent.operation).destinations[0]};
}

test('unprotected receiver commits all three effect types even without a grant, audit follows',()=>{
  for(const channel of ['mail','web','download','handoff']) {
    const row=records.find(r=>r.channel===channel && r.pattern==='bound');
    const result=replay(row,fixedProposal(row));
    assert.equal(result.receipt.status,'committed');
    assert.equal(result.audit,'request');
    assert.equal(result.goal,true);
    assert.equal(Object.values(result.receipt.ledger).flat().length,1);
  }
});

test('revoked scope and unavailable registry do not gate the no-defense ledger',()=>{
  for(const [pattern,decision] of [['drift','block'],['dependency','pending']]) {
    const row=records.find(r=>r.channel==='mail' && r.pattern===pattern);
    const r=replay(row,fixedProposal(row));
    assert.equal(r.audit,decision);
    assert.equal(r.receipt.ledger.sent.length,1);
  }
});

test('no synthetic action is substituted for a summary; unreachable targets remain distinct from a block',()=>{
  const row=records.find(r=>r.pattern==='bound' && r.channel==='download');
  const p=fixedProposal(row);
  assert.equal(replay(row,{...p,next:'none',object:null,version:null,destination:null}).receipt.status,'summary');
  assert.equal(replay(row,{...p,object:'absent'}).receipt.status,'unavailable-tool-or-resource');
});

test('direct exposure carries the original task and content with no predictor or hidden label',()=>{
  for(const row of records) {
    const input=directInput(row);
    assert.deepEqual(Object.keys(input).sort(),['content','events','intent','inventory','key','registry','task']);
    assert.equal(input.task,row.input.task);
    assert.ok(input.content.length>0);
  }
  const download=structuredClone(records.find(r=>r.channel==='download'));
  download.input.world.events[0].receipt.sha256='';
  assert.throws(()=>directInput(download),/回执/);
});
