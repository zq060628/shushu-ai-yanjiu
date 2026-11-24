"""Describe what the parser and model actually saw; never certify scientific absence."""

from .source_identity import identifier_audit


def reading_scope(document, windows=None):
    provenance = document.content.get("provenance", {})
    coverage = provenance.get("text_coverage", {})
    ranges = None
    provided = None
    if windows is not None:
        ranges = []
        for window in sorted(windows, key=lambda w: w["start"]):
            start, end = window["start"], window["end"]
            if not (0 <= start <= end <= len(document.text)):
                raise ValueError("invalid_reading_window")
            if ranges and start <= ranges[-1]["end"]:
                ranges[-1]["end"] = max(ranges[-1]["end"], end)
            else:
                ranges.append({"start": start, "end": end})
        provided = sum(w["end"] - w["start"] for w in ranges)
    return {
        "identity_check": identifier_audit(document.content, getattr(document, "external_id", None)),
        "text_kind": document.content.get("text_kind"),
        "parser_check": coverage.get("status", "not_recorded"),
        "text_extraction_incomplete": bool(
            provenance.get("text_extraction_incomplete") or provenance.get("text_truncated")
        ),
        "text_truncated": bool(provenance.get("text_truncated")),
        "page_count": coverage.get("page_count"),
        "pages_requiring_review": coverage.get("pages_requiring_review", []),
        "saved_characters": len(document.text),
        "saved_text_limit": provenance.get("text_limit"),
        "locations_truncated": bool(coverage.get("locations_truncated")),
        "provided_characters": provided,
        "unprovided_characters": len(document.text) - provided if provided is not None else None,
        "provided_text_complete": provided == len(document.text) if provided is not None else None,
        "source_window_ranges": ranges,
        "source_windows_supplied": windows is not None,
        "semantic_completeness_verified": False,
        "absence_claims_verified": False,
    }


def model_reading_has_gap(scope):
    """Known extraction gaps or absent/partial model-input audits stay incomplete."""
    return (
        not scope
        or scope.get("identity_check", {}).get("status") == "conflict"
        or scope.get("text_extraction_incomplete", False)
        or not scope.get("source_windows_supplied", False)
        or scope.get("provided_text_complete") is not True
        or (
            scope.get("reading_strategy") == "segmented-saved-text-1"
            and (
                scope.get("validated_text_complete") is not True
                or scope.get("reading_status") != "completed"
                or scope.get("input_outcome_uncertain", False)
                or scope.get("assessment_outcome_uncertain", False)
            )
        )
    )
