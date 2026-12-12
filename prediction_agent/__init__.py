"""Bounded beam search. Ranking scores are not occurrence probabilities."""

from collections import defaultdict

from core import digest
from world_model import Dynamics, State


def initial(e):
    if e.source == "host" and e.type == "file.read" and e.sensitive and e.process and e.object:
        return "sensitive-read"
    if e.source == "audit" and e.type == "role.changed" and e.object:
        return "role-change"
    if e.source == "host" and e.type == "service.stopped" and e.service:
        return "unavailable"


def forecast(batch, world, depth=3, width=8, learned=None):
    env = Dynamics(world)
    output = defaultdict(list)
    for e in batch.select(world["cutoff"]):
        if not (phase := initial(e)):
            continue
        root = State(phase, e.service if phase == "unavailable" else e.object, evidence=(e.id,))
        priority = 1.0 if world["grants"][e.id] != "approved" else 0.35
        frontier = [(root, [], priority)]
        for _ in range(depth):
            candidates = []
            for state, steps, score in frontier:
                for action in env.actions(state, e):
                    nxt = env.simulate(state, action, e)
                    rate = (
                        (learned or {}).get("transitions", {}).get(state.phase, {}).get(nxt.phase, 0.5)
                    )
                    step = {"phase": nxt.phase, "condition": action[1], "target": nxt.target}
                    candidates.append((nxt, steps + [step], score * (0.6 + 0.35 * rate)))
            frontier = sorted(candidates, key=lambda x: -x[2])[:width]
            for nxt, steps, score in frontier:
                output[e.group].append(
                    {
                        "anchor": e.id,
                        "hash": digest(e.model_dump()),
                        "evidence": nxt.evidence,
                        "steps": steps,
                        "score": round(score, 4),
                        "snapshot": world["revision"],
                    }
                )
            if not frontier:
                break
    return output
