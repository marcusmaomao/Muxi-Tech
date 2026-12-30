"""Store complete case snapshots and bind review and delivery to one revision."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3

from .domain import MAX_BYTES, Problem, analyze, canonical, decode, digest, now, string, timestamp, validate

SCHEMA = """
CREATE TABLE IF NOT EXISTS revision (
    id INTEGER PRIMARY KEY,
    case_id TEXT NOT NULL,
    input_sha TEXT NOT NULL UNIQUE,
    raw BLOB NOT NULL,
    report BLOB NOT NULL,
    report_sha TEXT NOT NULL,
    importer TEXT NOT NULL,
    imported_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revision_case ON revision(case_id, id);
CREATE TABLE IF NOT EXISTS review (
    revision_id INTEGER PRIMARY KEY REFERENCES revision(id),
    decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
    actor TEXT NOT NULL,
    note TEXT NOT NULL,
    decided_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery (
    revision_id INTEGER PRIMARY KEY REFERENCES review(revision_id),
    payload BLOB NOT NULL,
    delivered_at TEXT NOT NULL
);
"""


class Ledger:
    def __init__(self, db_path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with closing(self.connect()) as db, db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version not in (0, 1):
                raise RuntimeError("SQLite 数据版本超出本应用的支持范围")
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + "\nPRAGMA user_version=1;\nCOMMIT;")

    def connect(self):
        db = sqlite3.connect(self.db_path, timeout=8)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @contextmanager
    def transaction(self):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def listing(self):
        with closing(self.connect()) as db:
            rows = db.execute("""
                SELECT id, case_id, input_sha, imported_at FROM revision
                WHERE id IN (SELECT max(id) FROM revision GROUP BY case_id)
                ORDER BY id DESC
            """)
            return [dict(row) for row in rows]

    def _active(self, report):
        return timestamp(report["authorization"]["valid_until"]) > datetime.now(timezone.utc)

    def import_bundle(self, raw, importer):
        importer = string(importer, "导入人员", 80)
        if len(raw) > MAX_BYTES:
            raise Problem("资料包大小上限为 1 MiB", 413)
        data = validate(raw)
        report = analyze(data)
        report_bytes = canonical(report)
        input_sha = digest(raw)
        with self.transaction() as db:
            if not self._active(report):
                raise Problem("资料包授权已过期", 403)
            previous = db.execute("SELECT id FROM revision WHERE input_sha=?", (input_sha,)).fetchone()
            if previous:
                row_id = previous["id"]
            else:
                row_id = db.execute(
                    """INSERT INTO revision(case_id,input_sha,raw,report,report_sha,importer,imported_at)
                       VALUES (?,?,?,?,?,?,?)""",
                    (data["case_id"], input_sha, raw, report_bytes, digest(report_bytes), importer, now()),
                ).lastrowid
            head = db.execute("SELECT max(id) FROM revision WHERE case_id=?", (data["case_id"],)).fetchone()[0]
            return {"id": row_id, "current_id": head, "duplicate": previous is not None}

    def _row(self, db, revision_id):
        row = db.execute("""
            SELECT r.id, r.case_id, r.input_sha, r.report, r.report_sha,
                   r.importer, r.imported_at, d.delivered_at, r.raw,
                   r.id = (SELECT max(id) FROM revision WHERE case_id=r.case_id) AS current
            FROM revision r LEFT JOIN delivery d ON r.id=d.revision_id
            WHERE r.id=?
        """, (revision_id,)).fetchone()
        if row is None:
            raise Problem("找不到该导入批次", 404)
        return row

    def _review(self, db, revision_id):
        row = db.execute(
            "SELECT decision, actor, note, decided_at FROM review WHERE revision_id=?", (revision_id,),
        ).fetchone()
        return dict(row) if row else None

    def detail(self, revision_id):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN")
            row = dict(self._row(db, revision_id))
            row.pop("raw")
            row["report"] = json.loads(row["report"])
            row["grant_active"] = self._active(row["report"])
            row["review"] = self._review(db, revision_id)
            row["history"] = [dict(old) for old in db.execute("""
                SELECT id,input_sha,imported_at FROM revision WHERE case_id=? ORDER BY id DESC
            """, (row["case_id"],))]
            return row

    def material(self, revision_id, row_no):
        with closing(self.connect()) as db:
            docs = decode(self._row(db, revision_id)["raw"])["documents"]
            if not 1 <= row_no <= len(docs):
                raise Problem("找不到该材料", 404)
            return {"row": row_no, **docs[row_no - 1]}

    def raw_input(self, revision_id):
        with closing(self.connect()) as db:
            row = self._row(db, revision_id)
            return row["raw"], row["input_sha"]

    def _check_current(self, row, report_sha):
        if not row["current"] or row["report_sha"] != report_sha:
            raise Problem("批次已变化或确认指纹不匹配，请重新打开当前批次", 409)
        report = json.loads(row["report"])
        if not self._active(report):
            raise Problem("资料包授权已过期", 403)
        return report

    def decide(self, revision_id, report_sha, decision, actor, note):
        actor = string(actor, "复核人员", 80)
        note = string(note, "复核说明", 500)
        if decision not in ("approve", "reject"):
            raise Problem("未知复核动作")
        with self.transaction() as db:
            row = self._row(db, revision_id)
            report = self._check_current(row, report_sha)
            existing = self._review(db, revision_id)
            if existing:
                if (decision, actor, note) == (existing["decision"], existing["actor"], existing["note"]):
                    return existing
                raise Problem("该批次已有复核记录，补正后请导入新批次", 409)
            if decision == "approve" and report["preflight"]["status"] != "ready":
                raise Problem("预检有未解决事项，不能确认交付", 409)
            db.execute("INSERT INTO review VALUES (?,?,?,?,?)", (revision_id, decision, actor, note, now()))
            return self._review(db, revision_id)

    def deliver(self, revision_id, report_sha):
        with self.transaction() as db:
            row = self._row(db, revision_id)
            report = self._check_current(row, report_sha)
            review = self._review(db, revision_id)
            if not review or review["decision"] != "approve":
                raise Problem("当前批次须先人工确认", 409)
            existing = db.execute("SELECT payload FROM delivery WHERE revision_id=?", (revision_id,)).fetchone()
            if existing:
                return existing["payload"]
            delivered_at = now()
            body = {
                "schema": 1,
                "revision_id": revision_id,
                "input_sha256": row["input_sha"],
                "report_sha256": report_sha,
                "imported_by": row["importer"],
                "imported_at": row["imported_at"],
                "export_prepared_at": delivered_at,
                "review": review,
                "report": report,
            }
            payload = canonical({"handoff": body, "sha256": digest(canonical(body))}) + b"\n"
            db.execute("INSERT INTO delivery VALUES (?,?,?)", (revision_id, payload, delivered_at))
            return payload
