from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from threading import Thread
import unittest

from fdebox.domain import analyze, canonical, validate
from fdebox.evaluation import demo_bundle
from fdebox.models import suggest, valid_model


class LocalModelTests(unittest.TestCase):
    def test_loopback_advice_receives_counts_only_and_ignores_redirect(self):
        requests = []

        class LocalStub(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                if len(requests) == 1:
                    self.send_response(200)
                    self.end_headers()
                    text = '{"actions":["Review the fields.","Find the missing file."]}'
                    self.wfile.write(canonical({"response": text}))
                elif len(requests) == 2:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(canonical({"response": "Model analysis was returned instead of actions."}))
                else:
                    self.send_response(302)
                    self.send_header("Location", "/should-not-follow")
                    self.end_headers()

            def log_message(self, *_):
                pass

        with HTTPServer(("127.0.0.1", 0), LocalStub) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                data = validate(demo_bundle("needs-fix"))
                first = suggest("test:1", analyze(data), server.server_port)
                self.assertEqual(first, {"status": "available", "text": "1. Review the fields.\n2. Find the missing file."})
                self.assertEqual(requests[0][0], "/api/generate")
                self.assertIs(requests[0][1]["think"], False)
                self.assertEqual(requests[0][1]["format"]["required"], ["actions"])
                prompt = requests[0][1]["prompt"]
                self.assertNotIn("WL-042", prompt)
                self.assertNotIn("125", prompt)
                self.assertIn("field_mismatch", prompt)
                data["dataset"] = "local"
                self.assertEqual(suggest("test:1", analyze(data), server.server_port), {"status": "synthetic_only"})
                data["dataset"] = "synthetic"
                self.assertEqual(suggest("test:1", analyze(data), server.server_port), {"status": "unavailable"})
                self.assertEqual(suggest("test:1", analyze(data), server.server_port), {"status": "unavailable"})
                self.assertEqual(len(requests), 3)
            finally:
                server.shutdown()
                thread.join()

    def test_model_names(self):
        self.assertTrue(valid_model("local:checkpoint"))
        self.assertFalse(valid_model("tag:cloud"))
        self.assertFalse(valid_model("https://example.invalid"))
