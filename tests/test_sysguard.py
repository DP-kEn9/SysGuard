import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from backend.api import create_app
from backend.store import ROLES, add_user, connect, current, ingest, init, transition
from collectors import inventory
from core import Batch, digest, encode
from experiments.scenarios import examples
from meta_agent import scan
from red_blue import evaluate, publish, rollback
from security_foundation import Reviewer
from security_foundation.train import fit


def fixture():
    return Batch.model_validate_json(Path("examples/telemetry.json").read_text(encoding="utf-8"))


def app(result):
    return next(j for j in result["assessments"] if j["host"] == "app-01")


class Analysis(unittest.TestCase):
    def test_independent_routes(self):
        b = fixture()
        for mode, count in (("both", 5), ("direct", 4), ("prediction", 3)):
            r = scan(b, mode)
            self.assertEqual(len(r["assessments"]), count)
            self.assertEqual(r["world"] is None, mode == "direct")
        self.assertEqual(app(scan(b))["origins"], ["direct", "prediction"])
        self.assertEqual(len(app(scan(b))["evidence"]), 2)
        self.assertEqual(app(scan(b))["status"], "confirmed")
        self.assertFalse(any(e["id"] == "n1" for e in scan(b)["world"]["events"]))

    def test_forecasts_never_become_observations(self):
        b = fixture()
        prior = encode(b.model_dump())
        long = app(scan(b))["branches"][-1]["steps"]
        self.assertEqual(long[0]["observed"], "n1")
        self.assertIsNone(long[1]["observed"])
        self.assertEqual(prior, encode(b.model_dump()))

    def test_service_chain_uses_dependencies_and_stops_cycle(self):
        b = fixture()
        e = b.records[0]
        b.records = [e.model_copy(update={"type": "service.stopped", "service": "db", "id": "x"})]
        for source, target in [("db", "api"), ("api", "ui"), ("ui", "db")]:
            b.records.append(
                e.model_copy(
                    update={
                        "source": "asset",
                        "type": "asset.dependency",
                        "service": target,
                        "dependsOn": source,
                        "id": source,
                        "session": "",
                    }
                )
            )
        steps = app(scan(b))["branches"][-1]["steps"]
        self.assertEqual([s["target"] for s in steps], ["api", "ui"])

    def test_scope_isolation_and_conflicts(self):
        b = fixture()
        base = scan(b)
        for diff in (
            {"tenant": "other"},
            {"host": "other"},
            {"received": 9999},
            {"readable": False},
            {},
        ):
            b.records.append(b.records[0].model_copy(update=diff))
        self.assertEqual(scan(b), base)
        b.records.append(b.records[0].model_copy(update={"object": "changed"}))
        with self.assertRaises(ValueError):
            scan(b)

    def test_session_and_changes(self):
        b = fixture()
        b.changes.append(b.changes[0].model_copy(update={"decision": "approved"}))
        self.assertEqual(app(scan(b))["status"], "pending")
        b.changes[-1].revokedAt = 125
        self.assertEqual(app(scan(b))["status"], "confirmed")
        b.records[1].session = "different"
        self.assertEqual(app(scan(b))["origins"], ["prediction"])

    def test_model_without_signal_and_missing_references(self):
        b = fixture()
        b.records = b.records[:1]
        b.records[0].type = "heartbeat"
        response = {"suspicious": True, "reason": "test", "evidence": ["h1"], "missing": []}
        with patch("security_foundation.provider.subscription", return_value=encode(response)) as call:
            j = app(scan(b, reviewer=Reviewer()))
            self.assertEqual(j["status"], "pending")
            self.assertEqual(j["opinion"]["reason"], "test")
            call.assert_called_once()
        response["evidence"] = ["outside"]
        with patch("security_foundation.provider.subscription", return_value=encode(response)):
            self.assertFalse(app(scan(b, reviewer=Reviewer()))["opinion"])

    def test_no_api_fallback(self):
        with (
            patch("security_foundation.provider.subscription", side_effect=OSError),
            patch("security_foundation.provider.api") as api,
        ):
            r = Reviewer(limit=1)
            j = app(scan(fixture(), reviewer=r))
            self.assertEqual(r.calls, 1)
            self.assertEqual(j["status"], "pending")
            api.assert_not_called()

    def test_subscription_isolated_and_api_explicit(self):
        from security_foundation.provider import api, subscription

        with (
            patch.dict("os.environ", {"OPENAI_API_KEY": "synthetic"}),
            patch(
                "subprocess.run",
                side_effect=[
                    Mock(stdout="Logged in using ChatGPT", stderr=""),
                    Mock(stdout="{}", stderr=""),
                ],
            ) as run,
        ):
            self.assertEqual(subscription({}, None), "{}")
            self.assertNotIn("OPENAI_API_KEY", run.call_args.kwargs["env"])
            self.assertIn("--ephemeral", run.call_args.args[0])
        with patch.dict("os.environ", {"OPENAI_API_KEY": "synthetic"}), patch("httpx.post") as post:
            post.return_value.json.return_value = {
                "output": [{"type": "message", "content": [{"type": "output_text", "text": "{}"}]}]
            }
            self.assertEqual(api({}, "fixture"), "{}")
            self.assertFalse(post.call_args.kwargs["json"]["store"])

    def test_training_does_not_leak_future(self):
        learned = fit(fixture())
        self.assertIn("external-flow", learned["transitions"]["sensitive-read"])
        with self.assertRaises(ValueError):
            scan(fixture(), learned=learned)

    def test_prior_training_updates_ranking(self):
        b = fixture()
        baseline = fit(b)
        b.scope.start = 201
        b.cutoff += 201
        b.predictionCutoff += 201
        for e in b.records:
            e.received += 201
            e.at += 201
        self.assertGreater(
            app(scan(b, learned=baseline))["branches"][0]["score"], app(scan(b))["branches"][0]["score"]
        )

    def test_mock_inventory(self):
        reader = Mock()
        reader.process_iter.return_value = [Mock(info={"pid": 3, "ppid": 1, "name": "sample"})]
        reader.net_io_counters.return_value = {"test": Mock(bytes_sent=12)}
        b = inventory("tenant", "host", reader, 200)
        self.assertEqual(len(b.records), 3)
        self.assertFalse(scan(b)["assessments"])

    def test_game_holds_small_samples(self):
        plan = examples()
        r = evaluate(plan, "standard")
        self.assertEqual(r["choice"]["pair"], r["audit"]["pair"])
        self.assertEqual(r["choice"]["pair"][1], "sensitive")
        self.assertFalse(r["eligible"])
        with self.assertRaises(ValueError):
            publish(
                Mock(execute=Mock(return_value=Mock(fetchone=Mock(return_value=None)))), plan, digest(r)
            )
        plan["audit"] = plan["train"]
        with self.assertRaises(ValueError):
            evaluate(plan, "standard")

    def test_neural_ranking(self):
        try:
            import torch
        except ImportError:
            self.skipTest("可选训练依赖未安装")
        from experiments.training import generate

        fitted = fit(Batch.model_validate(generate()), neural=True)
        self.assertTrue(
            torch.isfinite(torch.tensor(fitted["transitions"]["sensitive-read"]["external-flow"]))
        )
        self.assertAlmostEqual(sum(fitted["transitions"]["sensitive-read"].values()), 1, places=5)


