"""Optional local advisory adapter. It receives only the MVP's synthetic metrics."""

from collections import Counter
import http.client
import json
import re

from .domain import canonical

MODEL_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(:[A-Za-z0-9][A-Za-z0-9_.-]{0,39})?")


def valid_model(name):
    return bool(MODEL_NAME.fullmatch(name) and "cloud" not in name.lower())


def suggest(model, report, port=11434):
    if not model:
        return {"status": "disabled"}
    if report["dataset"] != "synthetic":
        return {"status": "synthetic_only"}
    # Only engine-defined finding codes and numeric counts leave the application process.
    facts = {
        "observed_events": len(report["timeline"]["events"]),
        "quarantined_rows": len(report["timeline"]["quarantined"]),
        "findings": dict(Counter(issue["code"] for issue in report["preflight"]["findings"])),
    }
    payload = {
        "model": model,
        "stream": False,
        "prompt": "你在看合成预检统计。用简体中文给出两项建议核对的工作。不要判断专业合规或声称已经交付。\n"
                  + canonical(facts).decode(),
        "options": {"num_predict": 220},
    }
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        connection.request("POST", "/api/generate", canonical(payload), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status == 200:
            data = json.loads(response.read(32 * 1024 + 1))
            if isinstance(data, dict) and isinstance(data.get("response"), str) and data["response"].strip():
                text = data["response"][:1500]
                text.encode("utf-8")
                return {"status": "available", "text": text}
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        pass
    finally:
        connection.close()
    return {"status": "unavailable"}
