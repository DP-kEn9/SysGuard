"""Read-only inventory adapters. No content, credentials or packet capture."""

import platform
import time

from core import Batch


def inventory(tenant, host, reader=None, clock=None):
    if reader is None:
        import psutil

        reader = psutil
    now = clock if clock is not None else int(time.time() * 1000)
    base = {"tenant": tenant, "host": host, "readable": True, "at": now, "received": now}
    items = [
        dict(
            base,
            id=f"asset-{now}",
            type="asset.inventory",
            source="asset",
            version=platform.system(),
            object=host,
        )
    ]
    for p in reader.process_iter(["pid", "ppid", "name", "create_time"]):
        info = p.info
        items.append(
            dict(
                base,
                id=f"process-{now}-{info['pid']}",
                source="host",
                type="process.observed",
                process=str(info["pid"]),
                parent=str(info.get("ppid") or ""),
                object=info.get("name") or "",
                version=str(info.get("create_time") or ""),
            )
        )
    for i, (name, stats) in enumerate(reader.net_io_counters(pernic=True).items()):
        items.append(
            dict(
                base,
                id=f"nic-{now}-{i}",
                source="network",
                type="interface.counter",
                object=name,
                bytes=stats.bytes_sent,
                direction="out",
            )
        )
    return Batch.model_validate(
        {
            "scope": {"tenant": tenant, "hosts": [host], "start": 0, "end": 2**53 - 1},
            "cutoff": now,
            "records": items,
        }
    )
