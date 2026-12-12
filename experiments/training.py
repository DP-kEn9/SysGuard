"""Generate a synthetic earlier window for ranking and volume baseline training."""

from core import encode


def generate():
    data = []
    for i in range(12):
        common = {
            "host": "app-01",
            "tenant": "lab",
            "account": "reader",
            "session": f"sample-{i}",
            "process": "office",
            "readable": True,
        }
        t = 10 * i
        data.append(
            dict(
                common,
                id=f"r-{i}",
                at=t,
                received=t,
                source="host",
                type="file.read",
                object="synthetic.csv",
                sensitive=True,
            )
        )
        data.append(
            dict(
                common,
                id=f"n-{i}",
                at=t + 1,
                received=t + 1,
                source="network",
                type="flow",
                direction="out",
                external=True,
                bytes=1200 + i * 50,
                peer="sample.invalid",
            )
        )
    return {
        "scope": {"start": 0, "end": 119, "tenant": "lab", "hosts": ["app-01"]},
        "records": data,
        "cutoff": 119,
    }


if __name__ == "__main__":
    print(encode(generate()))
