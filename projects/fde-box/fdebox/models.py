"""Optional local advisory adapter. It receives only the MVP's synthetic metrics."""

from collections import Counter
import http.client
import json
import re

from .domain import canonical

DEFAULT_OLLAMA_PORT = 11434
MODEL_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(:[A-Za-z0-9][A-Za-z0-9_.-]{0,39})?")
MIN_ACTION_LENGTH = 4
MAX_ACTION_LENGTH = 60
ADVICE_FORMAT = {
    "type": "object",
    "properties": {
        "actions": {
            "type": "array",
            "minItems": 2,
            "maxItems": 2,
            "items": {"type": "string", "minLength": MIN_ACTION_LENGTH, "maxLength": MAX_ACTION_LENGTH},
        },
    },
    "required": ["actions"],
    "additionalProperties": False,
}


def valid_model(name):
    return bool(MODEL_NAME.fullmatch(name) and "cloud" not in name.lower())


def parse_actions(text):
    if not isinstance(text, str):
        return None
    result = json.loads(text)
    if not isinstance(result, dict) or set(result) != {"actions"}:
        return None
    actions = result["actions"]
    if not isinstance(actions, list) or len(actions) != 2 or not all(isinstance(action, str) for action in actions):
        return None
    actions = [action.strip() for action in actions]
    if len(set(actions)) != 2 or any(
        not MIN_ACTION_LENGTH <= len(action) <= MAX_ACTION_LENGTH or len(action.splitlines()) != 1
        for action in actions
    ):
        return None
    output = "\n".join(f"{number}. {action}" for number, action in enumerate(actions, start=1))
    output.encode("utf-8")
    return output


def suggest(model, report, port=DEFAULT_OLLAMA_PORT):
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
        "think": False,
        "format": ADVICE_FORMAT,
        "prompt": "你是资料预检复核员。根据以下合成统计，用简体中文给出两条具体核对动作，每条不超过35字。请使用 actions JSON 数组输出，不要判断专业合规或声称已经交付。\n"
                  + canonical(facts).decode(),
        "options": {"temperature": 0, "num_predict": 220},
    }
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        connection.request("POST", "/api/generate", canonical(payload), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status == 200:
            data = json.loads(response.read(32 * 1024 + 1))
            if isinstance(data, dict):
                text = parse_actions(data.get("response"))
                if text:
                    return {"status": "available", "text": text}
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        pass
    finally:
        connection.close()
    return {"status": "unavailable"}
