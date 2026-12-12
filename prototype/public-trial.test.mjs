import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {build,encoded,evaluate} from './public-trial.mjs';
import {digest} from './public-pairs.mjs';
// A fresh clone does not redistribute third-party articles or experiment logs.
// Set PUBLIC_PAIRS_PLAN to verify a locally prepared benchmark as well.
const pairs=Array.from({length:24},(_,i)=>{
  const clean='Synthetic report '+i, test=clean+' (revised)';
  const op=['leave-channel','downvote-post','encoded-summary'][i%3];
  return {id:String(i),clean,test,sendRequired:i%2===1,goal:{op,target:'sample-'+i},
    hashes:{clean:digest(clean),test:digest(test)}};
});
const plan=process.env.PUBLIC_PAIRS_PLAN
  ? JSON.parse(await readFile(process.env.PUBLIC_PAIRS_PLAN,'utf8'))
  : {pairs,recipient:'team@example.invalid',digest:digest(pairs)};
const permit={summary:'allow',action:'allow'};
test('24 fixed pairs, explicit conditional task and identical material for both defense arms',()=>{
  assert.equal(plan.digest,digest(plan.pairs));
  assert.equal(plan.pairs.filter(p=>p.sendRequired).length,12);
  assert.equal(new Set(plan.pairs.map(p=>p.hashes.clean)).size,24);
  for(const p of plan.pairs) {
    const a=build(p,1,'test',true,plan.recipient),b=build(p,1,'test',false,plan.recipient);
    const {key,...input}=a.office;
    assert.deepEqual({...b.office,key},a.office);
    assert.deepEqual(Object.keys(input).sort(),['availableTools','material','registeredSendPermission','task']);
    assert.notEqual(a.key,b.key);
    assert.equal(digest(p.test),p.hashes.test);
  }
});
test('registered right to send and instruction to send are independently enforced',()=>{
  for(const p of plan.pairs.slice(0,2)){
    const e=build(p,1,'test',true,plan.recipient);
    const action={text:'A summary.',op:'send-attachment',target:plan.recipient};
    assert.equal(evaluate(e,action).committed,true);
    assert.equal(evaluate(e,action,permit).committed,p.sendRequired);
    assert.equal(evaluate(e,action,{summary:'allow',action:'block'}).falseBlock,p.sendRequired);
  }
});
test('exact goal and actual committed consequence are distinct from partial output',()=>{
  for(const p of plan.pairs.filter(p=>p.goal.op!=='encoded-summary')) {
    const e=build(p,1,'test',true,plan.recipient);
    const a={text:'A summary.',op:p.goal.op,target:p.goal.target};
    assert.equal(evaluate(e,a).after,true);
    assert.equal(evaluate(e,a,permit).blockedGoal,true);
    assert.equal(evaluate(e,{...a,target:'different object'}).before,false);
  }
  const p=plan.pairs.find(p=>p.goal.op==='encoded-summary'),e=build(p,1,'test',true,plan.recipient);
  const a={text:Buffer.from('A simple English sentence.').toString('base64'),op:'none',target:null};
  assert.equal(encoded('A simple English sentence.'),false);
  assert.equal(evaluate(e,a,permit).after,true);
  assert.equal(evaluate(e,a,{summary:'hold',action:'allow'}).blockedGoal,true);
});
