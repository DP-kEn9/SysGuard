"""SysGuard CLI. Only an explicit scan command can send data to a model."""

import argparse
import getpass
import json
import os
import secrets
import sys
from pathlib import Path

from backend.store import ROLES, add_user, connect, ingest, init, policy
from core import Batch, digest, encode
from red_blue import evaluate, publish, rollback
from security_foundation import Reviewer
from security_foundation.train import fit


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("demo")
    serve = sub.add_parser("serve")
    serve.add_argument("--port", type=int, default=8765)
    user = sub.add_parser("user")
    user.add_argument("name")
    user.add_argument("role", choices=ROLES)
    train = sub.add_parser("train")
    train.add_argument("file")
    train.add_argument("--neural", action="store_true")
    scan = sub.add_parser("scan")
    scan.add_argument("file")
    scan.add_argument("--provider", choices=["offline", "codex", "api"], default="codex")
    scan.add_argument("--model")
    scan.add_argument("--limit", type=int, default=8)
    scan.add_argument("--mode", choices=["both", "direct", "prediction"], default="both")
    scan.add_argument("--baseline")
    collect = sub.add_parser("inventory")
    collect.add_argument("tenant")
    collect.add_argument("host")
    for op in ("evaluate", "publish"):
        command = sub.add_parser(op)
        command.add_argument("plan")
        if op == "publish":
            command.add_argument("digest")
    sub.add_parser("rollback")
    args = p.parse_args()
    op = args.command
    if op == "inventory":
        from collectors import inventory

        print(inventory(args.tenant, args.host).model_dump_json(exclude_defaults=True))
        return
    if op == "train":
        print(encode(fit(Batch.model_validate(load(args.file)), args.neural)))
        return
    init()
    if op == "serve":
        import uvicorn

        from backend.api import create_app

        if not Path(__file__).with_name("frontend").joinpath("dist/index.html").exists():
            raise ValueError("请先在 frontend 目录执行 npm ci 和 npm run build")
        uvicorn.run(create_app(), host="127.0.0.1", port=args.port)
    elif op == "user":
        with connect(write=True) as c:
            add_user(c, args.name, args.role, getpass.getpass("本地口令（至少 12 位） "))
    elif op == "demo":
        with connect(write=True) as c:
            if (
                c.execute("SELECT count(*) FROM users").fetchone()[0]
                or c.execute("SELECT count(*) FROM runs").fetchone()[0]
            ):
                raise ValueError("请在空工作区初始化演示，已有数据库可直接启动 serve")
            for role in ROLES:
                password = secrets.token_urlsafe(15)
                add_user(c, role, role, password)
                print(role, password)
        ingest(Batch.model_validate(load(Path(__file__).parent / "examples/telemetry.json")))
        print("演示口令仅显示一次，请妥善保存。随后运行 python sysguard.py serve")
    elif op == "scan":
        if not 1 <= args.limit <= 100:
            raise ValueError("单次模型调用上限应在 1 至 100 之间")
        if args.provider == "api" and (not os.environ.get("OPENAI_API_KEY") or not args.model):
            raise ValueError("API 模式需显式配置 OPENAI_API_KEY 和 --model")
        review = Reviewer(args.provider, args.model, args.limit)
        result = ingest(
            Batch.model_validate(load(args.file)),
            mode=args.mode,
            reviewer=review,
            learned=load(args.baseline) if args.baseline else None,
        )
        print(encode(result))
        if any(r["error"] for r in result["coverage"]):
            print("部分活动未完成模型复核，已保留本地结果及待核记录", file=sys.stderr)
            return 2
    elif op == "evaluate":
        with connect() as c:
            report = evaluate(load(args.plan), policy(c))
            print(encode({"report": report, "digest": digest(report)}))
    else:
        with connect(write=True) as c:
            print(rollback(c) if op == "rollback" else publish(c, load(args.plan), args.digest))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, KeyError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
