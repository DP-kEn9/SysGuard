import {useState,useEffect,FormEvent} from 'react'
import {createRoot} from 'react-dom/client'
import './style.css'

type Row={id:string,host:string,account:string,rev:number,status:string,severity:string,
  origins:string[],recommendation:string,plan:string[],gaps:string[],knowledge:string[],
  opinion:{reason:string}|null,provider:string,branches:{anchor:string,steps:{condition:string,observed:string}[]}[],
  checks:{kind:string,refs:string[],authorization:string}[],evidence:{id:string,type:string,at:number,process?:string,peer?:string}[],
  paths:{from:string,to:string,relation:string}[]}
type Ticket={rev:number,state:string,owner:string|null,receipts:unknown[],probes:unknown[],action:unknown,approval:unknown}
type Report={user:{name:string,role:string},alerts:Row[],cases:Record<string,Ticket>,policy:string,
  world:{nodes:string[][],edges:{from:string[],to:string[],kind:string,evidence:string}[],revision:string}|null,
  coverage:{reviewed:boolean,error:string|null}[]}
type HistoryData={judgments:Row[],audit:{actor:string,event:string,detail:{note:string},rev:number}[]}
const labels:Record<string,string>={confirmed:'已确认风险',expected:'符合预期',pending:'待核',conditional:'条件性风险',controlled:'风险受控',
  high:'高',medium:'中',low:'低',direct:'独立检测',prediction:'预测复核',unreviewed:'待人工复核',
  assigned:'待分派',investigating:'调查中',approved:'已批准',verifying:'待验证',closed:'已结案',
  analyst:'分析员',approver:'审批人',operator:'执行员',verifier:'验证员',auditor:'审计员',
  open:'转入案件',assign:'领取案件',request:'提交处置申请',approve:'批准申请',reject:'驳回',revoke:'撤销审批',
  execute:'模拟执行',verify:'记录复测',close:'结案',reopen:'重新调查',reassess:'更新研判',
  unknown:'待核',denied:'未获准',conflict:'有冲突',offline:'本地规则',codex:'Codex 订阅',api:'OpenAI API'}
const t=(s:string)=>labels[s]||s
const ticketState=(s:string)=>s==='pending'?'待审批':t(s)
const access:Record<string,Record<string,string[]>>={
  analyst:{new:['open'],assigned:['assign'],investigating:['assign','request','close'],verifying:['close'],closed:['reopen']},
  approver:{pending:['approve','reject'],approved:['revoke']},operator:{approved:['execute']},verifier:{verifying:['verify']}}
