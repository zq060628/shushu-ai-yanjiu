"""Bounded, checkpointed source reading. Text coverage is not scientific validation."""

import copy
import hashlib
import json

from .db import digest
from .document_coverage import reading_scope
from .model import ModelComparison, model_request, validate_model_comparison

READING_VERSION = "segmented-saved-text-1"
SEGMENT_CHARACTERS = 18000
SEGMENT_OVERLAP = 300


class ReadingAdmissionError(Exception):
    def __init__(self, required, available):
        super().__init__("segmented_reading_call_budget_insufficient")
        self.required = required
        self.available = available


def observed_reading_scope(document, candidate_id, calls, validated_scope):
    """Keep confirmed input, uncertain transport and validated findings separate."""
    own = [
        call
        for call in calls
        if call.get("document_id") == document.id
        and call.get("reading_candidate_id") == candidate_id
        and call.get("reading_source_text_hash") == document.text_hash
        and call.get("reading_source_parse_hash") == document.parse_hash
    ]
    parts = [call for call in own if str(call.get("reading_phase", "")).startswith("part:")]
    final = [call for call in own if call.get("reading_phase") == "assessment"]
    confirmed = [
        window
        for call in parts
        if call["status"] == "succeeded"
        for window in call.get("document_reading_scope", {}).get("source_window_ranges", [])
    ]
    uncertain = [call["attempt_id"] for call in parts if call["status"] in {"reserved", "unknown_outcome"}]
    return {
        **validated_scope,
        **reading_scope(document, confirmed),
        "coverage_basis": "confirmed_call_inputs",
        "input_outcome_uncertain": bool(uncertain),
        "unknown_input_attempt_ids": uncertain,
        "assessment_attempt_ids": [call["attempt_id"] for call in final],
        "assessment_outcome_uncertain": any(
            call["status"] in {"reserved", "unknown_outcome"} for call in final
        ),
    }


def segment_windows(text):
    if not text.strip():
        raise ValueError("segmented_reading_empty_source")
    result, start = [], 0
    while start < len(text):
        end = min(start + SEGMENT_CHARACTERS, len(text))
        if end < len(text):
            boundary = text.rfind("\n", max(start, end - 2000), end)
            if boundary > start + SEGMENT_OVERLAP:
                end = boundary + 1
        result.append({"start": start, "end": end, "text": text[start:end]})
        if end == len(text):
            break
        start = end - SEGMENT_OVERLAP
    return result


def assessment_input(settings, candidate, document, protocol, completed, cited=None):
    passages = {}
    if cited and all(cited[k] == getattr(document, k) for k in ("version", "text_hash", "parse_hash")):
        for start, end in cited["ranges"]:
            if not 0 <= start < end <= len(document.text):
                raise ValueError("invalid_reading_window")
            passages[start, end] = document.text[start:end]
    parsed_parts = []
    for part in completed:
        parsed = ModelComparison.model_validate(part["comparison"])
        validate_model_comparison(parsed, document, [part["source_window"]])
        parsed_parts.append((part, parsed))
        for evidence in parsed.evidence:
            passages[(evidence.start, evidence.end)] = evidence.quote
    windows = [{"start": start, "end": end, "text": text} for (start, end), text in sorted(passages.items())]
    body, _ = model_request(settings, candidate, document, protocol, windows=windows)
    packet = json.loads(body["messages"][1]["content"])
    catalog_ids = {
        (entry["start"], entry["end"]): entry["segment_id"] for entry in packet["evidence_catalog"]
    }
    findings = []
    for part, parsed in parsed_parts:
        evidence = {f"e{i}": catalog_ids[(entry.start, entry.end)] for i, entry in enumerate(parsed.evidence)}
        findings.append(
            {
                "part": part["index"],
                "source_window": part["source_window"],
                "facets": {
                    key: {
                        "verdict": facet["verdict"],
                        "reasoning": facet["reasoning"],
                        "segment_ids": [evidence[eid] for eid in facet["evidence_ids"]],
                    }
                    for key, facet in parsed.facets.model_dump().items()
                },
                "rationale": parsed.rationale,
            }
        )
    packet["segmented_source_findings"] = findings
    packet["reading_strategy"] = READING_VERSION
    packet["assessment_input_scope"] = "validated_cited_passages_and_part_observations"
    return packet


