"""Replay an exported handoff against the exact original input bytes."""

from .domain import MAX_BYTES, Problem, analyze, canonical, decode, digest, shape, validate

MAX_HANDOFF_BYTES = 8 * MAX_BYTES


def verify(export, source):
    if len(export) > MAX_HANDOFF_BYTES or len(source) > MAX_BYTES:
        raise Problem("文件超出规格大小")
    envelope = decode(export)
    shape(envelope, "handoff sha256", "交付包")
    body = envelope["handoff"]
    shape(body, "schema revision_id input_sha256 report_sha256 imported_by imported_at "
                "export_prepared_at review report", "交付内容")
    if body["schema"] != 1 or envelope["sha256"] != digest(canonical(body)):
        raise Problem("交付文件指纹不一致")
    if body["input_sha256"] != digest(source):
        raise Problem("原始资料包指纹不一致")
    report = analyze(validate(source))
    if body["report"] != report or body["report_sha256"] != digest(canonical(report)):
        raise Problem("无法用当前规则引擎复现该报告")
    shape(body["review"], "decision actor note decided_at", "复核记录")
    if body["review"]["decision"] != "approve" or report["preflight"]["status"] != "ready":
        raise Problem("交付文件缺少通过状态")
    return report["case_id"]


def verify_files(export_path, source_path):
    with export_path.open("rb") as export, source_path.open("rb") as source:
        return verify(export.read(MAX_HANDOFF_BYTES + 1), source.read(MAX_BYTES + 1))
