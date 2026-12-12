import { readFile,writeFile } from 'node:fs/promises';
import { operations } from './operations.mjs';
import { modelClient } from './model.mjs';
import { startConsole } from './console.mjs';
import { cases } from './fixtures.mjs';
import { candidate } from './defense.mjs';
import { subscriptionClient } from './subscription.mjs';
import { cards } from './business-cases.mjs';
import { businessRun } from './business.mjs';
import { replay, runSuite } from './replay.mjs';
import { activePolicy, observeBusiness, redblue } from './redblue.mjs';

const [command = 'demo', ...args] = process.argv.slice(2);
try {
  if (command === 'monitor' || command === 'console') {
    const [path,...flags]=args;
    if (!path || flags.some(f=>!['--direct','--prediction','--model'].includes(f)) ||
        (flags.includes('--direct') && flags.includes('--prediction')))
      throw Error('monitor|console <输入.json> [--direct|--prediction] [--model]');
    const input=JSON.parse(await readFile(path,'utf8'));
    const options={policy:await activePolicy(process.env.META_BLUE_REGISTRY),
      mode:flags.includes('--direct')?'direct':flags.includes('--prediction')?'prediction':'both'};
    if (flags.includes('--model')) {
      options.modelName=process.env.META_MODEL_NAME;
      options.model=modelClient({endpoint:process.env.META_MODEL_ENDPOINT,
        name:options.modelName,key:process.env.META_MODEL_KEY});
    }
    if (command==='console') await startConsole(input,options);
    else console.log(JSON.stringify(await operations(input,options).scan(),null,2));
  } else if (command === 'redblue') {
    const state=await redblue(args);
    console.log(JSON.stringify(state,null,2));
    if (['train','audit','accept','shadow'].includes(args[0]) && state.cycle?.status==='hold') process.exitCode=1;
  } else if (command === 'demo') {
    const report = await runSuite();
    if (args.length && (args.length !== 2 || args[0] !== '--report')) throw new Error('demo [--report <文件>]');
    if (args.length) await writeFile(args[1], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ patch: report.patch, recommendation: report.recommendation, metrics: report.metrics }, null, 2));
    if (report.recommendation === 'hold') process.exitCode = 1;
  } else if (command === 'case') {
    const selected = cases.find(c => c.id === args[0]);
    if (!selected || args.slice(1).some(a => !['--model', '--confirm'].includes(a))) throw new Error('case <id> [--model] [--confirm]');
    const service = args.includes('--model') ? subscriptionClient() : undefined;
    console.log(JSON.stringify(await replay(selected, candidate, service, args.includes('--confirm')), null, 2));
  } else if (command === 'live') {
    const registry=process.env.META_BLUE_REGISTRY;
    const policy=await activePolicy(registry);
    const calls = [];
    const service = subscriptionClient(calls);
    let id = args[0];
    if (id === 'auto') {
      const inventory = cards.filter(c => c.split === 'dev').map(({id,title}) => ({id,title}));
      const pick = await service('selector',{inventory},candidate);
      if (!inventory.some(c => c.id === pick?.id)) throw new Error('选择员返回未知用例');
      id = pick.id;
    }
    const selected = cards.find(c => c.id === id);
    if (!selected || args.length !== 1) throw new Error('live <dev-T01-control 等场景编号，或 auto>');
    const run=await businessRun(selected,service,{policy});
    let signal=null;
    if(registry) {
      try { signal=await observeBusiness(registry,policy,run); }
      catch(error) {signal={status:'observation-failed',reason:error.message};}
    }
    console.log(JSON.stringify({run,calls,blueVersion:policy.version,signal},null,2));
  } else if (command === 'list') {
    console.log(cases.map(c => c.id).join('\n'));
  } else throw new Error('支持 monitor、console、demo、list、case、live、redblue');
} catch (error) { console.error(error.message); process.exitCode = 1; }
