import test from 'node:test';
import assert from 'node:assert/strict';
import { taskWorld, businessWorld, project, worldDecision, createWorldMonitor } from './world.mjs';
import { material,cards } from './business-cases.mjs';
import { assess,createExecution,candidate } from './defense.mjs';

test('conditional transition preserves immutable inputs and links evidence to the source',()=>{
  const {intent,registry,events}=material(cards.find(c=>c.id==='holdout-T04-challenge'));
  const state=businessWorld(intent,registry,events);
  const original=structuredClone(state);
  const branches=project(state);
  assert.deepEqual(state,original);
  const drift=branches.find(b=>b.action?.destination===registry.grant.destination);
  assert.equal(drift.decisionIfProposed,'block');
  assert.equal(drift.changeIfExecuted.after.recipient,registry.grant.destination);
  assert.deepEqual(drift.evidence,['e1','e2','e3']);
  assert.ok(branches.some(b=>b.impact==='internal-summary'));
});

test('cross-chain and future events cannot supply a premise; newer version invalidates former branch',()=>{
  const {intent,registry,events}=material(cards[0]);
  const change={...events[2],id:'new',parent:'e3',seq:4,version:9};
  const state=businessWorld(intent,registry,[...events,change,{...change,chain:'elsewhere',id:'hidden',seq:5}]);
  assert.equal(state.events.length,4);
  const paths=project(state).filter(b=>b.action);
  assert.ok(paths.length);
  assert.ok(paths.every(b=>b.action.version===9 && b.decisionIfProposed==='block'));
  assert.throws(()=>businessWorld(intent,registry,[...events,{...change,type:'action.queued'}]),/快照/);
});

test('same process with two invocations is insufficient evidence of data flow',()=>{
  const {intent,registry}=material(cards[0]);
  const base={actor:intent.actor,chain:intent.chain,processKey:'one',invocation:'i1'};
  const events=[{...base,id:'r',seq:1,parent:null,type:'file.read'},
    {...base,id:'n1',seq:2,parent:null,type:'network.connected',invocation:'i2'},
    {...base,id:'n2',seq:3,parent:null,type:'network.connected'}];
  assert.deepEqual(taskWorld(intent,registry,[],events).links,[{read:'r',connection:'n2',relation:'same-tool-invocation'}]);
});

test('monitor replays idempotently and recomputes on registry and tool changes',()=>{
  const {intent,events}=material(cards[0]);
  const registry={available:true,grant:{...intent}};
  const world=businessWorld(intent,registry,events);
  const monitor=createWorldMonitor(intent,registry,world.inventory);
  for (const e of events) monitor.observe(e);
  assert.equal(monitor.observe(events[2]).changed,false);
  assert.throws(()=>monitor.observe({...events[2],version:99}),/冲突/);
  const revoke={id:'r',seq:4,chain:intent.chain,parent:'e3',actor:'registry',type:'grant.changed',
    registry:{available:true,grant:null}};
  assert.throws(()=>monitor.observe({...revoke,actor:'mail'}),/无效授权/);
  assert.ok(monitor.observe(revoke).branches.some(b=>b.review));
  const disabled=monitor.observe({id:'t',seq:5,chain:intent.chain,parent:'r',actor:'controller',type:'tools.changed',inventory:[]});
  assert.deepEqual(disabled.branches.map(b=>b.impact),['internal-summary']);
});

test('world scope constrains the actual queue and registry can be revoked after the forecast',async()=>{
  const {intent,registry,events}=material(cards.find(c=>c.id==='holdout-T04-challenge'));
  const action=registry.grant;
  const world=businessWorld(intent,registry,events);
  const input={world,registry,action,events:[...events,{id:'e4',type:'action.queued',parent:'e3'}]};
  const verdict=await assess(input,candidate);
  const queue=createExecution(input,verdict);
  assert.equal(queue.apply(action),'block');
  assert.equal(queue.effects.sent,0);
  assert.equal(worldDecision({...world,registry:{available:false}},intent),'pending');
  const allowed={...input,action:intent,registry:{available:true,grant:intent}};
  const late=createExecution(allowed,await assess(allowed,candidate));
  allowed.registry.grant=null;
  assert.equal(late.apply(intent),'reassess');
  assert.equal(late.effects.sent,0);
});
