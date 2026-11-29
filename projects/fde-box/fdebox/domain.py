"""Validate the import contract and compute a reproducible preflight report."""

from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
import re

MAX_BYTES = 1024 * 1024
ENGINE = "preflight/1"
KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})")
SCOPES = {"documents", "events", "rules"}
ACTIVITIES = {
    "submitted": "提交",
    "returned": "退回",
    "supplemented": "补交",
    "accepted": "接收",
}


class Problem(Exception):
    def __init__(self, message, status=422):
        super().__init__(message)
        self.status = status


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Problem("JSON 含重复字段")
        result[key] = value
    return result


def decode(raw):
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
        canonical(value)  # Reject escaped unpaired surrogates as well as invalid UTF-8.
    except (ValueError, RecursionError):
        raise Problem("文件必须是格式有效的 UTF-8 JSON") from None
    return value


def shape(value, keys, label):
    if not isinstance(value, dict) or set(value) != set(keys.split()):
        raise Problem(f"{label}字段与导入格式不符")


def string(value, label, maximum=120):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise Problem(f"{label}必须是 1 至 {maximum} 字的文本")
    return value.strip()


def identifier(value, label):
    if not isinstance(value, str) or not KEY.fullmatch(value):
        raise Problem(f"{label}必须是 1 至 64 位英文、数字或 . _ -")
    return value


def items(value, label, maximum, minimum=0):
    if not isinstance(value, list) or not minimum <= len(value) <= maximum:
        raise Problem(f"{label}应包含 {minimum} 至 {maximum} 项")
    return value


def timestamp(value):
    if isinstance(value, str) and TIMESTAMP.fullmatch(value):
        try:
            return datetime.fromisoformat(value).astimezone(timezone.utc)
        except (ValueError, OverflowError):
            pass
    raise Problem("时间必须使用含秒和明确时区的 ISO 8601 格式")


def validate(raw):
    data = decode(raw)
    shape(data, "schema dataset case_id authorization rules documents events", "资料包")
    if type(data["schema"]) is not int or data["schema"] != 1:
        raise Problem("仅支持资料包 schema 1")
    if data["dataset"] not in ("synthetic", "local"):
        raise Problem("dataset 应为 synthetic 或 local")
    case_id = identifier(data["case_id"], "资料包编号")
    grant = data["authorization"]
    shape(grant, "reference authorized_by case_id scopes valid_until", "授权记录")
    identifier(grant["reference"], "授权编号")
    string(grant["authorized_by"], "授权责任人")
    if grant["case_id"] != case_id:
        raise Problem("资料包编号超出授权范围", 403)
    scopes = items(grant["scopes"], "授权类别", len(SCOPES), 1)
    if any(not isinstance(scope, str) or scope not in SCOPES for scope in scopes):
        raise Problem("包含未知授权类别")
    if len(set(scopes)) != len(scopes):
        raise Problem("授权类别重复")
    required = {"rules", "documents"}
    if data["events"]:
        required.add("events")
    if not required.issubset(scopes):
        raise Problem("装入的资料类别超出授权范围", 403)
    timestamp(grant["valid_until"])

    rules = data["rules"]
    shape(rules, "version required", "规则")
    identifier(rules["version"], "规则版本")
    kinds = set()
    for rule in items(rules["required"], "材料规则", 24, 1):
        shape(rule, "kind version required_fields equals", "材料规则")
        kind = identifier(rule["kind"], "材料类型")
        identifier(rule["version"], "适用版本")
        if kind in kinds:
            raise Problem("同一材料类型只能指定一个适用版本")
        kinds.add(kind)
        fields = items(rule["required_fields"], "必填字段", 20)
        for field in fields:
            identifier(field, "字段")
        if len(set(fields)) != len(fields):
            raise Problem("必填字段重复")
        if not isinstance(rule["equals"], dict) or not set(rule["equals"]).issubset(fields):
            raise Problem("比对字段必须列入必填字段")
        for value in rule["equals"].values():
            string(value, "字段期望值", 240)

    for doc in items(data["documents"], "材料", 80):
        shape(doc, "kind version source text", "材料")
        identifier(doc["kind"], "材料类型")
        identifier(doc["version"], "材料版本")
        string(doc["source"], "来源标签")
        string(doc["text"], "原文", 48_000)
        if doc["text"].count("\n") >= 400:
            raise Problem("每份材料的行数上限为 400")
    items(data["events"], "事件", 400)
    return data


def field_refs(text, key):
    refs = []
    for line_no, line in enumerate(text.split("\n"), start=1):
        field, colon, value = line.partition(":")
        if colon and field.strip() == key:
            refs.append({"line": line_no, "value": value.strip()})
    return refs


