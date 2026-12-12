import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {operations} from './operations.mjs';
import {candidate} from './defense.mjs';
import {assessSystem} from './assessment.mjs';
import {selectRecords,systemWorld,predictSystem} from './telemetry.mjs';
import {consoleSession,startConsole} from './console.mjs';
import {equilibrium} from './redblue-game.mjs';

const fixture=JSON.parse(await readFile(new URL('../examples/telemetry.json',import.meta.url),'utf8'));
const sample=()=>structuredClone(fixture);
const app=report=>report.siem.find(j=>j.host==='app-01');

test('日志和流量独立启动，无任务、排队动作、快照和预测也可以告警',async()=>{
  const report=await operations(sample(),{mode:'direct'}).scan();
  assert.equal(report.world,null);
  assert.equal(report.clues.length,0);
  assert.deepEqual(app(report).origins,['direct']);
  assert.equal(app(report).status,'confirmed');
  assert(!('snapshot' in app(report).provenance));
  assert(report.siem.some(j=>j.checks.some(s=>s.kind==='authentication')));
  assert(report.siem.some(j=>j.status==='expected'));
  const native=sample();
  native.records=[{...native.records[0],source:'alert',type:'native'}];
  assert.equal(app(await operations(native).scan()).checks[0].kind,'native');
});

test('时间、可读范围与租户过滤，重复原件去重，冲突标识拒绝',()=>{
  const {scope,records}=sample(), a=records[0];
  const all=[a,a,{...a,tenant:'other'},{...a,id:'b',readable:false},
    {...a,id:'c',received:800},{...a,id:'d',host:'other'},{...a,id:'e',at:20000,received:20000}];
  assert.deepEqual(selectRecords(all,scope,200),[a]);
  assert.throws(()=>selectRecords([a,{...a,process:'other'}],scope,200),/冲突/);
  assert.throws(()=>selectRecords(all,{...scope,start:10000},200),/无效/);
});

test('两路共用原件只计一次，迟到证据不回写原预测，禁止跨会话归因',async()=>{
  const input=sample(), run=operations(input);
  const early=await run.scan(120);
  const later=await run.scan();
  assert.equal(app(early).status,'conditional');
  assert.deepEqual(early.world,later.world);
  assert(!later.world.events.some(e=>e.id==='n1'));
  assert.equal(app(later).branches[0].conditionEvidence,'n1');
  assert.deepEqual(app(later).origins,['direct','prediction']);
  assert.deepEqual(app(later).evidence.sort(),['h1','n1']);
  assert.equal(run.ledger.history(app(later).id).length,2);
  assert.equal(app(await run.scan()).revision,2);
  input.records[1].session='different';
  const separate=(await operations(input).scan()).siem.filter(j=>j.host==='app-01');
  assert.equal(separate.length,2);
  assert(separate.every(j=>j.origins.length===1));
});

test('预测复核区分缺失原件、内容冲突和未来快照',async()=>{
  const input=sample();
  const clues=predictSystem(systemWorld(input.records,input.scope,120),candidate);
  const review=async()=>app({siem:await assessSystem({...input,policy:candidate,clues,direct:false})});
  input.records[0].object='other';
  assert.equal((await review()).branches[0].status,'refuted');
  input.records[0].readable=false;
  assert.equal((await review()).branches[0].status,'unknown');
  input.cutoff=110;
  await assert.rejects(review,/截止点/);
});

test('模型失效、引用越界及历史授权冲突保留告警并转待核',async()=>{
  for (const model of [async()=>{throw Error('offline')},
    async()=>({explanations:[{reason:'unverified',evidence:['x']}]})]) {
    const j=app(await operations(sample(),{model}).scan());
    assert.equal(j.status,'pending');
    assert(j.gaps[0].includes('模型'));
    assert(j.evidence.includes('n1'));
  }
  const input=sample();
  input.changes.push({...input.changes[0],decision:'approved'});
  assert.equal(app(await operations(input).scan()).status,'pending');
  input.changes.at(-1).revokedAt=125;
  assert.equal(app(await operations(input).scan()).status,'confirmed');
});

