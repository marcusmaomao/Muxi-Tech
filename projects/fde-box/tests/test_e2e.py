"""Black-box tests of the built application against isolated SQLite data."""

from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import queue
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener

from fdebox.domain import canonical, digest


ROOT = Path(__file__).resolve().parents[1]
CLIENT = build_opener(ProxyHandler({}))
IMPORT_HEADERS = {"X-FDE-Consent": "confirmed", "X-FDE-Importer": quote("演示导入员")}


class WorkbenchTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "box.sqlite"
        self.start()

    def start(self, *options):
        self.proc = subprocess.Popen(
            [sys.executable, str(ROOT / "dist/fde-box.pyz"), "--port", "0", "--db", str(self.db), *options],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.addCleanup(self.stop, self.proc)
        lines = queue.Queue()
        Thread(target=lambda: lines.put(self.proc.stdout.readline()), daemon=True).start()
        self.origin = lines.get(timeout=10).strip().split(" · ")[-1]
        self.assertTrue(self.origin.startswith("http://127.0.0.1:"), self.origin)

    def stop(self, proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)
        proc.stdout.close()

    def call(self, path, body=None, *, status=200, headers=None):
        if body is not None and not isinstance(body, bytes):
            body = canonical(body)
        hdr = {"Content-Type": "application/json", "Origin": self.origin} if body is not None else {}
        hdr.update(headers or {})
        try:
            response = CLIENT.open(Request(self.origin + path, data=body, headers=hdr), timeout=12)
        except HTTPError as error:
            response = error
        with response:
            raw = response.read()
            self.assertEqual(response.status, status, raw[:300])
            return raw, response.headers

    def api(self, path, body=None, **kwargs):
        return json.loads(self.call(path, body, **kwargs)[0])

    def load(self, variant="ready"):
        return self.call("/api/demo/" + variant)[0]

    def upload(self, data, status=201, **overrides):
        return self.api("/api/import", data, status=status, headers={**IMPORT_HEADERS, **overrides})

    def decision(self, revision, decision="approve", status=200, **overrides):
        body = {
            "report_sha": revision["report_sha"], "decision": decision,
            "actor": "演示复核员", "note": "逐项核对合成材料",
            **overrides,
        }
        return self.api("/api/revisions/" + str(revision["id"]) + "/review", body, status=status)

    def revision(self, revision_id):
        return self.api("/api/revisions/" + str(revision_id))

    def export(self, revision, status=200):
        return self.call("/api/revisions/" + str(revision["id"]) + "/deliver",
                         {"report_sha": revision["report_sha"]}, status=status)

    def test_problem_rectification_review_delivery_and_reopen(self):
        self.assertEqual(self.api("/api/cases")["cases"], [])
        bad = self.revision(self.upload(self.load("needs-fix"))["id"])
        self.assertEqual([row["code"] for row in bad["report"]["preflight"]["findings"]],
                         ["field_mismatch", "missing_document"])
        self.export(bad, status=409)
        self.decision(bad, status=409)
        self.assertEqual(self.decision(bad, "reject")["decision"], "reject")
        self.decision(bad, "reject", note="不同的结论", status=409)

        original = self.load()
        fixed = self.revision(self.upload(original)["id"])
        self.assertEqual(fixed["report"]["preflight"]["status"], "ready")
        self.assertEqual(len(fixed["history"]), 2)
        self.assertEqual(fixed["report"]["timeline"]["supplement_gaps"], [
            {"from_row": 2, "to_row": 3, "seconds": 100800},
        ])
        self.assertEqual(fixed["report"]["timeline"]["observed_seconds"], 111600)
        doc_url = f'/api/revisions/{fixed["id"]}/materials/2'
        self.assertIn("12.5 m³/h", self.api(doc_url)["text"])
        source, source_headers = self.call(f'/api/revisions/{fixed["id"]}/bundle')
        self.assertEqual(original, source)
        self.assertEqual(digest(original), source_headers["X-FDE-SHA256"])
        self.decision(fixed, report_sha=bad["report_sha"], status=409)
        self.decision(bad, status=409)
        approval = self.decision(fixed)
        self.assertEqual(approval, self.decision(fixed))
        handoff, headers = self.export(fixed)
        self.assertIn("attachment", headers["Content-Disposition"])
        envelope = json.loads(handoff)
        body = envelope["handoff"]
        self.assertEqual(envelope["sha256"], digest(canonical(body)))
        self.assertEqual(body["report_sha256"], digest(canonical(body["report"])))
        self.assertEqual(body["input_sha256"], digest(original))
        self.assertEqual(body["review"], approval)
        export_file = self.db.parent / "handoff.json"
        input_file = self.db.parent / "input.json"
        export_file.write_bytes(handoff)
        input_file.write_bytes(original)
        verify = [sys.executable, str(ROOT / "dist/fde-box.pyz"), "--verify", str(export_file), str(input_file)]
        self.assertIn("核对通过", subprocess.run(verify, check=True, capture_output=True, text=True).stdout)
        input_file.write_bytes(original + b" ")
        result = subprocess.run(verify, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("原始资料包指纹不一致", result.stderr)
        input_file.write_bytes(original)
        export_file.write_bytes(handoff.replace("逐项核对".encode(), "没有核对".encode()))
        result = subprocess.run(verify, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("交付文件指纹不一致", result.stderr)
        self.assertEqual(self.export(fixed)[0], handoff)
        self.assertEqual(self.upload(original, 200)["id"], fixed["id"])
        self.assertEqual(self.upload(self.load("needs-fix"), 200)["current_id"], fixed["id"])

        self.stop(self.proc)
        self.start()
        self.assertEqual(self.revision(fixed["id"])["review"], approval)
        self.assertEqual(self.export(fixed)[0], handoff)
        fresh = json.loads(original)
        fresh["rules"]["version"] = "DEMO-R3"
        self.assertEqual(self.revision(self.upload(fresh)["id"])["review"], None)
        self.export(fixed, status=409)
        self.decision(fixed, status=409)

    def test_grant_and_input_limits(self):
        clean = self.load()
        self.upload(clean, 403, **{"X-FDE-Consent": "absent"})
        self.upload(clean, 403, Origin="http://example.invalid")
        self.upload(clean, 403, Host="localhost:1")
        self.upload(b'{"schema": 1, "schema": 1}', 422)
        self.upload(b"{}", 413, **{"Content-Length": str(1024 * 1024 + 1)})
        missing_scope = json.loads(clean)
        missing_scope["authorization"]["scopes"].remove("events")
        self.upload(missing_scope, 403)
        wrong_scope = json.loads(clean)
        wrong_scope["authorization"]["case_id"] = "OTHER"
        self.upload(wrong_scope, 403)
        expired = json.loads(clean)
        expired["authorization"]["valid_until"] = "2000-01-01T00:00:00Z"
        self.upload(expired, 403)
        self.assertEqual(self.api("/api/cases")["cases"], [])

    def test_evaluation_and_packaged_assets(self):
        raw, headers = self.call("/")
        self.assertIn(b"Muxi FDE Box", raw)
        self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        self.call("/app.js")
        self.call("/style.css")
        self.assertEqual(len(self.api("/api/scenarios")), 16)
        result = self.api("/api/evaluation")
        self.assertEqual(result["dataset"], "synthetic")
        self.assertEqual(result["passing"], 6)
        self.assertEqual(len(result["cases"]), 6)
        revision_id = self.upload(self.load())["id"]
        self.assertEqual(self.api(f"/api/revisions/{revision_id}/suggest", {}), {"status": "disabled"})

    def test_advice_uses_configured_ollama_port(self):
        requests = []

        class OllamaStub(BaseHTTPRequestHandler):
            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.path, payload["model"], payload["think"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(canonical({"response": '{"actions":["Review the field.","Find the missing approval."]}'}))

            def log_message(self, *_):
                pass

        with HTTPServer(("127.0.0.1", 0), OllamaStub) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                self.stop(self.proc)
                self.start("--ollama-model", "test:1", "--ollama-port", str(server.server_port))
                revision_id = self.upload(self.load("needs-fix"))["id"]
                result = self.api(f"/api/revisions/{revision_id}/suggest", {})
                self.assertEqual(result, {"status": "available", "text": "1. Review the field.\n2. Find the missing approval."})
                self.assertEqual(requests, [("/api/generate", "test:1", False)])
            finally:
                server.shutdown()
                thread.join()

    def test_simultaneous_imports_and_decisions(self):
        original = self.load()
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: self.concurrent_import(original), range(4)))
        self.assertEqual(len({row["id"] for row in results}), 1)
        self.assertEqual(sum(not row["duplicate"] for row in results), 1)
        rev = self.revision(results[0]["id"])
        with ThreadPoolExecutor(4) as pool:
            approvals = list(pool.map(lambda _: self.decision(rev), range(4)))
        self.assertEqual(approvals, [approvals[0]] * 4)
        with ThreadPoolExecutor(4) as pool:
            exports = list(pool.map(lambda _: self.export(rev)[0], range(4)))
        self.assertEqual(exports, [exports[0]] * 4)

    def concurrent_import(self, raw):
        request = Request(self.origin + "/api/import", data=raw, headers={
            "Content-Type": "application/json", "Origin": self.origin, **IMPORT_HEADERS,
        })
        with CLIENT.open(request, timeout=12) as response:
            self.assertIn(response.status, (200, 201))
            return json.load(response)

    def test_corrupt_event_and_ambiguous_field(self):
        data = json.loads(self.load())
        data["documents"][1]["text"] += "flow: 125 m³/h\n"
        data["events"][1]["occurred_at"] = "2026-11-03T08:00:00+08:00"
        data["events"].append({**data["events"][3], "event_id": "no-time", "occurred_at": None})
        report = self.revision(self.upload(data)["id"])["report"]
        finding, = report["preflight"]["findings"]
        self.assertEqual(finding["code"], "ambiguous_field")
        self.assertEqual([ref["line"] for ref in finding["refs"]], [2, 3])
        timeline = report["timeline"]
        self.assertEqual(timeline["tied_timestamps"], 1)
        self.assertEqual(timeline["quarantined"][0]["row"], 5)
        self.assertEqual(timeline["supplement_gaps"], [])
        self.assertEqual(timeline["transitions"], [{"from": "supplemented", "to": "accepted", "count": 1}])
