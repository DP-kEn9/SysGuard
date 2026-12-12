"""One local research workspace per SQLite database. No host-side execution."""

import hashlib
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from core import Batch, Event, digest, encode
from meta_agent import scan
from world_model import snapshot

DB = Path(os.environ.get("SYSGUARD_DB", "var/sysguard.sqlite"))
ROLES = ("analyst", "approver", "operator", "verifier", "auditor")


@contextmanager
def connect(db=DB, write=False):
    db = Path(db)
    db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db, timeout=8)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield conn
        conn.commit()
    finally:
        conn.close()


def init(db=DB):
    with connect(db, True) as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY,role TEXT,salt TEXT,password TEXT);
        CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,name TEXT REFERENCES users,expires INTEGER);
        CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, data TEXT, result TEXT, created INTEGER);
        CREATE TABLE IF NOT EXISTS judgments(id TEXT, rev INTEGER, run INTEGER REFERENCES runs,
          data TEXT, PRIMARY KEY(id,rev));
        CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY, rev INTEGER, data TEXT);
        CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, id TEXT, rev INTEGER, actor TEXT,
          event TEXT, at INTEGER, detail TEXT);
        CREATE TABLE IF NOT EXISTS policies(id INTEGER PRIMARY KEY, version TEXT, report TEXT);
        """)


def password_hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1).hex()


def add_user(c, name, role, password):
    if role not in ROLES or not name.strip() or len(password) < 12:
        raise ValueError("身份无效或口令短于 12 位")
    salt = secrets.token_hex(16)
    c.execute("INSERT INTO users VALUES(?,?,?,?)", (name, role, salt, password_hash(password, salt)))


def policy(c):
    row = c.execute("SELECT version FROM policies ORDER BY id DESC LIMIT 1").fetchone()
    return row[0] if row else "standard"


def current(c, key):
    row = c.execute("SELECT data FROM judgments WHERE id=? ORDER BY rev DESC LIMIT 1", (key,)).fetchone()
    if not row:
        raise ValueError("未知研判")
    return json.loads(row[0])


def save_case(c, case, actor, event, detail, now):
    case["rev"] += 1
    c.execute("INSERT OR REPLACE INTO cases VALUES(?,?,?)", (case["id"], case["rev"], encode(case)))
    c.execute(
        "INSERT INTO audit(id,rev,actor,event,at,detail) VALUES(?,?,?,?,?,?)",
        (case["id"], case["rev"], actor, event, now, encode(detail)),
    )
    return case


def ingest(batch, db=DB, reviewer=None, learned=None, mode="both"):
    # Each input is a cumulative window. Never hold a writer lock across a model call.
    with connect(db) as c:
        version = policy(c)
        previous = c.execute("SELECT id,data FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    if previous:
        old = Batch.model_validate_json(previous["data"])
        if old.scope != batch.scope or batch.cutoff < old.cutoff:
            raise ValueError("同一工作区必须保持调查范围，接收截止点不能倒退")
        before = {e.id: e for e in old.records}
        after = {e.id: e for e in batch.select(batch.cutoff)}
        if any(after.get(k) != v for k, v in before.items()):
            raise ValueError("累计窗口不能覆盖或丢失历史观测")
    result = scan(batch, mode, version, reviewer, learned)
    # Preserve one canonical representation on disk. A scan's observations
    # are immutable even after a later refresh or verification.
    data = batch.model_dump()
    data["records"] = [e.model_dump() for e in batch.select(batch.cutoff)]
    data["changes"] = [
        a.model_dump()
        for a in batch.changes
        if a.tenant == batch.scope.tenant and a.host in batch.scope.hosts and a.received <= batch.cutoff
    ]
    with connect(db, True) as c:
        if version != policy(c) or c.execute("SELECT max(id) FROM runs").fetchone()[0] != (
            previous["id"] if previous else None
        ):
            raise ValueError("扫描期间配置或输入已变化，请重试")
        now = int(time.time())
        run = c.execute(
            "INSERT INTO runs(data,result,created) VALUES(?,?,?)", (encode(data), encode(result), now)
        ).lastrowid
        for j in result["assessments"]:
            key = j["id"]
            fingerprint = digest(
                {**j, "cutoff": None, "branches": [{**b, "snapshot": None} for b in j["branches"]]}
            )
            old = c.execute(
                "SELECT rev,data FROM judgments WHERE id=? ORDER BY rev DESC LIMIT 1", (key,)
            ).fetchone()
            if old and json.loads(old["data"])["fingerprint"] == fingerprint:
                continue
            j.update(rev=1 if not old else old["rev"] + 1, run=run, fingerprint=fingerprint)
            c.execute("INSERT INTO judgments VALUES(?,?,?,?)", (key, j["rev"], run, encode(j)))
            row = c.execute("SELECT data FROM cases WHERE id=?", (key,)).fetchone()
            if row:
                case = json.loads(row[0])
                case.update(
                    state="investigating", judgment=j["rev"], action=None, approval=None, verified=False
                )
                save_case(c, case, "system", "reassess", {"judgment": j["rev"]}, now)
    return result


# Only the local, fixed simulation is supported. No arbitrary commands or destinations.
TRANSITIONS = {
    "open": ("analyst", {"new"}, "assigned"),
    "assign": ("analyst", {"assigned", "investigating"}, "investigating"),
    "request": ("analyst", {"investigating"}, "pending"),
    "approve": ("approver", {"pending"}, "approved"),
    "reject": ("approver", {"pending"}, "investigating"),
    "revoke": ("approver", {"approved"}, "investigating"),
    "execute": ("operator", {"approved"}, "verifying"),
    "verify": ("verifier", {"verifying"}, "verifying"),
    "close": ("analyst", {"investigating", "verifying"}, "closed"),
    "reopen": ("analyst", {"closed"}, "investigating"),
}


def transition(c, key, rev, action, actor, note, *, outcome=None, restore=True, now=None):
    now = int(time.time()) if now is None else now
    user = c.execute("SELECT role FROM users WHERE name=?", (actor,)).fetchone()
    if action not in TRANSITIONS or not user or user[0] != TRANSITIONS[action][0]:
        raise PermissionError("角色无权执行该操作")
    j = current(c, key)
    row = c.execute("SELECT data FROM cases WHERE id=?", (key,)).fetchone()
    case = (
        json.loads(row[0])
        if row
        else {
            "id": key,
            "rev": 0,
            "state": "new",
            "judgment": j["rev"],
            "action": None,
            "approval": None,
            "receipts": [],
            "probes": [],
            "verified": False,
            "owner": None,
        }
    )
    if rev != case["rev"] or case["judgment"] != j["rev"]:
        raise ValueError("版本已变化，请刷新")
    _, allowed, target = TRANSITIONS[action]
    if case["state"] not in allowed or not note.strip():
        raise ValueError("状态不允许或缺少操作依据")
    detail = {"note": note, "judgment": j["rev"]}
    if action == "assign":
        case["owner"] = actor
    if action == "request":
        if j["status"] != "confirmed" or actor != case["owner"] or policy(c) != j["policy"]:
            raise ValueError("仅当前策略下已确认风险的负责人可申请")
        case["action"] = {
            "id": secrets.token_hex(16),
            "case": key,
            "host": j["host"],
            "run": j["run"],
            "revision": j["rev"],
            "operation": "simulate-protection",
            "destination": "memory",
            "executor": "operator",
            "rationale": note,
            "policy": j["policy"],
            "restore": restore,
            "expires": now + 900,
            "rollback": "撤销模拟变更",
            "expected": "独立观测确认风险受控",
        }
        detail["binding"] = case["action"]
    if action in ("approve", "execute"):
        bound = case["action"]
        if (
            bound["expires"] <= now
            or bound["policy"] != policy(c)
            or bound["revision"] != j["rev"]
            or bound["host"] != j["host"]
        ):
            raise ValueError("动作过期或审批范围已变化")
        if action == "approve":
            case["approval"] = {"digest": digest(bound), "approver": actor}
            detail["approval"] = case["approval"]
        else:
            approval = case["approval"]
            valid = c.execute("SELECT role FROM users WHERE name=?", (approval["approver"],)).fetchone()
            if not valid or valid[0] != "approver" or approval["digest"] != digest(bound):
                raise ValueError("审批失效")
            receipt = {"id": bound["id"], "at": now, "executor": actor, "status": "simulated"}
            case["receipts"].append(receipt)
            detail["receipt"] = receipt
    if action in ("reject", "revoke", "reopen"):
        case.update(action=None, approval=None, verified=False)
    if action == "verify":
        if outcome not in ("controlled", "restored", "failed", "unknown"):
            raise ValueError("需要复测结果")
        bound = case["action"]
        if bound["id"] != case["receipts"][-1]["id"] or now < case["receipts"][-1]["at"]:
            raise ValueError("复测与执行回执不匹配")
        batch = Batch.model_validate_json(
            c.execute("SELECT data FROM runs WHERE id=?", (j["run"],)).fetchone()[0]
        )
        tick = max(now * 1000, batch.cutoff + 1)
        probe = Event(
            id="verify-" + secrets.token_hex(12),
            host=j["host"],
            tenant=batch.scope.tenant,
            source="probe",
            type="verification",
            actionId=bound["id"],
            readable=True,
            at=tick,
            received=tick,
            riskControlled=outcome in ("controlled", "restored"),
            restored=outcome == "restored",
        )
        case["probes"].append(probe.model_dump())
        case["verified"] = probe.riskControlled and (not bound["restore"] or probe.restored)
        state = snapshot(batch, max(batch.cutoff, probe.received), [Event(**e) for e in case["probes"]])
        detail.update(probe=probe.model_dump(), snapshot=state["revision"])
        j["rev"] += 1
        j["verification"] = detail
        j["status"] = (
            "controlled" if case["verified"] else "confirmed" if outcome == "failed" else "pending"
        )
        j["severity"] = "low" if case["verified"] else "high"
        j["recommendation"] = "复核结案依据" if case["verified"] else "继续复测或补证"
        j["evidence"].append(probe.model_dump())
        case["judgment"] = j["rev"]
        c.execute("INSERT INTO judgments VALUES(?,?,?,?)", (key, j["rev"], j["run"], encode(j)))
    if action == "close":
        normal = j["status"] == "expected" and not case["receipts"]
        if not j["evidence"] or not (normal or (case["verified"] and j["status"] == "controlled")):
            raise ValueError("缺少复测、恢复或结案依据")
    case["state"] = target
    return save_case(c, case, actor, action, detail, now)
