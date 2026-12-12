import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {operations} from './operations.mjs';

// A deterministic exercise, only for the bundled fixture. Real input is read-only.
export async function consoleSession(input,options={}) {
  const fixture=JSON.parse(await readFile(new URL('../examples/telemetry.json',import.meta.url),'utf8'));
  const demo=isDeepStrictEqual(input,fixture) && !options.model;
  let clock=input.cutoff;
  const grants=new Map();
  const run=operations(input,{...options,now:()=>clock,lookup:a=>grants.get(a.actionId)});
  const book=run.ledger;
  await run.scan();
  return {
    view() {
      const {mode,policy,cutoff,siem,cms,observed}=run.report();
      return {demo,mode,policy,cutoff,siem,cms,observed,history:siem.map(j=>book.history(j.id))};
    },
    advance(id,rev) {
      if (!demo) throw Error('自定义输入为只读');
      const j=book.alerts().find(j=>j.id===id);
      if (!j) throw Error('未找到研判');
      const c=book.list().find(c=>c.id===id);
      if (!c && rev===0) return book.open(id);
      if (!c || c.revision!==rev) throw Error('请刷新案件版本');
      clock++;
      switch(c.state) {
        case '待分派': return book.assign(id,rev,'演示值班员');
        case '调查中': {
          if (j.status==='expected') return book.close(id,rev,'核对变更记录与操作时间，符合预期');
          const pending=book.request(id,rev,{actor:'lab-executor',operation:'apply-test-policy',
            version:'1',destination:'memory',params:{mode:'simulation'},expires:clock+500,
            expected:'风险受控',rollback:'恢复演示策略',verify:'独立复测',restore:true});
          // Fixed, server-side sample authorization, never derived from browser parameters.
          if (pending.host==='app-01' && pending.tenant==='lab')
            grants.set(pending.action.actionId,{action:pending.action,approver:'演示审批人',
              start:clock,end:clock+100,revoked:false});
          return pending;
        }
        case '待处置或待审批': return book.approve(id,rev);
        case '处置中': return book.execute(id,rev);
        case '待验证':
          if (c.verification) return book.close(id,rev,'模拟独立复测确认风险受控且业务恢复');
          return run.verify(id,rev,{source:'probe',type:'verification',id:'probe-'+clock,
            tenant:c.tenant,host:c.host,readable:true,actionId:c.action.actionId,
            at:clock,received:clock,riskControlled:true,restored:true});
        default: throw Error('案件已结案');
      }
    }
  };
}

export async function startConsole(input,options) {
  const session=await consoleSession(input,options);
  const page=await readFile(new URL('./console.html',import.meta.url));
  const token=randomUUID();
  let origin;
  const server=createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    if (!origin || 'http://'+req.headers.host!==origin) return res.writeHead(403).end();
    if (req.method==='GET' && req.url==='/')
      return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
    res.setHeader('Content-Type','application/json');
    if (req.method==='GET' && req.url==='/report')
      return res.end(JSON.stringify({...session.view(),token}));
    const action=req.url.match(/^\/advance\/([a-f0-9]{64})\/(\d+)$/);
    if (req.method==='POST' && action && req.headers.origin===origin && req.headers['x-session']===token) {
      try {session.advance(action[1],Number(action[2]));return res.end('{}');}
      catch(error) {return res.writeHead(409).end(JSON.stringify({error:error.message}));}
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin='http://127.0.0.1:'+server.address().port;
  console.log('SysGuard  '+origin+'   Ctrl+C 停止');
  return server;
}
