"""Replay known input variations against independently stated expected results."""

from importlib.resources import files

from .domain import analyze, canonical, validate

SAMPLE = files("fdebox").joinpath("fixtures/wl-042.json")


def demo_bundle(variant="ready"):
    data = validate(SAMPLE.read_bytes())
    if variant == "needs-fix":
        data["documents"][1]["text"] = "project: WL-042\nflow: 125 m³/h\n"
        data["documents"].pop()
    return canonical(data)


def measure(report):
    return {
        "codes": [finding["code"] for finding in report["preflight"]["findings"]],
        "events": len(report["timeline"]["events"]),
        "duplicates": report["timeline"]["duplicate_rows"],
        "quarantined": len(report["timeline"]["quarantined"]),
        "supplement_hours": [gap["seconds"] / 3600 for gap in report["timeline"]["supplement_gaps"]],
    }


def evaluate():
    cases = []

    def check(name, data, **expected):
        actual = measure(analyze(validate(canonical(data))))
        cases.append({"name": name, "expected": expected, "actual": actual, "pass": actual == expected})

    data = validate(demo_bundle())
    check("完整材料及退回补交链", data, codes=[], events=4, duplicates=0, quarantined=0, supplement_hours=[28])
    check("参数有误且缺签字材料", validate(demo_bundle("needs-fix")),
          codes=["field_mismatch", "missing_document"], events=4, duplicates=0, quarantined=0,
          supplement_hours=[28])
    data["documents"].pop(1)
    check("只有历史版本", data, codes=["wrong_version"], events=4, duplicates=0, quarantined=0,
          supplement_hours=[28])

    data = validate(demo_bundle())
    data["documents"].append({**data["documents"][1], "text": "project: WL-042\nflow: 125 m³/h\n"})
    check("同版本出现不同内容", data, codes=["version_conflict"], events=4, duplicates=0, quarantined=0,
          supplement_hours=[28])

    data = validate(demo_bundle())
    data["events"].append({**data["events"][0], "occurred_at": "2026-11-03T00:00:00Z"})
    data["events"].append({**data["events"][1], "occurred_at": "2026-11-03T09:01:00+08:00"})
    data["events"].append({**data["events"][2], "event_id": "X01", "case_id": "OTHER"})
    check("重复、冲突与未关联事件", data, codes=[], events=3, duplicates=1, quarantined=3,
          supplement_hours=[])

    data = validate(demo_bundle())
    data["events"] = []
    check("缺少历史事件", data, codes=[], events=0, duplicates=0, quarantined=0, supplement_hours=[])
    return {"dataset": "synthetic", "passing": sum(case["pass"] for case in cases), "cases": cases}
