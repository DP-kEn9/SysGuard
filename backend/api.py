"""The web application has no model invocation or shell endpoints."""

import json
import secrets
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from pydantic import Field

from core import Batch, Event, Strict, digest
from world_model import snapshot

from .store import DB, connect, init, password_hash, policy, transition


class Login(Strict):
    name: str
    password: str = Field(max_length=256)


class Command(Strict):
    rev: int = Field(ge=0)
    note: str = Field(max_length=500)
    outcome: str | None = None
    restore: bool = True


def create_app(db=DB):
    init(db)
    app = FastAPI(title="SysGuard", docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def privacy(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'"
        )
        return response

    def authenticate(c, request):
        bearer = request.headers.get("authorization", "")
        row = c.execute(
            """SELECT u.name,u.role FROM users u JOIN sessions s ON s.name=u.name
                         WHERE token=? AND expires>?""",
            (digest(bearer.removeprefix("Bearer ")), time.time()),
        ).fetchone()
        if not row:
            raise HTTPException(401, "请登录")
        return dict(row)

    @app.post("/api/login")
    def login(info: Login):
        with connect(db, True) as c:
            row = c.execute("SELECT * FROM users WHERE name=?", (info.name,)).fetchone()
            value = password_hash(info.password, row["salt"] if row else "00" * 16)
            if not row or not secrets.compare_digest(value, row["password"]):
                raise HTTPException(401, "账号或口令无效")
            token = secrets.token_urlsafe(36)
            c.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
            c.execute(
                "INSERT INTO sessions VALUES(?,?,?)",
                (digest(token), info.name, int(time.time()) + 28800),
            )
            return {"token": token}

    @app.post("/api/logout")
    def logout(request: Request):
        with connect(db, True) as c:
            authenticate(c, request)
            c.execute(
                "DELETE FROM sessions WHERE token=?",
                (digest(request.headers["authorization"].removeprefix("Bearer ")),),
            )
        return {"ok": True}

    @app.get("/api/report")
    def report(request: Request):
        with connect(db) as c:
            user = authenticate(c, request)
            cases = {r["id"]: json.loads(r["data"]) for r in c.execute("SELECT * FROM cases")}
            alerts = [
                json.loads(r[0])
                for r in c.execute("""SELECT data FROM judgments j WHERE rev=
                    (SELECT max(k.rev) FROM judgments k WHERE k.id=j.id) ORDER BY rowid DESC""")
            ]
            alerts.sort(key=lambda a: ("high", "medium", "low").index(a["severity"]))
            latest = c.execute("SELECT data,result FROM runs ORDER BY id DESC LIMIT 1").fetchone()
            batch = Batch.model_validate_json(latest["data"]) if latest else None
            probes = [Event(**p) for case in cases.values() for p in case["probes"]]
            run = json.loads(latest["result"]) if latest else {}
            current_world = (
                snapshot(batch, max([batch.cutoff] + [e.received for e in probes]), probes)
                if batch and (run.get("world") or probes)
                else None
            )
            return {
                "user": user,
                "policy": policy(c),
                "alerts": alerts,
                "cases": cases,
                "world": current_world,
                "coverage": run.get("coverage", []),
                "mode": run.get("mode"),
            }

    @app.get("/api/history/{key}")
    def history(key: str, request: Request):
        with connect(db) as c:
            authenticate(c, request)
            return {
                "judgments": [
                    json.loads(r[0])
                    for r in c.execute("SELECT data FROM judgments WHERE id=? ORDER BY rev", (key,))
                ],
                "audit": [
                    dict(r, detail=json.loads(r["detail"]))
                    for r in c.execute("SELECT * FROM audit WHERE id=? ORDER BY seq", (key,))
                ],
            }

    @app.post("/api/cases/{key}/{action}")
    def change(key: str, action: str, body: Command, request: Request):
        with connect(db, True) as c:
            user = authenticate(c, request)
            try:
                return transition(
                    c,
                    key,
                    body.rev,
                    action,
                    user["name"],
                    body.note,
                    outcome=body.outcome,
                    restore=body.restore,
                )
            except PermissionError as ex:
                raise HTTPException(403, str(ex)) from ex
            except ValueError as ex:
                raise HTTPException(409, str(ex)) from ex

    dist = Path(__file__).resolve().parents[1] / "frontend" / "dist"
    if dist.is_dir():
        app.mount("/", StaticFiles(directory=dist, html=True), name="console")
    return app