let token=''
async function request(path:string,body?:object){
  const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
    body:body?JSON.stringify(body):undefined})
  const payload=await r.json()
  if(!r.ok)throw Error(typeof payload.detail==='string'?payload.detail:'请检查输入')
  return payload
}
function Brand(){return <strong><svg width="27" height="30" viewBox="0 0 28 31" fill="none"><path d="M14 2 26 7V15Q25 24 14 29Q3 24 2 15V7Z" stroke="currentColor" strokeWidth="2"/><path d="m8 15 4 4 8-9" stroke="currentColor" strokeWidth="2.6"/></svg>SysGuard</strong>}
function Topology({edges}:{edges:NonNullable<Report['world']>['edges']}){
  const hosts=[...new Set(edges.map(e=>e.from[1]))]
  const [focus,pick]=useState('')
  const host=hosts.includes(focus)?focus:hosts[0]
  const links=edges.filter(e=>e.from[1]===host)
  const nodes=[...new Map(links.flatMap(e=>[e.from,e.to]).map(n=>[JSON.stringify(n),n])).values()]
  const level=(n:string[])=>({host:0,account:1,session:2,request:2,process:3} as Record<string,number>)[n[2]]??4
  const columns=Array.from({length:5},(_,i)=>nodes.filter(n=>level(n)===i))
  const height=Math.max(190,...columns.map(c=>c.length*74))
  const point=(n:string[])=>{
    const col=columns[level(n)],index=col.findIndex(x=>x[2]===n[2]&&x[3]===n[3])
    return [level(n)*210+90,height*(index+.5)/col.length]
  }
  return <><div className="bar">{hosts.map(h=><button key={h} className={host===h?'active':''} onClick={()=>pick(h)}>{h}</button>)}</div>
    {nodes.length<=55&&<div className="graph"><svg viewBox={'0 0 1020 '+height} role="img" aria-label="实体关系图">
    {links.map((e,i)=>{
      const [a,b]=point(e.from),[x,y]=point(e.to)
      return <path key={i} d={'M'+a+','+b+' C'+(a+x)/2+','+b+' '+(a+x)/2+','+y+' '+x+','+y}
        stroke="#82acae" strokeWidth="2" fill="none"><title>{e.kind} · {e.evidence}</title></path>
    })}
    {nodes.map(n=>{
      const [x,y]=point(n)
      return <g key={JSON.stringify(n)} transform={'translate('+x+' '+y+')'}><title>{n[3]}</title>
        <rect x="-80" y="-26" width="160" height="52" rx="7" fill={level(n)===0?'#15475a':'#edf8f5'} stroke="#9ccfc5"/>
        <text textAnchor="middle" fill={level(n)===0?'white':'#14675c'}><tspan x="0" y="-6" fontSize="12">{n[2]}</tspan>
        <tspan x="0" y="14" fontSize="14">{n[3].length>18?n[3].slice(0,16)+'…':n[3]}</tspan></text></g>
    })}</svg></div>}
    {links.map((e,i)=><div className="edge" key={i}><b>{e.from.slice(2).join(' / ')}</b>
      <span>→　{e.kind}　→</span><b>{e.to.slice(2).join(' / ')}</b><small>{e.evidence}</small></div>)}</>
}
function App(){
  const [data,set]=useState<Report>(),[key,select]=useState(''),[query,filter]=useState(''),[tab,choose]=useState(0)
  const [error,warn]=useState(''),[history,log]=useState<HistoryData>(),[busy,lock]=useState(false)
  const [note,write]=useState(''),[outcome,verify]=useState('unknown')
  const rows=data?.alerts.filter(j=>(tab!==1||data.cases[j.id])&&
    JSON.stringify([j.host,j.account,j.evidence,j.checks,t(j.status)]).toLowerCase().includes(query.toLowerCase()))||[]
  const row=rows.find(r=>r.id===key)||rows[0],ticket=data?.cases[row?.id]
  const refresh=async()=>set(await request('report'))
  useEffect(()=>{
    if(!data)return
    const h=setInterval(()=>refresh().catch(e=>warn(e.message)),12000)
    return ()=>clearInterval(h)
  },[!!data])
  useEffect(()=>{
    let active=true
    log(undefined)
    if(row)request('history/'+row.id).then(h=>{if(active)log(h)}).catch(e=>warn(e.message))
    return ()=>{active=false}
  },[row?.id,row?.rev,ticket?.rev])
  useEffect(()=>{write('');verify('unknown')},[row?.id])
  async function login(e:FormEvent<HTMLFormElement>){
    e.preventDefault();warn('');lock(true)
    try{token=(await request('login',Object.fromEntries(new FormData(e.currentTarget)))).token;await refresh()}
    catch(e){warn((e as Error).message)}finally{lock(false)}
  }
  if(!data)return <div className="login"><form onSubmit={login}><Brand/><h1>安全运营工作台</h1>
    <label>本地账号<input required autoComplete="username" name="name"/></label>
    <label>口令<input required autoComplete="current-password" name="password" type="password"/></label>
    {error&&<p role="alert">{error}</p>}<button className="primary" disabled={busy}>进入工作台 →</button>
    <small>研发环境　·　仅模拟处置</small></form></div>
  async function act(action:string){
    warn('');lock(true)
    try{
      await request('cases/'+row.id+'/'+action,{rev:ticket?.rev||0,note,outcome})
      await refresh();select(row.id);choose(1);write('');verify('unknown')
    }catch(e){warn((e as Error).message)}finally{lock(false)}
  }
  const actions=(access[data.user.role]?.[ticket?.state||'new']||[]).filter(a=>
    (a!=='request'||(row?.status==='confirmed'&&ticket?.owner===data.user.name))&&
    (a!=='close'||['controlled','expected'].includes(row?.status)))
  return <>
    <header><Brand/><span>安全运营中心</span><i/>{data.user.name} · {t(data.user.role)}
      <button onClick={async()=>{try{await request('logout',{})}finally{token='';location.reload()}}}>退出</button></header>
    <main><div className="bar"><h1>调查工作台</h1><i/><small>策略 {data.policy}　·　仅模拟处置</small>
      <button onClick={()=>refresh().catch(e=>warn(e.message))}>刷新</button></div>
    <div className="stats">{[['研判记录',data.alerts.length],['已确认风险',data.alerts.filter(a=>a.status==='confirmed').length],
      ['模型复核',data.coverage.filter(a=>a.reviewed).length+' / '+data.coverage.length],
      ['未结案件',Object.values(data.cases).filter(c=>c.state!=='closed').length]].map(([k,v])=>
        <div key={k}><small>{k}</small><b>{v}</b></div>)}</div>
    <nav>{['SIEM  事件调查','CMS  案件管理','世界模型'].map((x,i)=>
      <button className={i===tab?'active':''} key={x} onClick={()=>{choose(i);filter('');warn('')}}>{x}</button>)}
      <i/>{tab!==2&&<input placeholder="检索主机、账号、证据" value={query} onChange={e=>filter(e.target.value)}/>}</nav>
    {error&&<p role="alert">{error}</p>}
    {tab===2?<article><h2>当前状态快照</h2><small>含独立复测 · {data.world?.nodes.length} 个实体 · {data.world?.revision.slice(0,16)}</small>
    <Topology edges={data.world?.edges??[]}/></article>:
    <section><aside>{rows.length===0?'没有匹配记录':rows.map(j=>
      <button key={j.id} className={j.id===row.id?'chosen':''} onClick={()=>{select(j.id);warn('')}}>
        <div className="bar"><b>{j.host}</b><i/><em className={j.severity}>{t(j.severity)}风险</em></div>
        {tab?ticketState(data.cases[j.id].state):t(j.status)}　<small>{j.origins.map(t).join(' + ')}</small>
      </button>)}</aside>
      {row&&<article>
      <div className="bar"><h2>{row.host}　{t(row.status)}</h2><i/><small>研判 V{row.rev} · {t(row.provider)}</small></div>
      <p>{row.account||'系统事件'}　/　{row.recommendation}</p>
      {ticket&&<div className="case"><b>案件 · {ticketState(ticket.state)}　R{ticket.rev}　{ticket.owner||'未分派'}</b>
        {history?.audit.map((a,i)=><p key={i}>{a.rev}　{t(a.event)}　{a.actor}　{a.detail.note}</p>)}
        <details><summary>处置范围、审批和复测记录</summary><pre>{JSON.stringify(ticket,null,2)}</pre></details></div>}
      {actions.length>0&&<div className="bar controls"><input placeholder="填写操作依据" value={note} onChange={e=>write(e.target.value)}/>
        {actions.includes('verify')&&<select value={outcome} onChange={e=>verify(e.target.value)}>
          <option value="unknown">证据不足</option><option value="failed">仍有风险</option>
          <option value="controlled">风险受控，恢复待核</option><option value="restored">受控且业务恢复</option></select>}
        {actions.map(a=><button key={a} className="primary" disabled={busy||!note.trim()} onClick={()=>act(a)}>{t(a)}</button>)}</div>}
      <h3>研判依据</h3>
      {row.checks.map((c,i)=><p key={i}>{c.kind}　·　{c.authorization==='approved'?'已获授权':t(c.authorization)}　<small>{c.refs.join(' / ')}</small></p>)}
      {row.opinion&&<p>模型解释　{row.opinion.reason}</p>}
      {row.branches.map((b,i)=><div className="path" key={i}>预测 {b.anchor}　{b.steps.map(x=>x.condition+(x.observed?' ✓':'（待核）')).join(' → ')}</div>)}
      {row.gaps.map(g=><p key={g}><small>待核　{g}</small></p>)}
      <h3>证据时间线</h3>
      {row.evidence.map(e=><p key={e.id}><code>{e.at}</code>　{e.type}　{e.process}　{e.peer}　<small>{e.id}</small></p>)}
      {row.paths.map((p,i)=><div className="path" key={i}>{p.from} → {p.relation} → {p.to}</div>)}
      <details><summary>调查步骤、知识依据与研判修订</summary><pre>{JSON.stringify(history?.judgments,null,2)}</pre></details>
      </article>}</section>}</main></>
}
createRoot(document.getElementById('root')!).render(<App/>)