def compare_segmented(
    document, candidate, settings, protocol, invoke, checkpoint, *, available_calls, resume_progress=None,
    cited=None,
):
    """Invoke each chunk and one joint assessment; no retries, budgets or transport here.

    The caller owns serialized reservations, cancellation, unknown outcomes and
    candidate locks. Checkpoints are written only after exact source validation.
    """
    if document.content.get("kind") not in {"paper", "technical_report"}:
        raise ValueError("segmented_reading_requires_scientific_source")
    actual_hash = hashlib.sha256(document.text.encode()).hexdigest()
    if document.text_hash != actual_hash:
        raise ValueError("segmented_reading_source_hash_mismatch")
    windows = segment_windows(document.text)
    progress = {
        "version": READING_VERSION,
        "status": "planned",
        "document_id": document.id,
        "source_text_hash": actual_hash,
        "source_parse_hash": document.parse_hash,
        "candidate_fingerprint": digest(candidate),
        "required_model_calls": len(windows) + 1,
        "available_model_calls_at_admission": available_calls,
        "planned_parts": [{"index": i, "start": w["start"], "end": w["end"]} for i, w in enumerate(windows)],
        "completed_parts": [],
        "assessment_attempt_id": None,
        "automatic_cross_task_resume": False,
        "scientifically_validated": False,
    }
    completed_windows = []
    if resume_progress is not None:
        old = copy.deepcopy(resume_progress)
        for key in (
            "version",
            "document_id",
            "source_text_hash",
            "source_parse_hash",
            "candidate_fingerprint",
            "planned_parts",
        ):
            if old.get(key) != progress[key]:
                raise ValueError("resume_segmented_binding_changed")
        parts = old.get("completed_parts", [])
        if [part["index"] for part in parts] != list(range(len(parts))) or len(parts) > len(windows):
            raise ValueError("resume_segmented_checkpoint_invalid")
        for part, window in zip(parts, windows, strict=False):
            if part["source_window"] != {"start": window["start"], "end": window["end"]}:
                raise ValueError("resume_segmented_checkpoint_invalid")
            parsed_part = ModelComparison.model_validate(part["comparison"])
            validate_model_comparison(parsed_part, document, [window])
            completed_windows.append(window)
        progress.update(old)
        progress["available_model_calls_at_admission"] = available_calls
        progress["required_model_calls"] = (
            len(windows) - len(parts) + (0 if old.get("assessment_comparison") else 1)
        )
        progress["explicit_same_task_resume"] = True

    def persist():
        scope = {
            **reading_scope(document, completed_windows),
            "reading_strategy": READING_VERSION,
            "planned_part_count": len(windows),
            "validated_part_count": len(progress["completed_parts"]),
            "reading_status": progress["status"],
            "reading_attempt_ids": [part["attempt_id"] for part in progress["completed_parts"]],
            "assessment_attempt_id": progress["assessment_attempt_id"],
            "assessment_input_scope": progress.get("assessment_input_scope"),
        }
        scope["coverage_basis"] = "validated_part_inputs"
        scope["validated_characters"] = scope["provided_characters"]
        scope["validated_text_complete"] = scope["provided_text_complete"]
        checkpoint(copy.deepcopy(progress), scope)

    if available_calls is not None and progress["required_model_calls"] > available_calls:
        progress["status"] = "not_started_budget"
        persist()
        raise ReadingAdmissionError(progress["required_model_calls"], available_calls)
    persist()
    try:
        for index, window in enumerate(windows):
            if index < len(progress["completed_parts"]):
                continue
            progress["status"] = "reading"
            progress["current_part"] = index
            persist()
            body, _ = model_request(settings, candidate, document, protocol, windows=[window])
            packet = json.loads(body["messages"][1]["content"])
            packet["reading_strategy"] = READING_VERSION
            packet["reading_part"] = {"index": index, "count": len(windows)}
            output, attempt_id = invoke(packet, "part:" + str(index))
            parsed = output.bind(packet["evidence_catalog"])
            corrections = validate_model_comparison(parsed, document, packet["source_windows"])
            progress["completed_parts"].append(
                {
                    "index": index,
                    "source_window": {"start": window["start"], "end": window["end"]},
                    "attempt_id": attempt_id,
                    "comparison": parsed.model_dump(),
                    "source_span_corrections": corrections,
                }
            )
            completed_windows.append(window)
            persist()
        progress["status"] = "awaiting_assessment"
        persist()
        packet = assessment_input(settings, candidate, document, protocol, progress["completed_parts"], cited)
        if progress.get("assessment_comparison"):
            parsed = ModelComparison.model_validate(progress["assessment_comparison"])
            validate_model_comparison(parsed, document, packet["source_windows"])
            return parsed, packet
        output, attempt_id = invoke(packet, "assessment")
        parsed = output.bind(packet["evidence_catalog"])
        validate_model_comparison(parsed, document, packet["source_windows"])
        progress["status"] = "assessment_validated"
        progress["assessment_attempt_id"] = attempt_id
        progress["assessment_input_scope"] = packet["assessment_input_scope"]
        progress["assessment_reading_scope"] = packet["document_reading_scope"]
        progress["assessment_comparison"] = parsed.model_dump()
        persist()
        return parsed, packet
    except Exception as error:
        progress["status"] = "stopped"
        progress["error_type"] = type(error).__name__
        persist()
        raise
