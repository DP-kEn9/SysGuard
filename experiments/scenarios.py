"""Synthetic regression examples only. Too few independent samples for publication."""

from core import encode


def examples():
    plan = {}
    for offset, stage in enumerate(("train", "audit", "accept", "shadow")):
        plan[stage] = []
        for group in ("identity", "volume"):
            for risk in (True, False):
                source = f"{stage}-{group}-{risk}"
                common = {
                    "tenant": "lab",
                    "host": "demo",
                    "account": "example",
                    "session": source,
                    "readable": True,
                }
                if group == "identity":
                    events = [
                        dict(
                            common,
                            id=f"{source}-{i}",
                            source="identity",
                            type="login.failed",
                            at=i + offset,
                            received=i + offset,
                        )
                        for i in range(2 if risk else 1)
                    ]
                else:
                    events = [
                        dict(
                            common,
                            id=source,
                            source="network",
                            type="flow",
                            at=1,
                            received=1,
                            bytes=(700000 if risk else 200) + offset * 317,
                            direction="out",
                            external=True,
                            peer="sample.invalid",
                        )
                    ]
                plan[stage].append(
                    {
                        "group": group,
                        "expected": risk,
                        "source": source,
                        "batch": {
                            "scope": {"tenant": "lab", "hosts": ["demo"], "start": 0, "end": 50},
                            "records": events,
                            "cutoff": 10,
                        },
                    }
                )
    return plan


if __name__ == "__main__":
    print(encode(examples()))
