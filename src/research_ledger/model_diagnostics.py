"""Bounded message-only diagnostics; never store provider headers or error bodies."""

import hashlib
import json

TEXT_LIMIT = 64_000


def response_diagnostic(payload, schema_name, *, secret):
    choices = payload.get("choices") if isinstance(payload, dict) else None
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {}
    message = choice.get("message")
    answer = message.get("content") if isinstance(message, dict) else None
    finish = choice.get("finish_reason")
    record = {
        "version": 1,
        "schema": schema_name,
        "validation": "received",
        "finish_reason": finish
        if finish in ("stop", "length", "content_filter", "tool_calls")
        else "unknown",
        "content_type": "text" if isinstance(answer, str) else "missing_or_non_text",
        "text_limit": TEXT_LIMIT,
        "is_scientific_evidence": False,
    }
    if isinstance(answer, str):
        safe = answer.replace(secret, "[REDACTED_MODEL_KEY]") if secret else answer
        truncated = len(safe) > TEXT_LIMIT
        record.update(
            original_sha256=hashlib.sha256(answer.encode("utf-8")).hexdigest(),
            original_characters=len(answer),
            redacted=safe != answer,
            truncated=truncated,
            # Keep both ends: a missing final delimiter can be at the end of a long response.
            text=safe if not truncated else safe[: TEXT_LIMIT // 2],
            text_tail=safe[-TEXT_LIMIT // 2 :] if truncated else "",
            omitted_characters=max(0, len(safe) - TEXT_LIMIT),
        )
        try:
            json.loads(answer)
        except json.JSONDecodeError as error:
            record["json_error"] = {
                "line": error.lineno,
                "column": error.colno,
                "character": error.pos,
                "message": error.msg,
                "positions_refer_to": "original_response_before_redaction",
            }
    return record
