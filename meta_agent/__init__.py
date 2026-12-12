"""Investigation controller. Predictions never authorize a response."""

from collections import defaultdict
from itertools import pairwise

from core import POLICIES, digest
from prediction_agent import forecast
from security_foundation import Reviewer, analyze, outbound
from world_model import snapshot


def review_branch(branch, group, forecast_at):
    anchor = next((e for e in group if e.id == branch["anchor"] and e.received <= forecast_at), None)
    status = (
        "unknown"
        if not anchor
        else ("supported" if digest(anchor.model_dump()) == branch["hash"] else "refuted")
    )
    steps = []
    last = anchor
    for step in branch["steps"]:
        match = None
        if last and status == "supported":
            for e in group:
                if e.at <= last.at:
                    continue
                phase = step["phase"]
                if (
                    (phase == "external-flow" and outbound(e) and e.process == anchor.process)
                    or (
                        phase == "role-use"
                        and e.source == "audit"
                        and e.type == "role.used"
                        and e.object == step["target"]
                    )
                    or (
                        phase == "unavailable"
                        and e.source == "host"
                        and e.type == "service.stopped"
                        and e.service == step["target"]
                    )
                ):
                    match = e
                    break
        steps.append({**step, "observed": match.id if match else None})
        last = match
    return dict(branch, steps=steps, premise=status)


def investigate(group, batch, branches, signals, opinion, error):
    refs = {ref for s in signals for ref in s["refs"]}
    refs.update(ref for b in branches for ref in b["evidence"])
    refs.update(step["observed"] for b in branches for step in b["steps"] if step["observed"])
    if opinion:
        refs.update(opinion["evidence"])
    checks, gaps, paths, plan = [], [], [], []
    event_map = {e.id: e for e in batch.select(batch.cutoff)}
    if error:
        gaps.append(error)
    if branches:
        plan.append("核对快照与预测前提")
        if any(b["premise"] != "supported" for b in branches):
            gaps.append("预测依据缺失或冲突")
        gaps.extend(step["condition"] for b in branches for step in b["steps"] if not step["observed"])
    # Evidence expansion uses only records inside the same trusted activity.
    plan.append("沿请求、进程与会话回查原件")
    for _ in range(3):
        previous = set(refs)
        for right in group:
            if right.id not in previous:
                continue
            for left in group:
                if left.id in previous or left.at >= right.at:
                    continue
                if (left.process and left.process == right.parent) or (
                    left.source == "identity"
                    and left.type == "login.success"
                    and left.session
                    and left.session == right.session
                ):
                    refs.add(left.id)
        if refs == previous:
            break
    originals = [e for e in group if e.id in refs]
    for left, right in pairwise(originals):
        link = "同一请求" if left.request else "同一会话"
        if left.process and left.process == right.parent:
            link = "父子进程"
        elif left.process and left.process == right.process:
            link = "同一进程"
        paths.append(
            {
                "from": left.id,
                "to": right.id,
                "relation": link,
                "status": "supported" if left.at < right.at else "unknown",
            }
        )
    if any(ref not in event_map for ref in refs):
        gaps.append("引用不可读")
    if any(e.at > e.received for e in originals):
        gaps.append("事件时钟偏差")
    plan.append("比对变更窗口与历史授权")
    for s in signals:
        event = event_map[s["refs"][-1]]
        checks.append({**s, "authorization": batch.permission(event, batch.cutoff)})
    decisions = {s["authorization"] for s in checks}
    if "conflict" in decisions:
        gaps.append("授权存在冲突")
    suspicious = bool(opinion and opinion["suspicious"])
    blocked = (
        error
        or "conflict" in decisions
        or any(x in gaps for x in ("引用不可读", "事件时钟偏差", "预测依据缺失或冲突"))
    )
    if blocked:
        status = "pending"
    elif "denied" in decisions:
        status = "confirmed"
    elif decisions == {"approved"} and not suspicious and not branches:
        status = "expected"
    elif branches:
        status = "conditional"
    else:
        status = "pending"
    if "unknown" in decisions or suspicious:
        gaps.append("核查业务目的与授权原件")
    if opinion:
        gaps.extend(opinion["missing"])
    if any("敏感读取" in c["kind"] for c in checks):
        gaps.append("需独立验证外发内容")
    plan.append("形成研判与补证建议")
    return {
        "status": status,
        "checks": checks,
        "paths": paths,
        "plan": plan,
        "gaps": list(dict.fromkeys(gaps)),
        "evidence": [
            event_map[x].model_dump(exclude_defaults=True)
            for x in sorted(refs & event_map.keys(), key=lambda x: (event_map[x].at, x))
        ],
    }


def scan(batch, mode="both", policy="standard", reviewer=None, learned=None):
    if mode not in ("both", "direct", "prediction"):
        raise ValueError("无效分析模式")
    if learned and (
        learned["tenant"] != batch.scope.tenant or learned["trainedThrough"] >= batch.scope.start
    ):
        raise ValueError("训练集必须属于相同租户且早于评测窗口")
    reviewer = reviewer or Reviewer("offline")
    world = None if mode == "direct" else snapshot(batch, batch.forecast_at)
    clues = forecast(batch, world, learned=learned) if world else {}
    groups = defaultdict(list)
    for event in batch.select(batch.cutoff):
        groups[event.group].append(event)
    results, coverage = [], []
    for key, group in groups.items():
        branches = [review_branch(b, group, batch.forecast_at) for b in clues.get(key, [])]
        if mode == "prediction" and not branches:
            continue
        signals, opinion, error, knowledge = analyze(
            group, branches, POLICIES[policy], reviewer, learned, mode != "prediction"
        )
        coverage.append({"group": digest(key), "reviewed": bool(opinion), "error": error})
        direct = mode != "prediction" and (signals or (opinion and opinion["suspicious"]))
        if not (branches or direct or error):
            continue
        report = investigate(group, batch, branches, signals, opinion, error)
        origins = (["direct"] if direct else []) + (["prediction"] if branches else [])
        high = report["status"] == "confirmed" or any(e.critical for e in group)
        severity = "low" if report["status"] == "expected" else "high" if high else "medium"
        results.append(
            dict(
                **report,
                id=digest([batch.scope.model_dump(), key]),
                host=key[1],
                account=key[2],
                severity=severity,
                origins=origins or ["unreviewed"],
                branches=branches,
                opinion=opinion,
                knowledge=knowledge,
                cutoff=batch.cutoff,
                policy=policy,
                provider=reviewer.provider,
                model=reviewer.model,
                recommendation={"confirmed": "申请处置并安排复测", "expected": "核对变更后结案"}.get(
                    report["status"], "补充证据并复核"
                ),
            )
        )
    return {"world": world, "assessments": results, "coverage": coverage, "mode": mode, "policy": policy}