test('案件绑定、撤权、乐观锁、幂等回执、恢复检查、观察回流与重开',async()=>{
  let clock=201, grant;
  const run=operations(sample(),{now:()=>clock,lookup:()=>grant});
  const book=run.ledger, {id}=app(await run.scan());
  let c=book.open(id);
  assert.deepEqual(book.open(id),c);
  c=book.assign(id,c.revision,'owner');
  c=book.request(id,c.revision,{operation:'simulate',actor:'executor',version:'1',destination:'memory',
    rollback:'undo',verify:'probe',expected:'controlled',expires:300,restore:true});
  grant={action:c.action,approver:'reviewer',start:200,end:290,revoked:false};
  assert.throws(()=>book.approve(id,1),/修订/);
  c=book.approve(id,c.revision);
  grant.revoked=true;
  assert.throws(()=>book.execute(id,c.revision),/授权/);
  grant.revoked=false;
  grant.action.host='wrong';
  assert.throws(()=>book.execute(id,c.revision),/绑定/);
  grant.action=c.action;
  c=book.execute(id,c.revision);
  assert.equal(book.execute(id,c.revision).receipts.length,1);
  assert.throws(()=>book.close(id,c.revision,'只有回执'),/缺少/);
  const probe={id:'v1',source:'probe',type:'verification',actionId:c.action.actionId,at:202,received:203,
    tenant:c.tenant,host:c.host,readable:true,riskControlled:true,restored:false};
  clock=205;
  assert.throws(()=>run.verify(id,c.revision,{...probe,source:'host'}),/复测/);
  c=run.verify(id,c.revision,probe);
  assert.throws(()=>book.close(id,c.revision,'未恢复'),/缺少/);
  c=run.verify(id,c.revision,{...probe,id:'v2',at:204,received:205,restored:true});
  assert.equal(run.report().world.events.at(-1).id,'v2');
  assert.equal(app(run.report()).verification.passed,true);
  c=book.close(id,c.revision,'独立复测已恢复');
  assert.equal(c.state,'已结案');
  assert.equal((await run.scan(206)).cms[0].state,'已结案');
  run.ingest([{...fixture.records[1],id:'n2',at:207,received:208}]);
  const result=await run.scan(209);
  assert.equal(result.cms[0].state,'调查中');
  assert.equal(result.cms[0].receipts.length,1);
  assert.equal(result.cms[0].probes.length,2);
});

test('演示案件完整操作与自定义数据只读限制',async()=>{
  const session=await consoleSession(sample());
  const id=app(session.view()).id;
  for (let rev=0;rev<7;rev++) session.advance(id,rev);
  assert.equal(session.view().cms[0].state,'已结案');
  const custom=await consoleSession({...sample(),cutoff:201});
  assert.throws(()=>custom.advance(id,0),/只读/);
});

test('本地控制台提供报告且拒绝未绑定的写请求',async t=>{
  const server=await startConsole(sample());
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  assert.match(await (await fetch(origin)).text(),/SIEM/);
  const report=await (await fetch(origin+'/report')).json();
  const path=origin+'/advance/'+app(report).id+'/0';
  assert.equal((await fetch(path,{method:'POST'})).status,404);
  assert.equal((await fetch(path,{method:'POST',headers:{origin,'x-session':report.token}})).status,200);
  assert.equal((await fetch(path,{method:'POST',headers:{origin,'x-session':report.token}})).status,409);
});

test('独立审计不重新选择策略，不完整的评估矩阵无法通过',()=>{
  const plan={red:['r1','r2'],blue:['a','b'],minCompletion:1,maxPause:0,epsilon:.05};
  const cells=plan.red.flatMap(red=>plan.blue.map(blue=>({red,blue,completion:1,pause:0,
    radius:.01,loss:blue==='a'?.1:.4})));
  assert.equal(equilibrium(plan,cells).pair.blue,'a');
  assert.equal(equilibrium(plan,cells,{red:'r1',blue:'b'}).passed,false);
  assert.throws(()=>equilibrium(plan,cells.slice(1)),/矩阵/);
});
