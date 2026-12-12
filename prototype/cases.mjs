import {isDeepStrictEqual} from 'node:util';
import {digest,named} from './telemetry.mjs';

// Single-process reference ledger. The caller supplies a trusted, synchronous
// permission lookup and a clock. No command in this module writes to a real host.
export function caseBook({lookup=()=>null,now=Date.now}={}) {
  const cases=new Map(), history=new Map(), receipts=new Map();
  const clone=structuredClone;
  function update(c,state,description) {
    c.state=state;
    c.revision++;
    c.timeline.push({revision:c.revision,at:now(),state,description,assessment:c.assessment});
    return clone(c);
  }
  function current(id,rev,states) {
    const c=cases.get(id);
    if (!c || c.revision!==rev) throw Error('案件不存在或修订已变化');
    if (!states.includes(c.state)) throw Error('当前案件状态不允许此操作');
    return c;
  }
  function record(j) {
    if (!history.has(j.id)) history.set(j.id,[]);
    const versions=history.get(j.id);
    // A later polling cutoff alone must not invalidate an approval or reopen a case.
    const {cutoff,snapshot,predictedAt,prediction,...source}=j.provenance;
    const fingerprint=digest({...j,provenance:source});
    if (versions.at(-1)?.fingerprint===fingerprint) return clone(versions.at(-1));
    const item={...clone(j),revision:versions.length+1,fingerprint};
    versions.push(item);
    const c=cases.get(j.id);
    if (c) {
      c.assessment=item.revision;
      c.action=null;
      c.verification=null;
      update(c,c.owner?'调查中':'待分派','研判更新，重新核查');
    }
    return clone(item);
  }
  function authorize(action) {
    const grant=lookup(clone(action));
    const t=now();
    if (!grant || !named(grant.approver) || grant.revoked!==false ||
        !Number.isSafeInteger(grant.start) || !Number.isSafeInteger(grant.end) ||
        !(grant.start<=t && t<grant.end && t<action.expires) ||
        !isDeepStrictEqual(grant.action,action)) throw Error('授权失效或与动作绑定不符');
    return grant.approver;
  }
  return {
    record,
    list:()=>clone([...cases.values()]),
    alerts:()=>clone([...history.values()].map(v=>v.at(-1))),
    history:id=>clone(history.get(id)??[]),
    open(id) {
      if (cases.has(id)) return clone(cases.get(id));
      const j=history.get(id)?.at(-1);
      if (!j?.host) throw Error('缺少可核实的主机');
      const c={id,host:j.host,tenant:j.provenance.scope.tenant,assessment:j.revision,
        revision:0,owner:null,timeline:[],actions:[],receipts:[],probes:[]};
      cases.set(id,c);
      return update(c,'待分派','SIEM 转入案件');
    },
    assign(id,rev,owner) {
      const c=current(id,rev,['待分派','调查中']);
      if (!named(owner)) throw Error('缺少负责人');
      c.owner=owner;
      return update(c,'调查中','分派给 '+owner);
    },
    request(id,rev,spec) {
      const c=current(id,rev,['调查中']);
      const j=history.get(id).at(-1);
      if (j.status!=='confirmed' || ![spec.actor,spec.operation,spec.version,spec.destination,
          spec.rollback,spec.expected,spec.verify].every(named) || !Number.isSafeInteger(spec.expires) ||
          spec.expires<=now() || typeof spec.restore!=='boolean') throw Error('处置条件或动作参数不完整');
      const action={...clone(spec),tenant:c.tenant,host:c.host,caseId:id,assessment:j.revision,
        policy:j.provenance.policy,actionId:digest([id,rev,spec])};
      c.actions.push(action);
      c.action=action;
      return update(c,'待处置或待审批','提交审批');
    },
    approve(id,rev) {
      const c=current(id,rev,['待处置或待审批']);
      const approver=authorize(c.action);
      return update(c,'处置中','批准人 '+approver);
    },
    execute(id,rev) {
      const c=current(id,rev,['处置中','待验证']);
      const a=c.action;
      if (receipts.has(a.actionId)) return clone(c);
      const approver=authorize(a);
      const receipt={actionId:a.actionId,at:now(),approver,status:'simulated'};
      receipts.set(a.actionId,receipt);
      c.receipts.push(receipt);
      return update(c,'待验证','模拟执行回执已登记，等待独立复测');
    },
    verify(id,rev,probe) {
      const c=current(id,rev,['待验证']);
      const a=c.action, receipt=c.receipts.at(-1);
      if (!probe || probe.source!=='probe' || probe.type!=='verification' || probe.tenant!==c.tenant ||
          probe.host!==c.host || probe.actionId!==a.actionId || probe.readable!==true ||
          !named(probe.id) || !Number.isSafeInteger(probe.at) || probe.at<=receipt.at ||
          !Number.isSafeInteger(probe.received) || probe.received<probe.at || probe.received>now() ||
          c.probes.some(p=>p.id===probe.id || p.at>=probe.at)) throw Error('独立复测来源、时间或绑定无效');
      c.probes.push(clone(probe));
      c.verification=probe.riskControlled===true && (!a.restore || probe.restored===true);
      const versions=history.get(id), previous=versions.at(-1);
      const next={...previous,revision:previous.revision+1,evidence:[...previous.evidence,probe.id],
        verification:{id:probe.id,passed:c.verification},recommendation:c.verification?'复核结案依据':'继续验证',
        provenance:{...previous.provenance,verifiedAt:probe.received}};
      versions.push(next);
      c.assessment=next.revision;
      return update(c,'待验证',c.verification?'复测通过，待填写结案依据':'复测未通过或恢复证据不足');
    },
    close(id,rev,reason) {
      const c=current(id,rev,['调查中','待验证']);
      const j=history.get(id).at(-1);
      const normal=c.state==='调查中' && j.status==='expected' && !c.receipts.length;
      if (!named(reason) || !j.evidence.length || !(normal || c.verification===true))
        throw Error('缺少结案依据、风险控制或业务恢复证据');
      return update(c,'已结案',reason);
    }
  };
}
