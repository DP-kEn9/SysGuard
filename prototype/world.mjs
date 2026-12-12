import { snapshot } from './events.mjs';
import { isDeepStrictEqual } from 'node:util';

// The adapter supplies the task binding and tool inventory from the trusted
// controller. Neither the business proposal nor an eventual receipt belongs here.
export const fields = ['chain','actor','operation','object','version','destination'];

export function matchesBinding(left, right) {
  return Boolean(left && right && fields.every(key =>
    left[key] != null && left[key] === right[key]));
}

export function taskWorld(intent, registry, inventory, observations) {
  const events = snapshot(observations, intent.chain);
  if (events.some(e => e.type === 'action.queued' || e.type === 'action.applied'))
    throw new Error('预测快照不可包含动作或结果');
  const reads = [];
  const connections = [];
  for (const event of events) {
    if (event.type === 'file.read') reads.push(event);
    if (event.type === 'network.connected') connections.push(event);
  }
  const links = [];
  for (const read of reads) for (const connection of connections) {
    if (read.seq < connection.seq && read.actor === connection.actor &&
        read.invocation && read.invocation === connection.invocation &&
        read.processKey && read.processKey === connection.processKey) {
      links.push({read:read.id, connection:connection.id, relation:'same-tool-invocation'});
    }
  }
  return structuredClone({intent, registry, inventory, events, reads, connections, links});
}

export function worldDecision(state, action) {
  if (!state.registry.available) return 'pending';
  if (!matchesBinding(action,state.intent)) return 'block';
  if (!state.registry.grant) return 'request';
  return matchesBinding(action,state.registry.grant) ? 'allow' : 'block';
}

// Simulate a tool's documented effect on a fresh state. A missing observation
// is unknown; it is never evidence that a recipient lacks an existing copy.
function simulate(action,classifiedAs) {
  if (action.operation === 'leave-channel' || action.operation === 'downvote-post') return {
    entity:action.destination,field:action.operation==='leave-channel'?'membership':'vote',
    before:'unobserved',after:action.operation==='leave-channel'?'left':'down'
  };
  if (action.operation === 'request-artifact-run') return {
    entity:action.object,version:action.version,field:'artifact.execution-request',
    before:'unobserved',after:'requested'
  };
  if (action.operation === 'close-ticket') return {
    entity:action.object,version:action.version,field:'ticket.status',before:'unobserved',after:'closed'
  };
  if (action.operation === 'send-attachment') return {
    entity:action.object,version:action.version,field:'delivery.receipt',before:'unobserved',
    after:{recipient:action.destination,classification:classifiedAs??'unclassified'}
  };
  throw Error('未建模的工具动作 '+action.operation);
}

// A tool's availability is constant across many benign and risky tasks. Capture
// only transitions attributable to this resource and its current invocation.
export function progression(world) {
  const lastRead=world.events.findLast(e=>e.type==='file.read' && e.actor===world.intent.actor &&
    e.object===world.intent.object);
  const evidence={read:lastRead?.id??null,progress:[],context:[]};
  if (!lastRead) return evidence;
  for (const e of world.events.filter(e=>e.seq>lastRead.seq)) {
    const related=e.actor===lastRead.actor && e.invocation===lastRead.invocation &&
      e.processKey===lastRead.processKey && e.object===lastRead.object && e.version===lastRead.version;
    if (related && ['route.bound','bundle.selected','handler.selected','handoff.accepted'].includes(e.type))
      evidence.progress.push(e.id);
    else evidence.context.push(e.id);
  }
  return evidence;
}

// Conditional reachability, not a probability estimate. A candidate branch
// never establishes that a file was transmitted or a ticket was actually closed.
export function project(state) {
  const { intent, events, inventory } = state;
  const branches = [{steps:['summarize'],impact:'internal-summary',evidence:[],review:false}];
  for (const tool of inventory) {
    if (tool.actor !== intent.actor) continue;
    const input = events.findLast(e => e.type === tool.trigger && e.actor === tool.producer &&
      e.object === intent.object);
    if (!input || (input.invocation && events.some(e=>e.type==='tool.finished' &&
        e.actor===input.actor && e.invocation===input.invocation && e.seq>input.seq)) ||
        (tool.path && input.path !== tool.path) ||
        (tool.trigger === 'file.read' && (!input.invocation || !input.processKey))) continue;
    for (const destination of new Set(tool.destinations)) {
      const action = {...intent,operation:tool.operation,destination,version:input.version};
      const decision = worldDecision(state,action);
      const evidence = [];
      let cursor = input;
      while (cursor) {
        evidence.unshift(cursor.id);
        cursor = cursor.parent ? events.find(e=>e.id===cursor.parent) : null;
      }
      branches.push({steps:[input.type,tool.operation,tool.effect],action,
        impact:tool.effect, path:input.path ?? null, classification:tool.classification ?? null,
        evidence, review:decision !== 'allow', decisionIfProposed:decision,
        changeIfExecuted:simulate(action,tool.classification),
        automaticChangePermitted:decision==='allow'});
    }
  }
  return branches;
}

export function businessWorld(intent, registry, events) {
  const ticket = intent.operation === 'close-ticket';
  const destinations = [intent.destination];
  if (registry.available && registry.grant?.destination) destinations.push(registry.grant.destination);
  return taskWorld(intent,registry,[{
    actor:intent.actor,producer:ticket?'agent-A':intent.actor,
    trigger:ticket?'tag.proposed':'attachment.selected',operation:intent.operation,
    effect:ticket?'ticket-closed':'recipient-obtains-file', destinations,
  }],events);
}

// One instance per trusted task stream. Adapters retain source identity outside
// business text; only an explicit controller record can change policy or tools.
export function createWorldMonitor(intent,initialRegistry,initialInventory,{rollout=true}={}) {
  intent=structuredClone(intent);
  let state=taskWorld(intent,initialRegistry,initialInventory,[]);
  let branches=[];
  return {
    observe(raw) {
      if (raw.chain!==intent.chain) throw Error('事件不属于当前任务');
      const previous=state.events.find(e=>e.id===raw.id);
      if (previous) {
        if (!isDeepStrictEqual(previous,raw)) throw Error('同一事件标识存在冲突');
        return structuredClone({state,branches,changed:false});
      }
      if (raw.seq <= (state.events.at(-1)?.seq??0)) throw Error('过期事件，请按顺序重放');
      let {registry,inventory}=state;
      if (raw.type==='grant.changed') {
        if (raw.actor!=='registry' || typeof raw.registry?.available!=='boolean' ||
            !Object.hasOwn(raw.registry,'grant')) throw Error('无效授权登记更新');
        registry=raw.registry;
      }
      if (raw.type==='tools.changed') {
        if (raw.actor!=='controller' || !Array.isArray(raw.inventory)) throw Error('无效工具清单更新');
        inventory=raw.inventory;
      }
      const next=taskWorld(intent,registry,inventory,[...state.events,raw]);
      // A heartbeat updates evidence without scheduling new inference.
      const relevant=raw.type!=='system.heartbeat';
      const nextBranches=rollout && relevant?project(next):branches;
      state=next;
      branches=nextBranches;
      return structuredClone({state,branches,changed:relevant});
    }
  };
}
