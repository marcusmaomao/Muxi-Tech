"""Serve the workbench and its API on the local loopback interface."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
import os
from pathlib import Path
import re
import sqlite3
from urllib.parse import unquote

from .domain import MAX_BYTES, Problem, canonical, decode, shape
from .evaluation import demo_bundle, evaluate
from .ledger import Ledger
from .models import DEFAULT_OLLAMA_PORT, suggest, valid_model
from .roadmap import SCENARIOS
from .verify import verify_files

ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}
REVISION = re.compile(r"/api/revisions/([1-9][0-9]{0,14})(?:/(review|deliver|bundle|suggest|materials/([1-9][0-9]?)))?")
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"


class Workbench(ThreadingHTTPServer):
    def __init__(self, port, ledger, model="", ollama_port=DEFAULT_OLLAMA_PORT):
        self.ledger = ledger
        self.model = model
        self.ollama_port = ollama_port
        super().__init__(("127.0.0.1", port), Handler)

    @property
    def hostnames(self):
        port = self.server_port
        return {f"127.0.0.1:{port}", f"localhost:{port}"}


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, *_):
        # Imported names and browser request URLs do not enter runtime logs.
        pass

    def write(self, data, media_type, status=200, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def json(self, data, status=200, headers=None):
        if not isinstance(data, bytes):
            data = canonical(data)
        self.write(data, "application/json; charset=utf-8", status, headers)

    def body(self):
        if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
            raise Problem("需要明确的请求长度", 400)
        if self.headers.get_content_type() != "application/json":
            raise Problem("只接受 JSON 请求", 415)
        length = self.headers.get("Content-Length", "")
        if not re.fullmatch(r"[0-9]{1,9}", length):
            raise Problem("请求长度无效", 400)
        size = int(length)
        if not 1 <= size <= MAX_BYTES:
            raise Problem("请求大小上限为 1 MiB", 413)
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise Problem("请求内容不完整", 400)
        return raw

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def dispatch(self):
        try:
            hosts = self.headers.get_all("Host", [])
            if len(hosts) != 1 or hosts[0] not in self.server.hostnames:
                raise Problem("请通过本机工作台地址访问", 403)
            writing = self.command == "POST"
            if writing and self.headers.get_all("Origin", []) != [f"http://{hosts[0]}"]:
                raise Problem("只接受本机工作台发起的操作", 403)
            path = self.path.partition("?")[0]
            if not path.startswith("/") or path.startswith("//"):
                raise Problem("请求地址无效", 400)
            if writing:
                self.post(path)
            else:
                self.get(path)
        except Problem as error:
            self.json({"error": str(error)}, error.status)
        except TimeoutError:
            self.json({"error": "请求传输超时"}, 408)
        except sqlite3.OperationalError:
            self.json({"error": "本地账本暂不可用，请检查数据库路径或稍后重试"}, 503)
        except (BrokenPipeError, ConnectionResetError):
            return

    def get(self, path):
        ledger = self.server.ledger
        if path in ASSETS:
            filename, media_type = ASSETS[path]
            self.write(files("fdebox").joinpath("web", filename).read_bytes(), media_type)
        elif path == "/api/cases":
            self.json({"cases": ledger.listing(), "model_enabled": bool(self.server.model)})
        elif path == "/api/evaluation":
            self.json(evaluate())
        elif path == "/api/scenarios":
            self.json(SCENARIOS)
        elif path in ("/api/demo/ready", "/api/demo/needs-fix"):
            self.json(demo_bundle(path.rsplit("/", 1)[1]))
        else:
            match = REVISION.fullmatch(path)
            if not match:
                raise Problem("找不到该页面或记录", 404)
            revision_id = int(match[1])
            if not match[2]:
                self.json(ledger.detail(revision_id))
            elif match[2] == "bundle":
                raw, checksum = ledger.raw_input(revision_id)
                self.json(raw, headers={
                    "Content-Disposition": f'attachment; filename="fde-input-{revision_id}.json"',
                    "X-FDE-SHA256": checksum,
                })
            elif match[3]:
                self.json(ledger.material(revision_id, int(match[3])))
            else:
                raise Problem("请从工作台执行该操作", 405)

    def post(self, path):
        ledger = self.server.ledger
        if path == "/api/import":
            if self.headers.get("X-FDE-Consent") != "confirmed":
                raise Problem("导入前请确认资料已获授权", 403)
            importer = unquote(self.headers.get("X-FDE-Importer", ""))
            result = ledger.import_bundle(self.body(), importer)
            self.json(result, 200 if result["duplicate"] else 201)
            return
        match = REVISION.fullmatch(path)
        if not match or match[2] not in {"review", "deliver", "suggest"}:
            raise Problem("找不到该操作", 404)
        revision_id = int(match[1])
        body = decode(self.body())
        if match[2] == "review":
            shape(body, "report_sha decision actor note", "复核记录")
            self.json(ledger.decide(revision_id, **body))
        elif match[2] == "deliver":
            shape(body, "report_sha", "交付请求")
            self.json(ledger.deliver(revision_id, body["report_sha"]), headers={
                "Content-Disposition": f'attachment; filename="fde-handoff-{revision_id}.json"',
            })
        else:
            shape(body, "", "建议请求")
            report = ledger.detail(revision_id)["report"]
            self.json(suggest(self.server.model, report, self.server.ollama_port))


def main():
    parser = argparse.ArgumentParser(description="启动离线 FDE 盒子")
    parser.add_argument("--port", type=int, default=8765, help="本机 HTTP 端口，0 表示自动选择")
    parser.add_argument("--db", type=Path, default=Path("data/fdebox.sqlite3"), help="本地 SQLite 路径")
    parser.add_argument("--ollama-model", default="", help="可选，已在本机准备好的模型名称")
    parser.add_argument("--ollama-port", type=int, default=DEFAULT_OLLAMA_PORT,
                        help=f"Ollama 本机回环端口，默认 {DEFAULT_OLLAMA_PORT}")
    parser.add_argument("--verify", type=Path, nargs=2, metavar=("HANDOFF", "INPUT"),
                        help="读取交付和原始资料包，离线核对指纹和报告")
    args = parser.parse_args()
    if args.verify:
        try:
            case = verify_files(*args.verify)
        except (Problem, OSError) as error:
            parser.exit(1, f"核对失败 · {error}\n")
        print(f"核对通过 · {case} · 指纹与预检报告一致")
        return
    if not 0 <= args.port < 65536:
        parser.error("端口必须在 0 至 65535 之间")
    if not 1 <= args.ollama_port <= 65535:
        parser.error("Ollama 端口必须在 1 至 65535 之间")
    if args.ollama_model and not valid_model(args.ollama_model):
        parser.error("请输入本地模型名及可选标签，不能使用云模型")
    os.umask(0o077)
    with Workbench(args.port, Ledger(args.db), args.ollama_model, args.ollama_port) as server:
        print(f"Muxi FDE Box · http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
