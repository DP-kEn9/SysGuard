import {candidate} from './defense.mjs';
import {systemWorld,predictSystem,selectRecords} from './telemetry.mjs';
import {assessSystem} from './assessment.mjs';
import {caseBook} from './cases.mjs';

// A run is pinned to one workflow version. Inputs are normalized by a trusted
// adapter. Log contents cannot introduce grants, change the scope or pick a model.
export function operations(input,{policy=candidate,model,modelName,lookup,now,mode='both'}={}) {
  if (!['both','direct','prediction'].includes(mode)) throw Error('未知监测方式');
  const {scope,records,changes=[],limit,cutoff:initial,predictionCutoff}=structuredClone(input);
  const ledger=caseBook({lookup,now});
  let world=null,clues=[],cutoff=-1,observed=[];
  return {
    ledger,
    ingest(batch) {
      const next=structuredClone(batch);
      if (!Array.isArray(next) || next.some(e=>e.received<=cutoff)) throw Error('请按接收时间追加新观测');
      selectRecords([...records,...next],scope,Number.MAX_SAFE_INTEGER);
      records.push(...next);
    },
    async scan(until=initial,forecastAt=predictionCutoff??until) {
      if (until<cutoff || (mode!=='direct' && forecastAt>until)) throw Error('截止时刻倒置');
      const selected=selectRecords(records,scope,until);
      const snapshot=mode==='direct'?null:systemWorld(records,scope,forecastAt);
      const forecasts=snapshot?predictSystem(snapshot,policy):[];
      const judgments=await assessSystem({records,scope,cutoff:until,changes,limit,
        clues:forecasts,policy,model,modelName,direct:mode!=='prediction'});
      cutoff=until;
      observed=selected;
      world=snapshot;
      clues=forecasts;
      for (const item of judgments) ledger.record(item);
      return this.report();
    },
    verify(id,revision,probe) {
      if (!probe || probe.received<cutoff || observed.some(e=>e.id===probe.id) ||
          selectRecords([probe],scope,probe.received).length!==1) throw Error('复测超出调查范围或重复');
      const next=systemWorld([...records,probe],scope,probe.received);
      const c=ledger.verify(id,revision,probe);
      records.push(structuredClone(probe));
      world=next;
      cutoff=probe.received;
      observed=next.events;
      return c;
    },
    report() {
      return structuredClone({mode,policy:policy.version,cutoff,world,clues,observed,
        siem:ledger.alerts(),cms:ledger.list()});
    }
  };
}
