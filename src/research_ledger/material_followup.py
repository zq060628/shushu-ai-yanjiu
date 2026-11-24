"""Explicit new comparisons from a frozen prior pending list; never replay a job."""

import hashlib
from typing import Literal

from pydantic import Field
from sqlalchemy import func, select

from .candidate_identity import candidate_identity
from .counter_materials import comparison_material_scope
from .db import CallAccount, Candidate, Comparison, DiscoveryJob, Document, digest
from .schemas import StrictModel
from .segmented_reading import segment_windows
from .services import DomainError
from .source_identity import identifier_audit

VERSION = "selected-materials-1"
TERMINAL = {"completed", "awaiting_review", "needs_attention", "cancelled"}


def _reject_uncertain_comparisons(session, project_id, candidate_id, document_ids, exclude_job_id=None):
    """Use the monetary index, then inspect only unsettled comparison receipts."""
    task_ids = set(
        session.scalars(
            select(CallAccount.task_id).where(
                CallAccount.project_id == project_id,
                CallAccount.task_kind == "discovery",
                CallAccount.active == 1,
                CallAccount.state.in_(["reserved", "unknown_outcome"]),
            )
        )
    )
    task_ids.discard(exclude_job_id)
    if not task_ids:
        return
    for request, calls in session.execute(
        select(DiscoveryJob.request, DiscoveryJob.calls).where(
            DiscoveryJob.project_id == project_id, DiscoveryJob.id.in_(task_ids)
        )
    ):
        for call in calls:
            if call.get("status") not in {"reserved", "unknown_outcome"}:
                continue
            stage = call.get("stage", "")
            attributed = call.get("reading_candidate_id")
            same = attributed == candidate_id or stage.startswith(
                ("compare:" + candidate_id, "read:" + candidate_id)
            )
            ambiguous = (
                attributed is None
                and request.get("recheck_candidate_id") == candidate_id
                and stage.startswith(("compare", "read:"))
            )
            if (same or ambiguous) and (
                call.get("document_id") is None or call["document_id"] in document_ids
            ):
                raise DomainError("comparison_material_has_unsettled_call", 409)


class PlannedMaterial(StrictModel):
    document_id: str
    title: str
    kind: Literal["paper", "technical_report"]
    text_kind: str
    text_hash: str
    parse_hash: str
    saved_characters: int = Field(ge=1)
    minimum_model_calls: int = Field(ge=1)
    prior_comparison_count: int = Field(ge=0)


class MaterialComparisonPlan(StrictModel):
    status: Literal["ready"] = "ready"
    source_job_id: str
    candidate_id: str
    candidate_version: int
    comparison_reading: Literal["focused", "segmented"]
    plan_fingerprint: str
    materials: list[PlannedMaterial]
    minimum_model_calls: int
    source_total: int
    source_pending: int
    external_requests: Literal[0] = 0
    reused_comparisons: Literal[0] = 0


def _source(session, project_id, candidate, source_id):
    source = session.get(DiscoveryJob, source_id, populate_existing=True)
    if source is None or source.project_id != project_id:
        raise DomainError("comparison_source_not_found", 404)
    if source.status not in TERMINAL:
        raise DomainError("comparison_source_still_running", 409)
    if any(c.get("status") in {"reserved", "unknown_outcome"} for c in source.calls):
        raise DomainError("comparison_source_has_unsettled_calls", 409)
    items = [i for i in source.result.get("opportunities", []) if i.get("candidate_id") == candidate.id]
    if len(items) != 1:
        raise DomainError("comparison_source_candidate_mismatch", 409)
    item = items[0]
    identity = candidate_identity(candidate.content)
    if identity is None or candidate_identity(item.get("candidate", {})) != identity:
        raise DomainError("comparison_source_candidate_changed", 409)
    return source, item


