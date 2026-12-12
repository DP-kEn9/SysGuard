"""Shared contracts for the independent monitoring and prediction paths."""

import hashlib
import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Scope(Strict):
    tenant: str = Field(min_length=1)
    hosts: list[str] = Field(min_length=1)
    start: int = Field(ge=0)
    end: int = Field(ge=0)


class Event(Strict):
    id: str = Field(min_length=1, max_length=160)
    tenant: str
    host: str
    source: Literal["identity", "host", "network", "alert", "asset", "audit", "probe"]
    type: str = Field(min_length=1)
    at: int = Field(ge=0)
    received: int = Field(ge=0)
    readable: bool
    account: str = ""
    session: str = ""
    request: str = ""
    process: str = ""
    parent: str = ""
    object: str = ""
    peer: str = ""
    service: str = ""
    dependsOn: str = ""
    version: str = ""
    direction: str = ""
    external: bool = False
    sensitive: bool = False
    bytes: int = Field(default=0, ge=0)
    critical: bool = False
    actionId: str = ""
    riskControlled: bool | None = None
    restored: bool | None = None

    @property
    def group(self):
        key = (
            ("request", self.request)
            if self.request
            else (("session", self.session) if self.session else ("event", self.id))
        )
        return (self.tenant, self.host, self.account, *key)


class Change(Strict):
    tenant: str
    host: str
    eventId: str
    decision: Literal["approved", "denied"]
    start: int
    end: int
    received: int
    revokedAt: int | None = None


class Batch(Strict):
    scope: Scope
    records: list[Event]
    changes: list[Change] = Field(default_factory=list)
    cutoff: int = Field(ge=0)
    predictionCutoff: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def check(self):
        if self.scope.start > self.scope.end or self.forecast_at > self.cutoff:
            raise ValueError("时间边界倒置")
        if any(e.source == "probe" for e in self.records):
            raise ValueError("复测必须通过独立验证入口")
        return self

    @property
    def forecast_at(self):
        return self.cutoff if self.predictionCutoff is None else self.predictionCutoff

    def select(self, cutoff):
        scope = self.scope
        found = {}
        for e in self.records:
            if not (
                e.tenant == scope.tenant
                and e.host in scope.hosts
                and e.readable
                and scope.start <= e.at <= scope.end
                and e.received <= cutoff
            ):
                continue
            if e.id in found and found[e.id] != e:
                raise ValueError("原始记录标识冲突")
            found[e.id] = e
        return sorted(found.values(), key=lambda e: (e.at, e.id))

    def permission(self, e, cutoff):
        matches = {
            c.decision
            for c in self.changes
            if c.host == e.host
            and c.tenant == e.tenant
            and c.eventId == e.id
            and c.received <= cutoff
            and c.start <= e.at < c.end
            and (c.revokedAt is None or e.at < c.revokedAt)
        }
        return "conflict" if len(matches) > 1 else next(iter(matches), "unknown")


POLICIES = {
    "standard": {"bytes": 1048576, "failures": 3},
    "sensitive": {"bytes": 524288, "failures": 2},
}
