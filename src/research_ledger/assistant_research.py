"""Bounded, immutable assistant snapshots of the authoritative research read view."""

from sqlalchemy import select

from .db import Document, digest, now
from .discovery_read_views import discovery_records_view
from .services import row_dict

CONTEXT_LIMIT = 6
STATE_VERSION = "assistant-research-state-1"


def projected_job(session, job, candidate):
    if job is None:
        return None
    record = row_dict(job)
    # Only the selected candidate's countersearch enters the assistant packet.
    # Source coverage still uses the same full attempt ledger as the workbench.
    record["result"] = {
        **record["result"],
        "opportunities": [
            item for item in record["result"].get("opportunities", [])
            if candidate is not None and item.get("candidate_id") == candidate.id
        ],
    }
    return discovery_records_view(session, job.project_id, [record])[0]


def comparison_snapshot(session, project_id, item, provided_ids):
    coverage = item["counter_obligations"]
    pair = coverage["obligations"]["pairwise_comparison"]
    material = pair["material_scope"]
    pending = material["pending_document_ids"][:CONTEXT_LIMIT]
    documents = {
        d.id: d for d in session.scalars(select(Document).where(
            Document.project_id == project_id, Document.id.in_(pending)
        ))
    } if pending else {}
    materials = {k: v for k, v in material.items() if not isinstance(v, list)}
    materials.update(
        pending_documents=[{
            "id": did,
            "title": documents[did].content["title"][:280] if did in documents else None,
            "available_in_project": did in documents,
            "excerpt_provided": did in provided_ids,
        } for did in pending],
        pending_documents_omitted_count=len(material["pending_document_ids"]) - len(pending),
    )
    reading_ids = list(dict.fromkeys(pair["documents_with_reading_gaps"]))
    return {
        "all_operations_completed": coverage["all_operations_completed"],
        "novelty_certified": False,
        "interpretation_version": coverage["interpretation_version"],
        "material_scope_interpretation_version": coverage["material_scope_interpretation_version"],
        "obligations": {
            key: {k: value[k] for k in ("status", "attempt_count", "successful", "gap_count") if k in value}
            for key, value in coverage["obligations"].items()
        },
        "comparison_materials": materials,
        "model_reading": {
            "compared_document_count": material["compared_document_count"],
            "reading_gap_document_count": len(reading_ids),
            "reading_gaps": [{"document_id": did, "reason": pair["reading_gap_reasons"][did]}
                             for did in reading_ids[:CONTEXT_LIMIT]],
            "reading_gaps_omitted_count": max(0, len(reading_ids) - CONTEXT_LIMIT),
            "semantic_review": pair["semantic_review"],
            "scope_note": "Historical counter-comparison input coverage; the current assistant excerpts are listed separately. Neither certifies full-paper completeness or scientific understanding.",
        },
        "counter_stop_reason": item.get("counter_stop_reason"),
        "rounds_recorded": len(item["counter_rounds"]) if isinstance(item.get("counter_rounds"), list) else None,
    }


def research_state(session, project, job, candidate, data, projection, selection, inspected):
    items = projection["result"].get("opportunities", []) if projection else []
    associated = bool(job and candidate and (
        items or candidate.id in job.result.get("candidate_ids", [])
        or job.request.get("recheck_candidate_id") == candidate.id
    ))
    association = (
        "new_form" if data.form_step else
        "selected_job" if associated else
        "not_in_selected_job" if job and candidate else
        "candidate_only" if candidate else
        "job_only" if job else "project_only"
    )
    state = {
        "interpretation_version": STATE_VERSION,
        "association": association,
        "job": {
            "id": job.id, "status": job.status, "stage": job.stage, "error": job.error,
            "updated_at": job.updated_at,
            "coverage": projection["result"].get("coverage"),
            "candidate_count": len(set(job.result.get("candidate_ids", []))),
            "configured_limits": {key: job.request.get(key) for key in
                                  ("max_rounds", "max_comparisons", "max_model_calls", "max_usd")},
            "model_call_count": len(job.calls),
            "accounted_usd": job.reserved_usd,
        } if job else None,
        "candidate": {
            "id": candidate.id, "version": candidate.version,
            "novelty": candidate.novelty, "review_status": candidate.review_status,
            "freshness": candidate.freshness, "lifecycle": candidate.lifecycle,
        } if candidate else None,
        "countersearch": comparison_snapshot(session, project.id, items[0], set(selection["provided_document_ids"]))
                         if associated and items else None,
        "source_selection": selection,
        "scientific_effectiveness_certified": False,
    }
    # The timestamp is a display label, not part of identity. Identical current
    # facts may reuse recent dialogue; changed research/evidence may not.
    fingerprint = digest({
        "project_id": project.id, "project_name": project.name,
        "form_step": data.form_step, "state": state,
        "job_input": digest(job.request) if job else None,
        "job_result": digest(job.result) if job else None,
        "job_attempts": digest(job.attempts) if job else None,
        "candidate_content": digest(candidate.content) if candidate else None,
        "inspected_sources": [(d.id, d.text_hash, digest(d.content)) for d in inspected],
    })
    return {**state, "fingerprint": fingerprint, "captured_at": now()}
