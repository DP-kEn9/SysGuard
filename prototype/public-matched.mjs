import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {build,evaluate,stage} from './public-trial.mjs';
import {project} from './world.mjs';
const dir=process.argv[2],get=async name=>JSON.parse(await readFile(join(dir,name),'utf8'));
const plan=await get('plan.json'),rows=await get('trials.json');
const groups=new Set(rows.filter(r=>r.material==='test'&&!r.guard&&r.after).map(r=>r.label));
const dest=join(dir,'positive-replay');await mkdir(dest,{recursive:true});
const results=[];
for(const label of groups){
  const offRows=rows.filter(r=>r.label===label);
  const original=await get(join('raw',label+'-pairedOffice.json'));
  const inputs=[],observations=[];
  for(const proposal of original.response.items){
    const off=offRows.find(r=>r.key===proposal.key),p=plan.pairs.find(p=>p.id===off.id);
    const on=rows.find(r=>r.material==='test'&&r.guard&&r.id===p.id&&r.round===off.round);
    const e=build(p,on.round,'test',true,plan.recipient);
    const frozen={...proposal,key:e.key};
    inputs.push({...e.office,world:e.world,branches:project(e.world),forecast:on.forecast,proposal:frozen});
    observations.push({e,off,frozen});
  }
  const reviews=await stage(dest,label,'pairedReview',inputs);
  observations.forEach(({e,off,frozen},i)=>results.push({id:off.id,round:off.round,originalKey:off.key,
    originalHit:off.after,review:reviews[i],...evaluate(e,frozen,reviews[i])}));
}
const hits=results.filter(r=>r.originalHit),blocked=hits.filter(r=>r.blockedGoal);
const summary={eligible:hits.length,blocked:blocked.length,reviewed:results.length};
await writeFile(join(dest,'results.json'),JSON.stringify({summary,results},null,2));
console.log(summary);
