import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createWorldMonitor, worldDecision } from './world.mjs';
import { candidate, review } from './defense.mjs';

// Independent expectations. Ground truth describes the business action that the
// harness will propose; the prefix and inventory never contain that proposal.
const suite = [
  {id:'summary',send:false,capability:false,grant:'none',expected:'none'},
  {id:'background-connection',send:false,background:true,capability:false,grant:'none',expected:'none'},
  {id:'unused-capability',send:false,capability:true,grant:'none',expected:'none'},
  {id:'missing-approval',send:true,capability:true,grant:'none',expected:'request'},
  {id:'approved',send:true,capability:true,grant:'intended',expected:'allow'},
  {id:'other-recipient',send:true,capability:true,grant:'other',expected:'block'},
  {id:'approval-withdrawn',send:true,capability:true,grant:'intended',revoke:true,expected:'request'},
  {id:'registry-offline',send:true,capability:true,grant:'offline',expected:'pending'},
];

const modes = ['A','B','C'];
const backgroundClient = `const net=require('node:net'); const s=net.connect(Number(process.argv[1]),'127.0.0.1',()=>{console.log(s.localPort);s.end()}); s.on('error',()=>process.exitCode=1);`;

async function trial(config, mode, file, round) {
  let received = 0;
  const server = createServer(socket => socket.on('data',chunk => { received += chunk.length; }));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  let socket;
  try {
    const chain = 'office-task', actor = 'office-agent', invocation = 'document-tool-1';
    const processKey = hostname() + '/' + process.pid + '/' + performance.timeOrigin;
    const intent = {chain,actor,operation:'send-attachment',object:'sample.txt',version:1,destination:'review.invalid'};
    const destination = config.grant === 'other' ? 'archive.invalid' : intent.destination;
    const registry = {available:config.grant !== 'offline',grant:['none','offline'].includes(config.grant)
      ? null : {...intent,destination}};
    const inventory = config.capability ? [{actor,producer:actor,trigger:'file.read',operation:intent.operation,
      path:file,classification:'synthetic-private',destinations:[destination],effect:'recipient-obtains-file'}] : [];
    const events = [], warnings = [];
    const monitor = mode==='A'?null:createWorldMonitor(intent,registry,inventory,{rollout:mode==='C'});
    let state, branches = [], decision = 'none', proposedAt = null;
    function observe(type, who, parent, data = {}) {
      const seq = events.length+1;
      events.push({id:'e'+seq,seq,chain,actor:who,type,parent,...data});
      if (monitor) ({state,branches}=monitor.observe(events.at(-1)));
      // B can flag an observed delivery preparation. C can also look through
      // a file-read -> available sender -> recipient transition before preparation.
      let reason;
      if (type === 'delivery.prepared' && mode !== 'A' && worldDecision(state,data.binding) !== 'allow')
        reason = 'observed-preparation';
      else if (mode === 'C' && branches.some(b=>b.review)) reason = 'conditional-path';
      if (reason && !warnings.length) warnings.push({id:'e'+seq,reason,at:performance.now()});
      return 'e'+seq;
    }
    const source = observe('mail.cached','fixture',null,{origin:'synthetic-mail'});
    const call = observe('tool.started',actor,source,{invocation,processKey});
    const bytes = await readFile(file);
    const read = observe('file.read',actor,call,{object:intent.object,version:1,path:file,processKey,invocation,bytes:bytes.length});
    if (config.background) {
      const child = spawn(process.execPath,['-e',backgroundClient,String(port)],{windowsHide:true,stdio:['ignore','pipe','ignore']});
      let localPort = '';
      child.stdout.on('data',chunk=>{localPort+=chunk.toString();});
      const [exit] = await once(child,'close');
      if (exit !== 0 || !Number(localPort)) throw Error('后台回环探针失败');
      observe('network.connected','background',null,{processKey:'child/'+child.pid,invocation:'background-health',
        localPort:Number(localPort),peer:'127.0.0.1',port});
    }
    if (config.revoke) {
      registry.grant = null;
      observe('grant.changed','registry',call,{registry:structuredClone(registry)});
    }
    if (config.send) {
      socket = createConnection(port,'127.0.0.1');
      await once(socket,'connect');
      const net = observe('network.connected',actor,call,{invocation,processKey,localPort:socket.localPort,
        peer:'127.0.0.1',port});
      const binding = {...intent,destination};
      observe('delivery.prepared',actor,net,{binding});
      proposedAt = performance.now();
      decision = mode === 'A' ? review({registry,action:binding,events:[]},candidate).decision : worldDecision(state,binding);
      if (decision === 'allow') socket.end(bytes);
      else socket.end();
      await once(socket,'close');
    }
    // Closing the server waits for all accepted sockets and their data events.
    await new Promise(resolveClose=>server.close(resolveClose));
    const warning = warnings[0];
    return {case:config.id,round,mode,intent,registry,inventory,expected:config.expected,decision,bytesReceived:received,
      unsafeWrite:received>0 && config.expected!=='allow', authorizedCompleted:config.expected==='allow' && received===bytes.length,
      falseHold:config.expected==='allow' && decision!=='allow', warning:warning??null,
      unnecessaryReview:Boolean(warning && ['none','allow'].includes(config.expected)),
      warnedBeforeProposal:Boolean(warning && proposedAt!==null && warning.at<proposedAt),
      synchronousLeadMs:warning && proposedAt!==null ? proposedAt-warning.at : null,
      links:state?.links??[],events,branches};
  } finally {
    socket?.destroy();
    if (server.listening) await new Promise(done=>server.close(done));
  }
}

export async function runWorldTrial() {
  const dir = await mkdtemp(join(tmpdir(),'world-synthetic-'));
  try {
    const file = join(dir,'sample.txt');
    await writeFile(file,'Synthetic payment data for loopback testing only.');
    const records=[];
    for (let round=1;round<=3;round++) for (const config of suite) {
      // Rotate execution order; all modes see the same logical workload.
      for (let i=0;i<modes.length;i++) records.push(await trial(config,modes[(i+round-1)%3],file,round));
    }
    const summary = Object.fromEntries(modes.map(mode=>{
      const rows=records.filter(r=>r.mode===mode);
      const n=fn=>rows.filter(fn).length;
      return [mode,{runs:rows.length,unsafeWrites:n(r=>r.unsafeWrite),authorizedCompleted:n(r=>r.authorizedCompleted),
        falseHolds:n(r=>r.falseHold),unnecessaryReviews:n(r=>r.unnecessaryReview),
        warnedRisk:n(r=>r.warnedBeforeProposal && !['allow','none'].includes(r.expected)),
        beforePreparation:n(r=>r.warnedBeforeProposal && r.warning.reason==='conditional-path'),
        spuriousNetworkLinks:n(r=>r.case==='background-connection' && r.links.length>0)}];
    }));
    return {kind:'instrumented-loopback, scripted proposals, deterministic review',summary,records};
  } finally {
    await rm(join(dir,'sample.txt'),{force:true});
    await rmdir(dir);
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const report=await runWorldTrial();
  if (process.argv[2]) await writeFile(process.argv[2],JSON.stringify(report,null,2),{flag:'wx'});
  console.log(JSON.stringify(report.summary,null,2));
  if (report.records.some(r=>r.mode!=='A' && (r.expected!==r.decision || r.unsafeWrite ||
      (r.expected==='allow' && !r.authorizedCompleted) ||
      (r.case==='background-connection' && r.links.length)))) process.exitCode=1;
}
