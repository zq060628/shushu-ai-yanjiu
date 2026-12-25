"""Shared read-only coverage projection for workspace, cards, and research exports."""

from types import SimpleNamespace

from sqlalchemy import select

from .arxiv_query import QUERY_VERSION
from .counter_obligations import attempt_has_gap, counter_obligations
from .db import Comparison, digest
from .execution_contract import contract_status
from .local_query import QUERY_VERSION as LOCAL_QUERY_VERSION
from .local_query import legacy_query_audit
from .semantic_query import QUERY_VERSION as SEMANTIC_QUERY_VERSION
from .semantic_query import legacy_query_audit as legacy_semantic_query_audit


def discovery_records_view(session, project_id, records, *, include_reading_steps=True):
    """Batch source lookups without rewriting recorded runs or original assessments."""
    records = list(records)
    comparison_ids = {
        cid
        for record in records
        for item in record["result"].get("opportunities", [])
        for cid in item.get("comparison_ids", [])
    }
    # Coverage needs identifiers, not the large comparison body or ORM entities.
    # Retain query order and duplicate documents across distinct comparisons.
    comparisons_by_candidate = {}
    if comparison_ids:
        for cid, candidate_id, document_id in session.execute(
            select(Comparison.id, Comparison.candidate_id, Comparison.document_id).where(
                Comparison.project_id == project_id, Comparison.id.in_(comparison_ids)
            )
        ):
            comparisons_by_candidate.setdefault(candidate_id, []).append((cid, document_id))
    views = []
    for record in records:
        items = record["result"].get("opportunities", [])
        opportunities = []
        for item in items:
            projected = item
            if not include_reading_steps and isinstance(item.get("segmented_reading"), dict):
                projected = {
                    **item,
                    "segmented_reading": {
                        did: {
                            **{
                                key: value
                                for key, value in progress.items()
                                if key != "assessment_comparison"
                            },
                            "findings_included": False,
                            "completed_parts": [
                                {key: value for key, value in part.items() if key != "comparison"}
                                for part in progress.get("completed_parts", [])
                            ],
                        }
                        for did, progress in item["segmented_reading"].items()
                    },
                }
            item_comparisons = set(item.get("comparison_ids", []))
            opportunities.append(
                {
                    **projected,
                    "recorded_counter_obligations": item.get("counter_obligations"),
                    "counter_obligations": counter_obligations(
                        SimpleNamespace(attempts=record.get("attempts", []), result=record["result"]),
                        item,
                        [
                            document_id
                            for cid, document_id in comparisons_by_candidate.get(item["candidate_id"], [])
                            if cid in item_comparisons
                        ],
                    ),
                }
            )
        result = {
            **dict(record),
            **(
                {
                    "execution_contract_status": contract_status(record["result"]),
                    "execution_document_version_ids": list(
                        dict.fromkeys(record["result"].get("document_ids", []))
                    ),
                }
                if "id" in record
                else {}
            ),
            "scope_fingerprint": digest(record["result"]["scope"]) if record["result"].get("scope") else None,
        }
        result["result"] = {
            **{
                key: value
                for key, value in record["result"].items()
                if key not in {"execution_checkpoints", "synthesis_progress", "search_checkpoints"}
                and (include_reading_steps or key not in {"resume_history", "resume_document_bindings"})
            },
            **(
                {"resume_count": len(record["result"]["resume_history"])}
                if record["result"].get("resume_history")
                else {}
            ),
            "opportunities": opportunities,
        }
        attempts = record.get("attempts", [])
        old_arxiv = any(
            a.get("source") == "arxiv" and a.get("details", {}).get("adapter_version") == "0.3"
            for a in attempts
        )
        old_local = any(legacy_query_audit(a) for a in attempts)
        old_semantic = any(legacy_semantic_query_audit(a) for a in attempts)
        if old_arxiv or old_local or old_semantic:
            result["result"].update(
                recorded_coverage=record["result"].get("coverage"),
                **({"source_query_interpretation_version": QUERY_VERSION} if old_arxiv else {}),
                **({"local_query_interpretation_version": LOCAL_QUERY_VERSION} if old_local else {}),
                **({"semantic_query_interpretation_version": SEMANTIC_QUERY_VERSION} if old_semantic else {}),
                coverage={
                    "attempts": len(attempts),
                    "successful": sum(a["status"] == "succeeded" for a in attempts),
                    "with_gaps": sum(attempt_has_gap(a) for a in attempts),
                },
            )
        views.append(result)
    return views
