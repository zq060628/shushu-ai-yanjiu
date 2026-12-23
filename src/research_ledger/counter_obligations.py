"""Per-candidate coverage ledger. Completed means only the recorded bounded operation."""

from .arxiv_query import QUERY_VERSION
from .counter_materials import MATERIAL_SCOPE_VERSION, comparison_material_scope
from .document_coverage import model_reading_has_gap
from .local_query import QUERY_VERSION as LOCAL_QUERY_VERSION
from .local_query import legacy_query_audit
from .semantic_query import QUERY_VERSION as SEMANTIC_QUERY_VERSION
from .semantic_query import legacy_query_audit as legacy_semantic_query_audit

COUNTER_COVERAGE_VERSION = "model-reading-windows-v1"


def legacy_coverage_audit(attempt):
    """Older affected adapters did not retain enough metadata to prove coverage."""
    version = attempt.get("details", {}).get("adapter_version")
    return (
        (attempt.get("source") in {"arxiv", "web", "github_issues"} and version == "0.2")
        or (attempt.get("source") == "github" and version == "0.1")
        # 0.3 flattened Boolean expressions and phrases into a conjunction.
        # Original attempts stay immutable; their coverage cannot be certified.
        or (attempt.get("source") == "arxiv" and version == "0.3")
        or legacy_query_audit(attempt)
        or legacy_semantic_query_audit(attempt)
    )


def attempt_has_gap(attempt):
    details = attempt.get("details", {})
    unfetched = details.get("truncated") and details.get("pagination_followed_by_attempt_index") is None
    return (
        attempt["status"] != "succeeded"
        or legacy_coverage_audit(attempt)
        or bool(unfetched)
        or any(
            attempt.get("details", {}).get(key)
            for key in (
                "pagination_error",
                "pagination_unknown",
                "source_incomplete",
                "missing_abstract_count",
                "unknown_date_count",
                "undated_documents",
                "invalid_edge_count",
                "text_truncated",
                "text_extraction_incomplete",
            )
        )
    )


def summarize(attempts):
    successful = [a for a in attempts if a["status"] == "succeeded"]
    gaps = [a for a in attempts if attempt_has_gap(a)]
    return {
        "status": "not_performed"
        if not attempts
        else "failed"
        if not successful
        else "partial"
        if gaps
        else "completed_bounded",
        "attempt_count": len(attempts),
        "successful": len(successful),
        "gap_count": len(gaps),
        "document_ids": sorted({d for a in attempts for d in a.get("document_ids", [])}),
    }


def candidate_attempts(job, candidate_id):
    """Resolve explicit reuse links; unrelated discovery hits never count as countersearch."""
    stage = "counter:" + candidate_id
    actual = [a for a in job.attempts if a.get("stage") == stage]
    reused = {}
    for ref in job.result.get("search_reuse", []):
        if ref["stage"] != stage:
            continue
        index = ref["attempt_index"]
        source = job.attempts[index]
        if source.get("search_key") == ref["search_key"] and source["stage"] != stage:
            reused[index] = source
    return [*actual, *reused.values()], list(reused)


def counter_obligations(job, item, compared_document_ids):
    attempts, reused = candidate_attempts(job, item["candidate_id"])
    obligations = {
        "targeted_prior_art": summarize(
            [a for a in attempts if a["source"] in {"local", "openalex", "arxiv", "semantic_scholar", "web"}]
        ),
        "backward_references": summarize(
            [a for a in attempts if a["source"] == "citation_chain" and a.get("direction") == "references"]
        ),
        "forward_citations": summarize(
            [a for a in attempts if a["source"] == "citation_chain" and a.get("direction") == "citations"]
        ),
        "implementation_leads": summarize(
            [a for a in attempts if a["source"] in {"github", "github_issues", "github_detail"}]
        ),
    }
    reading_gaps = [
        did
        for did in compared_document_ids
        if model_reading_has_gap(item.get("source_reading_scopes", {}).get(did))
    ]
    material_scope = comparison_material_scope(item, compared_document_ids)
    obligations["pairwise_comparison"] = {
        "status": (
            "completed_bounded"
            if item.get("counter_status") == "review_required" and not reading_gaps and not material_scope["has_gap"]
            else "partial"
        )
        if compared_document_ids
        else "not_performed",
        "compared_document_ids": list(compared_document_ids),
        "material_scope": material_scope,
        "semantic_review": "pending",
        "documents_with_reading_gaps": reading_gaps,
        "reading_gap_reasons": {
            did: (
                "source_identity_conflict"
                if item.get("source_reading_scopes", {}).get(did, {}).get("identity_check", {}).get("status")
                == "conflict"
                else "input_scope_not_recorded"
                if not item.get("source_reading_scopes", {}).get(did, {}).get("source_windows_supplied")
                else "extraction_incomplete"
                if item["source_reading_scopes"][did].get("text_extraction_incomplete")
                else "saved_text_partially_provided"
            )
            for did in reading_gaps
        },
    }
    return {
        "obligations": obligations,
        "reused_attempt_indices": reused,
        "all_operations_completed": all(o["status"] == "completed_bounded" for o in obligations.values()),
        "novelty_certified": False,
        "interpretation_version": COUNTER_COVERAGE_VERSION,
        "material_scope_interpretation_version": MATERIAL_SCOPE_VERSION,
        **(
            {"semantic_query_interpretation_version": SEMANTIC_QUERY_VERSION}
            if any(a.get("source") == "semantic_scholar" for a in attempts)
            else {}
        ),
        **(
            {"source_query_interpretation_version": QUERY_VERSION}
            if any(a.get("source") == "arxiv" for a in attempts)
            else {}
        ),
        **(
            {"local_query_interpretation_version": LOCAL_QUERY_VERSION}
            if any(
                a.get("source") == "local"
                and (legacy_query_audit(a) or a.get("details", {}).get("compiled_query"))
                for a in attempts
            )
            else {}
        ),
        "note": "Candidate-specific searches include explicitly linked identical requests. Reuse is not another physical request.",
    }
