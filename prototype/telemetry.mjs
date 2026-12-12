import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const named = s => typeof s === 'string' && s.trim().length > 0;
const time = t => Number.isSafeInteger(t) && t >= 0;
const sources = new Set(['host','identity','audit','network','alert','asset','probe']);

// The adapter, not log message text, assigns identity, tenant, access and receipt time.
export function selectRecords(records, scope, cutoff) {
  if (!named(scope.tenant) || !Array.isArray(scope.hosts) || !scope.hosts.every(named) ||
      !time(scope.start) || !time(scope.end) || scope.start > scope.end || !time(cutoff))
    throw Error('无效的租户、主机范围或截止时间');
  const byId = new Map();
  for (const e of records) {
    if (e.tenant !== scope.tenant || !scope.hosts.includes(e.host) || e.readable !== true) continue;
    if (!time(e.received) || !time(e.at) || e.received < e.at) throw Error('事件时间无效');
    if (e.at < scope.start || e.at > scope.end || e.received > cutoff) continue;
    if (!sources.has(e.source) || !named(e.id) || !named(e.type) ||
        ['account','session','request','process','object','peer'].some(k => e[k]!=null && !named(e[k])))
      throw Error('缺少可信来源、事件标识或实体标识无效');
    if (byId.has(e.id) && !isDeepStrictEqual(byId.get(e.id), e)) throw Error('同一事件标识存在冲突');
    byId.set(e.id, structuredClone(e));
  }
  return [...byId.values()].sort((a,b) => a.at-b.at || a.id.localeCompare(b.id));
}

// Never join unrelated sessions just because the host and timestamps coincide.
export function activity(e) {
  const key = e.request ? ['request',e.request] : e.session ? ['session',e.session] : ['event',e.id];
  return JSON.stringify([e.tenant,e.host,e.account ?? null,...key]);
}

export function groupRecords(records) {
  const groups = new Map();
  for (const e of records) {
    const key = activity(e);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(e);
  }
  return groups;
}

export function systemWorld(records, scope, cutoff) {
  const events = selectRecords(records,scope,cutoff);
  const edges = [];
  for (const e of events) {
    let from = ['host',e.host];
    for (const name of ['account','session','request','process','object','peer']) {
      if (!e[name]) continue;
      const to = [name,e[name]];
      edges.push({from,to,relation:e.type,at:e.at,evidence:e.id});
      if (name !== 'object') from = to;
    }
  }
  const revision = digest({scope,cutoff,events});
  return {scope:structuredClone(scope),cutoff,revision,events,edges};
}

// Conditional hypotheses only. Never append a projected effect to the event stream.
export function predictSystem(world, policy) {
  const clues = [];
  for (const [key, group] of groupRecords(world.events)) {
    const branches = [];
    for (const e of group) {
      if (e.source==='host' && e.type==='file.read' && e.sensitive===true && e.process)
        branches.push({premise:e.id,condition:'同一进程随后向外部传输数据',impact:'敏感数据可能外流',target:e.object});
      if (e.source==='audit' && e.type==='role.changed')
        branches.push({premise:e.id,condition:'新增权限随后被使用',impact:'相关资源可能被越权访问',target:e.object});
    }
    if (!branches.length) continue;
    const facts = group.map(e => ({id:e.id,hash:digest(e)}));
    clues.push({id:digest([world.revision,key,policy.version]),snapshot:world.revision,
      cutoff:world.cutoff,scope:world.scope,policy:policy.version,key,facts,branches,
      unknown:branches.map(b => b.condition)});
  }
  return clues;
}
