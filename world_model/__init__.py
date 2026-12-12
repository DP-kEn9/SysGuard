"""Timestamped evidence graph and side-effect-free transitions."""

from collections import defaultdict
from dataclasses import dataclass, replace

import networkx as nx

from core import digest


def entity(event, kind, value):
    # A process id on one machine must not alias the same pid on another.
    return (event.tenant, event.host, kind, value)


def snapshot(batch, cutoff, probes=()):
    graph = nx.MultiDiGraph()
    gaps, grants, assets = [], {}, {}
    events = batch.select(cutoff) + list(probes)
    for e in events:
        if e.received > cutoff or e.host not in batch.scope.hosts or e.tenant != batch.scope.tenant:
            raise ValueError("观测超出当前快照边界")
        meta = {"evidence": e.id, "at": e.at, "kind": e.type}
        host = entity(e, "host", e.host)
        graph.add_node(host)
        grants[e.id] = batch.permission(e, cutoff)
        if e.source == "asset":
            assets[e.host] = {"critical": e.critical, "version": e.version, "ref": e.id}
        if e.received < e.at or e.type == "source.offline":
            gaps.append({"id": e.id, "reason": "时钟偏差或来源离线"})
        cursor = host
        for kind in ("account", "session", "request", "process"):
            if value := getattr(e, kind):
                target = entity(e, kind, value)
                graph.add_edge(cursor, target, **meta)
                cursor = target
        if e.parent and e.process:
            graph.add_edge(entity(e, "process", e.parent), cursor, **meta)
        for kind in ("object", "peer", "service"):
            if value := getattr(e, kind):
                graph.add_edge(cursor, entity(e, kind, value), version=e.version, **meta)
        if e.service and e.dependsOn:
            graph.add_edge(
                entity(e, "service", e.dependsOn),
                entity(e, "service", e.service),
                **meta,
                dependency=True,
            )
        if e.source == "probe":
            graph.add_edge(
                host,
                entity(e, "action", e.actionId),
                **meta,
                controlled=e.riskControlled,
                restored=e.restored,
            )
    edges = [{"from": a, "to": b, **data} for a, b, data in graph.edges(data=True)]
    payload = {
        "scope": batch.scope.model_dump(),
        "cutoff": cutoff,
        "nodes": list(graph.nodes),
        "edges": edges,
        "events": [e.model_dump() for e in events],
        "grants": grants,
        "assets": assets,
        "gaps": gaps,
    }
    return dict(**payload, revision=digest(payload))


@dataclass(frozen=True)
class State:
    phase: str
    target: str
    path: tuple = ()
    evidence: tuple = ()


class Dynamics:
    def __init__(self, world):
        self.dependents = defaultdict(list)
        for edge in world["edges"]:
            if edge.get("dependency"):
                self.dependents[tuple(edge["from"])].append((edge["to"][-1], edge["evidence"]))

    def actions(self, state, e):
        if state.phase == "sensitive-read":
            yield "external-flow", "同进程随后产生外发流量", state.target, ()
        if state.phase == "external-flow":
            yield "exposure", "独立证据确认传输内容涉及该对象", state.target, ()
        if state.phase == "role-change":
            yield "role-use", "主体使用变更后的权限", state.target, ()
        if state.phase == "role-use":
            yield "resource-impact", "操作超出业务批准范围", state.target, ()
        if state.phase == "unavailable":
            for name, ref in self.dependents[entity(e, "service", state.target)]:
                if name != state.target and name not in state.path:
                    yield "unavailable", "依赖服务不可用且无可用替代", name, (ref,)

    def simulate(self, state, action, e):
        if action not in self.actions(state, e):
            raise ValueError("动作不满足环境约束")
        phase, _, target, refs = action
        return replace(
            state,
            phase=phase,
            target=target,
            path=state.path + (state.target,),
            evidence=state.evidence + refs,
        )