class Workflow(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name, "test.sqlite")
        init(self.db)
        with connect(self.db, True) as c:
            for role in ROLES:
                add_user(c, role, role, "local-test-only")
        self.j = app(ingest(fixture(), self.db))
        self.key = self.j["id"]
        self.rev = 0

    def do(self, action, actor="analyst", now=1000, **kwargs):
        with connect(self.db, True) as c:
            case = transition(c, self.key, self.rev, action, actor, "test note", now=now, **kwargs)
            self.rev = case["rev"]
            return case

    def request(self):
        self.do("open")
        self.do("assign")
        self.do("request")

    def test_approval_and_revoke(self):
        self.request()
        with self.assertRaises(PermissionError):
            self.do("approve")
        self.do("approve", "approver")
        with self.assertRaises(ValueError):
            self.do("execute", "operator", now=2000)
        self.do("revoke", "approver")
        with self.assertRaises(ValueError):
            self.do("execute", "operator")

    def test_verification_and_history(self):
        self.request()
        self.do("approve", "approver")
        self.do("execute", "operator")
        with self.assertRaises(ValueError):
            self.do("execute", "operator")
        with self.assertRaises(ValueError):
            self.do("close")
        self.do("verify", "verifier", outcome="controlled")
        with self.assertRaises(ValueError):
            self.do("close")
        self.do("verify", "verifier", outcome="restored")
        self.assertEqual(self.do("close")["state"], "closed")
        ingest(fixture(), self.db)
        with connect(self.db) as c:
            self.assertEqual(current(c, self.key)["status"], "controlled")
            self.assertEqual(
                c.execute("SELECT count(*) FROM judgments WHERE id=?", (self.key,)).fetchone()[0], 3
            )
        b = fixture()
        b.records.append(b.records[1].model_copy(update={"id": "n2", "at": 201, "received": 201}))
        b.cutoff = 201
        ingest(b, self.db)
        with connect(self.db) as c:
            case = json.loads(c.execute("SELECT data FROM cases").fetchone()[0])
            self.assertEqual(case["state"], "investigating")
            self.assertEqual(len(case["receipts"]), 1)

    def test_http_sessions(self):
        with TestClient(create_app(self.db)) as client:
            self.assertEqual(client.get("/api/report").status_code, 401)
            login = client.post("/api/login", json={"name": "analyst", "password": "local-test-only"})
            client.headers["Authorization"] = "Bearer " + login.json()["token"]
            self.assertEqual(len(client.get("/api/report").json()["alerts"]), 5)
            uri = "/api/cases/" + self.key
            for status in (200, 409):
                self.assertEqual(
                    client.post(uri + "/open", json={"rev": 0, "note": "test"}).status_code, status
                )
            self.assertEqual(
                client.post(uri + "/approve", json={"rev": 1, "note": "test"}).status_code, 403
            )
            self.assertEqual(client.post("/api/logout").status_code, 200)
            self.assertEqual(client.get("/api/report").status_code, 401)

    def test_synthetic_policy_binding_and_rollback(self):
        # Isolate the registry from statistical acceptance tests.
        report = {"candidate": "sensitive", "eligible": True, "base": "standard"}
        with connect(self.db, True) as c, patch("red_blue.evaluate", return_value=report):
            with self.assertRaises(ValueError):
                publish(c, {}, "tampered")
            self.assertEqual(publish(c, {}, digest(report)), "sensitive")
            self.assertEqual(rollback(c), "standard")

    def test_cross_scope_or_missing_history_rejected(self):
        b = fixture()
        b.records.pop()
        with self.assertRaises(ValueError):
            ingest(b, self.db)
        b.scope.tenant = "other"
        with self.assertRaises(ValueError):
            ingest(b, self.db)
