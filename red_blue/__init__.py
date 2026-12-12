"""Offline independent telemetry regressions. Never run a live action or call a model."""

import math
from collections import defaultdict

from backend.store import policy
from core import POLICIES, Batch, digest, encode
from meta_agent import scan


def matrix(samples):
    counts = defaultdict(lambda: [0, 0, 0, 0])
    for item in samples:
        if type(item["expected"]) is not bool:
            raise ValueError("场景标签必须为布尔值")
        batch = Batch.model_validate(item["batch"])
        for version in POLICIES:
            result = scan(batch, policy=version)
            flagged = any(a["status"] != "expected" for a in result["assessments"])
            pos, neg, misses, false = counts[item["group"], version]
            risk = item["expected"]
            counts[item["group"], version] = (
                pos + risk,
                neg + (not risk),
                misses + (risk and not flagged),
                false + (not risk and flagged),
            )
    if len(counts) < 2 * len(POLICIES) or any(not p or not n for p, n, m, f in counts.values()):
        raise ValueError("需要至少两组独立场景，每组均需正负例")
    cells = []
    for (group, version), (p, n, m, f) in counts.items():
        # Balanced detection error, distinct from the original business-action loss.
        radius = math.sqrt(math.log(2 * len(counts) / 0.05) * (1 / p + 1 / n) / 8)
        cells.append(
            {
                "group": group,
                "version": version,
                "miss": m / p,
                "false": f / n,
                "loss": (m / p + f / n) / 2,
                "radius": radius,
                "positive": p,
                "negative": n,
            }
        )
    return cells


def equilibrium(cells, pinned=None):
    options = []
    for row in cells:
        g, v = row["group"], row["version"]
        if pinned and (g, v) != tuple(pinned):
            continue
        red = max(
            [0]
            + [
                r["loss"] - row["loss"] + r["radius"] + row["radius"]
                for r in cells
                if r["version"] == v and r["group"] != g
            ]
        )
        blue = max(
            [0]
            + [
                row["loss"] - r["loss"] + r["radius"] + row["radius"]
                for r in cells
                if r["group"] == g and r["version"] != v
            ]
        )
        options.append(
            {
                "pair": [g, v],
                "gap": min(1, max(red, blue)),
                "red": red,
                "blue": blue,
                "worst": max(r["loss"] for r in cells if r["version"] == v),
            }
        )
    return min(options, key=lambda r: (r["gap"], r["worst"], list(POLICIES).index(r["pair"][1])))


def evaluate(plan, base):
    seen, groups, stages = set(), None, {}
    for stage in ("train", "audit", "accept", "shadow"):
        data = plan[stage]
        names = sorted({s["group"] for s in data})
        if groups is not None and groups != names:
            raise ValueError("不同阶段必须覆盖相同场景组")
        groups = names
        for s in data:
            # Re-labelling an event or a session does not produce an independent sample.
            sample = Batch.model_validate(s["batch"])
            fingerprint = digest(
                [
                    e.model_dump(exclude={"id", "session", "request"})
                    for e in sample.select(sample.cutoff)
                ]
            )
            if not s["source"] or s["source"] in seen or fingerprint in seen:
                raise ValueError("评测来源或观测重复")
            seen.update((s["source"], fingerprint))
        stages[stage] = matrix(data)
    choice = equilibrium(stages["train"])
    audit = equilibrium(stages["audit"], choice["pair"])
    winner = choice["pair"][1]
    eligible = max(choice["gap"], audit["gap"]) <= 0.15
    for stage in ("accept", "shadow"):
        for name in groups:
            scores = {x["version"]: x for x in stages[stage] if x["group"] == name}
            new = scores[winner]
            eligible &= (
                new["miss"] <= 0.10 and new["false"] <= 0.10 and new["loss"] <= scores[base]["loss"]
            )
    return {
        "base": base,
        "candidate": winner,
        "choice": choice,
        "audit": audit,
        "stages": stages,
        "artifact": digest([plan, POLICIES]),
        "eligible": eligible,
    }


def publish(c, plan, expected):
    # Recompute from the frozen plan instead of trusting a client-supplied verdict.
    report = evaluate(plan, policy(c))
    if not report["eligible"] or digest(report) != expected:
        raise ValueError("未通过独立验收或报告摘要已变化")
    c.execute("INSERT INTO policies(version,report) VALUES(?,?)", (report["candidate"], encode(report)))
    return report["candidate"]


def rollback(c):
    row = c.execute("SELECT report FROM policies ORDER BY id DESC LIMIT 1").fetchone()
    if not row:
        raise ValueError("还没有可回退的策略")
    import json

    prior = json.loads(row[0]).get("base")
    if prior not in POLICIES:
        raise ValueError("未找到上一个版本")
    c.execute("INSERT INTO policies(version,report) VALUES(?,?)", (prior, encode({"rollback": True})))
    return prior