def preflight(data, documents):
    selected = []
    findings = []
    by_kind = defaultdict(list)
    for doc in documents:
        by_kind[doc["kind"]].append(doc)
    for rule in data["rules"]["required"]:
        kind = rule["kind"]
        candidates = by_kind[kind]
        applicable = [doc for doc in candidates if doc["version"] == rule["version"]]
        base = {"kind": kind, "version": rule["version"]}
        if not applicable:
            findings.append({
                **base, "code": "wrong_version" if candidates else "missing_document",
                "evidence": [doc["sha256"] for doc in candidates],
            })
            continue
        hashes = sorted({doc["sha256"] for doc in applicable})
        if len(hashes) > 1:
            findings.append({**base, "code": "version_conflict", "evidence": hashes})
            continue
        doc = applicable[0]
        fields = {}
        for name in rule["required_fields"]:
            refs = field_refs(doc["text"], name)
            fields[name] = refs
            code = None
            if len(refs) > 1:
                code = "ambiguous_field"
            elif not refs or not refs[0]["value"]:
                code = "missing_field"
            elif name in rule["equals"] and refs[0]["value"] != rule["equals"][name]:
                code = "field_mismatch"
            if code:
                findings.append({
                    **base, "code": code, "field": name, "refs": refs,
                    "expected": rule["equals"].get(name), "evidence": hashes,
                })
        selected.append({**base, "sha256": hashes[0], "fields": fields})
    return {"status": "blocked" if findings else "ready", "selected": selected, "findings": findings}


def event_row(event):
    shape(event, "source event_id case_id activity occurred_at", "事件")
    identifier(event["source"], "事件来源")
    identifier(event["event_id"], "事件编号")
    identifier(event["case_id"], "资料包编号")
    if not isinstance(event["activity"], str) or event["activity"] not in ACTIVITIES:
        raise Problem("事件活动未知")
    return {**event, "occurred_at": timestamp(event["occurred_at"]).isoformat()}


def timeline(data):
    grouped = defaultdict(list)
    quarantined = []
    for row, event in enumerate(data["events"], start=1):
        reason = ""
        try:
            normalized = event_row(event)
        except Problem as error:
            normalized = None
            reason = str(error)
        identifiable = (
            isinstance(event, dict)
            and all(isinstance(event.get(key), str) and KEY.fullmatch(event[key])
                    for key in ("source", "event_id"))
        )
        if not identifiable:
            quarantined.append({"row": row, "reason": reason})
            continue
        if normalized is not None and normalized["case_id"] != data["case_id"]:
            reason = "事件未关联至当前资料包"
            normalized = None
        grouped[(event["source"], event["event_id"])].append(
            (row, normalized, reason if normalized is None else "")
        )

    duplicates = 0
    events = []
    for group in grouped.values():
        first_row, first_event, _ = group[0]
        if first_event is None or any(event != first_event for _, event, _ in group):
            for row, _, reason in group:
                quarantined.append({"row": row, "reason": reason or "同一来源事件编号存在冲突"})
            continue
        events.append({**first_event, "row": first_row})
        duplicates += len(group) - 1

    events.sort(key=lambda event: (event["occurred_at"], event["source"], event["event_id"]))
    times = Counter(event["occurred_at"] for event in events)
    gaps = []
    transitions = Counter()
    for before, after in zip(events, events[1:]):
        if times[before["occurred_at"]] != 1 or times[after["occurred_at"]] != 1:
            continue
        pair = (before["activity"], after["activity"])
        transitions[pair] += 1
        if pair == ("returned", "supplemented"):
            seconds = (timestamp(after["occurred_at"]) - timestamp(before["occurred_at"])).total_seconds()
            gaps.append({"from_row": before["row"], "to_row": after["row"], "seconds": int(seconds)})
    coverage = (
        int((timestamp(events[-1]["occurred_at"]) - timestamp(events[0]["occurred_at"])).total_seconds())
        if len(times) >= 2 else None
    )
    return {
        "raw_rows": len(data["events"]),
        "events": events,
        "duplicate_rows": duplicates,
        "quarantined": sorted(quarantined, key=lambda issue: issue["row"]),
        "returns": sum(event["activity"] == "returned" for event in events),
        "tied_timestamps": sum(count > 1 for count in times.values()),
        "observed_seconds": coverage,
        "supplement_gaps": gaps,
        "transitions": [
            {"from": before, "to": after, "count": count}
            for (before, after), count in sorted(transitions.items())
        ],
    }


def analyze(data):
    documents = [
        {**doc, "row": row, "sha256": digest(doc["text"].encode())}
        for row, doc in enumerate(data["documents"], start=1)
    ]
    return {
        "engine": ENGINE,
        "case_id": data["case_id"],
        "dataset": data["dataset"],
        "authorization": data["authorization"],
        "rules": data["rules"],
        "documents": [{k: v for k, v in doc.items() if k != "text"} for doc in documents],
        "preflight": preflight(data, documents),
        "timeline": timeline(data),
    }