def freeze_selection(session, project_id, candidate, selection, reading):
    if candidate is None or candidate.project_id != project_id:
        raise DomainError("candidate_not_found", 404)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    if candidate.version != selection.expected_candidate_version:
        raise DomainError("candidate_version_conflict", 409)
    source, item = _source(session, project_id, candidate, selection.source_job_id)
    ids = set(item.get("comparison_ids", []))
    comparisons = list(
        session.execute(
            select(Comparison.id, Comparison.document_id).where(
                Comparison.id.in_(ids),
                Comparison.project_id == project_id,
                Comparison.candidate_id == candidate.id,
            )
        )
    )
    if len(comparisons) != len(ids):
        raise DomainError("comparison_source_records_incomplete", 409)
    scope = comparison_material_scope(item, [row.document_id for row in comparisons])
    if not scope["selection_scope_complete"]:
        raise DomainError("comparison_source_scope_incomplete", 409)
    if not set(selection.document_ids).issubset(scope["pending_document_ids"]):
        raise DomainError("comparison_material_not_pending", 409)
    _reject_uncertain_comparisons(session, project_id, candidate.id, selection.document_ids)
    rows = {
        d.id: d
        for d in session.scalars(
            select(Document).where(Document.project_id == project_id, Document.id.in_(selection.document_ids))
        )
    }
    if len(rows) != len(selection.document_ids):
        raise DomainError("comparison_material_not_found", 404)
    materials = []
    for did in selection.document_ids:
        doc = rows[did]
        if doc.content.get("kind") not in {"paper", "technical_report"} or not doc.text.strip():
            raise DomainError("comparison_material_not_scientific", 409)
        if identifier_audit(doc.content, doc.external_id)["status"] == "conflict":
            raise DomainError("comparison_material_identity_conflict", 409)
        if hashlib.sha256(doc.text.encode()).hexdigest() != doc.text_hash:
            raise DomainError("comparison_material_hash_mismatch", 409)
        materials.append(
            {
                "document_id": did,
                "title": doc.content["title"],
                "kind": doc.content["kind"],
                "text_kind": doc.content["text_kind"],
                "text_hash": doc.text_hash,
                "parse_hash": doc.parse_hash,
                "content_fingerprint": digest(doc.content),
                "saved_characters": len(doc.text),
                "minimum_model_calls": len(segment_windows(doc.text)) + 1 if reading == "segmented" else 1,
            }
        )
    snapshot = {
        "version": VERSION,
        "source_job_id": source.id,
        "source_item_fingerprint": digest(item),
        "source_request_fingerprint": digest(source.request),
        "candidate_id": candidate.id,
        "candidate_version": candidate.version,
        "candidate_identity_fingerprint": digest(candidate_identity(candidate.content)),
        "comparison_reading": reading,
        "materials": materials,
        "source_total": scope["total_document_count"],
        "source_pending": scope["pending_document_count"],
        "minimum_model_calls": sum(m["minimum_model_calls"] for m in materials),
    }
    snapshot["fingerprint"] = digest(snapshot)
    if selection.plan_fingerprint is not None and selection.plan_fingerprint != snapshot["fingerprint"]:
        raise DomainError("comparison_selection_plan_changed", 409)
    return snapshot


def comparison_plan(session, project_id, candidate, selection, reading):
    snapshot = freeze_selection(session, project_id, candidate, selection, reading)
    ids = [m["document_id"] for m in snapshot["materials"]]
    counts = dict(
        session.execute(
            select(Comparison.document_id, func.count())
            .where(
                Comparison.project_id == project_id,
                Comparison.candidate_id == candidate.id,
                Comparison.document_id.in_(ids),
            )
            .group_by(Comparison.document_id)
        ).all()
    )
    return MaterialComparisonPlan(
        source_job_id=snapshot["source_job_id"],
        candidate_id=candidate.id,
        candidate_version=candidate.version,
        comparison_reading=reading,
        plan_fingerprint=snapshot["fingerprint"],
        materials=[
            {k: v for k, v in m.items() if k != "content_fingerprint"}
            | {"prior_comparison_count": counts.get(m["document_id"], 0)}
            for m in snapshot["materials"]
        ],
        minimum_model_calls=snapshot["minimum_model_calls"],
        source_total=snapshot["source_total"],
        source_pending=snapshot["source_pending"],
    )


def validate_selection_snapshot(session, project_id, snapshot, *, load_bodies=False, exclude_job_id=None):
    if (
        not isinstance(snapshot, dict)
        or snapshot.get("version") != VERSION
        or snapshot.get("fingerprint") != digest({k: v for k, v in snapshot.items() if k != "fingerprint"})
    ):
        raise DomainError("comparison_selection_snapshot_invalid", 409)
    candidate = session.get(Candidate, snapshot["candidate_id"], populate_existing=True)
    if (
        candidate is None
        or candidate.project_id != project_id
        or candidate.lifecycle != "active"
        or candidate.version != snapshot["candidate_version"]
        or digest(candidate_identity(candidate.content)) != snapshot["candidate_identity_fingerprint"]
    ):
        raise DomainError("comparison_selection_candidate_changed", 409)
    source, item = _source(session, project_id, candidate, snapshot["source_job_id"])
    if (
        digest(item) != snapshot["source_item_fingerprint"]
        or digest(source.request) != snapshot["source_request_fingerprint"]
    ):
        raise DomainError("comparison_selection_source_changed", 409)
    ids = [m["document_id"] for m in snapshot["materials"]]
    _reject_uncertain_comparisons(session, project_id, candidate.id, ids, exclude_job_id)
    fields = (
        select(Document)
        if load_bodies
        else select(Document.id, Document.text_hash, Document.parse_hash, Document.content)
    )
    query = fields.where(Document.project_id == project_id, Document.id.in_(ids))
    rows = (
        list(session.scalars(query.execution_options(populate_existing=True)))
        if load_bodies
        else list(session.execute(query))
    )
    by_id = {r.id: r for r in rows}
    if len(by_id) != len(ids):
        raise DomainError("comparison_selection_material_changed", 409)
    for m in snapshot["materials"]:
        doc = by_id[m["document_id"]]
        if (
            doc.text_hash != m["text_hash"]
            or doc.parse_hash != m["parse_hash"]
            or digest(doc.content) != m["content_fingerprint"]
            or (load_bodies and hashlib.sha256(doc.text.encode()).hexdigest() != m["text_hash"])
        ):
            raise DomainError("comparison_selection_material_changed", 409)
    return [by_id[did] for did in ids] if load_bodies else None
