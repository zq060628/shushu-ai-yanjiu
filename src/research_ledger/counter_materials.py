"""Candidate-specific comparison bounds, independent of source search/reading bounds.

A comparison cap is not evidence that every material in the candidate-specific
representative shortlist was compared. Unknown selection lists remain unknown;
counts do not invent document identities. Later rounds can discharge deferrals.
"""

MATERIAL_SCOPE_VERSION = "counter-materials-1"


def _document_ids(value):
    if not isinstance(value, list):
        return set(), False
    known = {v for v in value if isinstance(v, str) and v and v.strip() == v}
    return known, all(
        isinstance(v, str) and v and v.strip() == v for v in value
    )


def comparison_material_scope(item, compared_document_ids):
    """Pure projection over saved selections and actual same-candidate comparisons."""
    compared, comparisons_valid = _document_ids(compared_document_ids)
    rounds = item.get("counter_rounds")
    records = rounds if isinstance(rounds, list) else []
    complete, any_recorded, pool, incomplete = bool(records), False, set(), []
    for index, record in enumerate(records):
        selection = record.get("material_selection") if isinstance(record, dict) else None
        if not isinstance(selection, dict):
            complete = False
            incomplete.append(index + 1)
            continue
        selected, selected_valid = _document_ids(selection.get("selected_document_ids"))
        deferred, deferred_valid = _document_ids(selection.get("unselected_document_ids"))
        pool.update(selected | deferred)
        any_recorded = True
        if not selected_valid or not deferred_valid or selected & deferred:
            complete = False
            incomplete.append(index + 1)
    unrecorded = compared - pool if any_recorded else set()
    complete = complete and comparisons_valid and not unrecorded
    pending = pool - compared
    return {
        "interpretation_version": MATERIAL_SCOPE_VERSION,
        "scope": "candidate-specific representative shortlist after grouping and ordering; not all retrieved versions or global literature",
        "recording_status": "recorded" if complete else "incomplete_record" if any_recorded else "not_recorded",
        "selection_scope_complete": bool(complete),
        "known_document_ids": sorted(pool | compared),
        "known_document_count": len(pool | compared),
        "compared_document_ids": sorted(compared),
        "compared_document_count": len(compared),
        "pending_document_ids": sorted(pending),
        "pending_document_count": len(pending),
        "total_document_count": len(pool) if complete else None,
        "completion_ratio": len(pool & compared) / len(pool) if complete and pool else None,
        "incomplete_selection_rounds": incomplete,
        "unrecorded_comparison_document_ids": sorted(unrecorded),
        "has_gap": not complete or bool(pending),
        "distinct_work_identity_certified": False,
    }
