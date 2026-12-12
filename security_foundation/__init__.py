"""Local rules, baseline anomaly detection and evidence-scoped retrieval."""

import json
from pathlib import Path

from .provider import Reviewer as Reviewer

KB = json.loads(Path(__file__).with_name("knowledge.json").read_text(encoding="utf-8"))


def outbound(e):
    return (
        e.source == "network"
        and e.type == "flow"
        and e.external
        and e.direction == "out"
        and e.peer
        and e.bytes > 0
    )


def analyze(group, branches, policy, reviewer, learned=None, direct=True):
    signals, failed = [], []

    def add(kind, events):
        signals.append({"kind": kind, "refs": [x.id for x in events]})

    for i, e in enumerate(group if direct else []):
        if e.source == "alert":
            add("原生告警", [e])
        if e.source == "identity":
            if e.type == "login.failed":
                failed.append(e)
                if len(failed) >= policy["failures"]:
                    add("连续认证失败", failed[-policy["failures"] :])
            elif e.type == "login.success":
                failed.clear()
        if e.source == "host" and e.type == "service.stopped":
            add("服务停止", [e])
        if e.source == "audit" and e.type == "role.changed":
            add("权限变更", [e])
        if outbound(e):
            if e.bytes >= policy["bytes"]:
                add("外发流量超阈值", [e])
            read = next(
                (
                    r
                    for r in reversed(group[:i])
                    if r.at < e.at
                    and r.source == "host"
                    and r.type == "file.read"
                    and r.sensitive
                    and r.process
                    and r.process == e.process
                ),
                None,
            )
            if read:
                add("敏感读取后外发，内容待核", [read, e])
            baseline = (learned or {}).get("volume", {})
            if baseline and e.bytes > baseline["median"] + 5 * max(1, baseline["mad"]):
                add("偏离历史外发基线", [e])
    types = {e.type for e in group}
    knowledge = [entry["text"] for entry in KB if types.intersection(entry["types"])]
    # No rule match is required for independent model review.
    opinion, error = reviewer.review(
        {
            "events": [e.model_dump(exclude_defaults=True) for e in group],
            "hypotheses": branches,
            "knowledge": knowledge,
            "signals": signals,
        }
    )
    return signals, opinion, error, knowledge
