"""Conservative update notifications and explicit, versioned human decisions."""

from typing import Literal

from pydantic import Field
from sqlalchemy import select, update

from .db import Candidate, Comparison, Document, LedgerEvent
from .research_index import identifiers, tokens
from .schemas import StrictModel


class LedgerDecision(StrictModel):
    expected_version: int = Field(ge=1)
    action: Literal["acknowledge", "withdraw", "merge"]
    reason: str = Field(min_length=10, max_length=3000)
    reviewed_document_ids: list[str] = Field(default_factory=list, max_length=500)
    merge_target_id: str | None = None
    expected_merge_target_version: int | None = Field(default=None, ge=1)


def pending_documents(events):
    pending = set()
    for event in events:
        if event.kind == "new_evidence_review_needed":
            pending.add(event.payload["document_id"])
        elif event.kind == "ledger_decision_recorded":
            pending.difference_update(event.payload.get("reviewed_document_ids", []))
    return pending


def record_document_update(session, doc):
    if doc.content["kind"] not in {"paper", "technical_report"}:
        return
    doc_terms = set(tokens(doc.content["title"] + " " + doc.text))
    for candidate in session.scalars(
        select(Candidate).where(Candidate.project_id == doc.project_id, Candidate.lifecycle == "active")
    ):
        # Automatic trigger is deliberately weak evidence: it requests review only.
        candidate_terms = set(
            tokens(candidate.content["claim"] + " " + " ".join(candidate.content["facets"].values()))
        )
        overlap = sorted(candidate_terms & doc_terms)
        linked = list(
            session.scalars(
                select(Document)
                .join(Comparison, Comparison.document_id == Document.id)
                .where(
                    Comparison.project_id == doc.project_id,
                    Comparison.candidate_id == candidate.id,
                    Document.project_id == doc.project_id,
                )
            )
        )
        same_work = [d.id for d in linked if identifiers(d) & identifiers(doc)]
        if not same_work and len(overlap) < 3:
            continue
        before = candidate.version
        candidate.version += 1
        candidate.freshness = "stale"
        session.add(
            LedgerEvent(
                project_id=doc.project_id,
                candidate_id=candidate.id,
                actor_id="system:source-update",
                kind="new_evidence_review_needed",
                payload={
                    "document_id": doc.id,
                    "previous_related_documents": same_work,
                    "reason": "new_version_of_compared_work"
                    if same_work
                    else "lexical_overlap_requires_review",
                    "overlap_terms": overlap[:20],
                    "before_version": before,
                    "after_version": candidate.version,
                    "novelty_changed": False,
                    "scientific_relevance_confirmed": False,
                },
            )
        )


def decide(session, project_id, candidate_id, actor_id, value):
    from .services import DomainError, candidate_for, require_member

    require_member(session, project_id, actor_id, write=True)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.created_by == actor_id:
        raise DomainError("independent_reviewer_required", 409)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    events = list(
        session.scalars(
            select(LedgerEvent)
            .where(LedgerEvent.project_id == project_id, LedgerEvent.candidate_id == candidate_id)
            .order_by(LedgerEvent.created_at)
        )
    )
    pending = pending_documents(events)
    reviewed = set(value.reviewed_document_ids)
    if not reviewed.issubset(pending):
        raise DomainError("review_document_not_pending", 422)
    remaining = pending - reviewed
    if value.action == "acknowledge" and remaining:
        raise DomainError("unreviewed_new_documents_remain", 409)
    target = None
    target_version = None
    transferred = set()
    if value.action == "merge":
        if not value.merge_target_id or value.merge_target_id == candidate_id:
            raise DomainError("invalid_merge_target", 422)
        target = candidate_for(session, project_id, value.merge_target_id)
        if target.lifecycle != "active":
            raise DomainError("merge_target_not_active", 409)
        target_version = target.version
        if value.expected_merge_target_version != target_version:
            raise DomainError("merge_target_version_conflict", 409)
        target_events = list(
            session.scalars(
                select(LedgerEvent)
                .where(LedgerEvent.project_id == project_id, LedgerEvent.candidate_id == target.id)
                .order_by(LedgerEvent.created_at)
            )
        )
        known = pending_documents(target_events)
        known.update(
            e.payload["document_id"] for e in target_events if e.kind == "new_evidence_review_needed"
        )
        known.update(
            session.scalars(
                select(Comparison.document_id).where(
                    Comparison.project_id == project_id, Comparison.candidate_id == target.id
                )
            )
        )
        # Transfer review obligations, never scientific verdicts for another claim.
        source_docs = pending | set(
            session.scalars(
                select(Comparison.document_id).where(
                    Comparison.project_id == project_id, Comparison.candidate_id == candidate_id
                )
            )
        )
        source_docs.update(e.payload["document_id"] for e in events if e.kind == "new_evidence_review_needed")
        source_docs.update(e["document_id"] for e in candidate.content.get("experiment_access_evidence", []))
        transferred = source_docs - known
    elif value.merge_target_id:
        raise DomainError("unexpected_merge_target", 422)
    elif value.expected_merge_target_version is not None:
        raise DomainError("unexpected_merge_target", 422)
    before = {
        "version": candidate.version,
        "lifecycle": candidate.lifecycle,
        "freshness": candidate.freshness,
        "novelty": candidate.novelty,
    }
    after = {
        **before,
        "version": value.expected_version + 1,
        "lifecycle": {"acknowledge": "active", "withdraw": "withdrawn", "merge": "merged"}[value.action],
        "freshness": "stale" if remaining else "current",
    }
    changed = session.execute(
        update(Candidate)
        .where(Candidate.id == candidate_id, Candidate.version == value.expected_version)
        .values(**after)
    )
    if changed.rowcount != 1:
        session.rollback()
        raise DomainError("candidate_version_conflict", 409)
    if target:
        target_update = session.execute(
            update(Candidate)
            .where(
                Candidate.id == target.id,
                Candidate.version == target_version,
                Candidate.lifecycle == "active",
            )
            .values(version=target_version + 1, freshness="stale" if transferred else target.freshness)
        )
        if target_update.rowcount != 1:
            session.rollback()
            raise DomainError("merge_target_version_conflict", 409)
        session.add(
            LedgerEvent(
                project_id=project_id,
                candidate_id=target.id,
                actor_id=actor_id,
                kind="candidate_merged_in",
                payload={
                    "source_candidate_id": candidate_id,
                    "source_title": candidate.content["title"],
                    "source_version": after["version"],
                    "before_version": target_version,
                    "after_version": target_version + 1,
                    "reason": value.reason,
                    "transferred_document_ids": sorted(transferred),
                    "novelty_changed": False,
                },
            )
        )
        for document_id in sorted(transferred):
            session.add(
                LedgerEvent(
                    project_id=project_id,
                    candidate_id=target.id,
                    actor_id=actor_id,
                    kind="new_evidence_review_needed",
                    payload={
                        "document_id": document_id,
                        "reason": "candidate_merge_material",
                        "source_candidate_id": candidate_id,
                        "before_version": target_version,
                        "after_version": target_version + 1,
                        "novelty_changed": False,
                        "scientific_relevance_confirmed": False,
                    },
                )
            )
    event = LedgerEvent(
        project_id=project_id,
        candidate_id=candidate_id,
        actor_id=actor_id,
        kind="ledger_decision_recorded",
        payload={
            "action": value.action,
            "reason": value.reason,
            "before": before,
            "after": after,
            "reviewed_document_ids": sorted(reviewed),
            "merge_target_id": target.id if target else None,
            "merge_target_version": target_version,
            "merge_target_after_version": target_version + 1 if target else None,
            "transferred_document_ids": sorted(transferred),
            "novelty_changed": False,
        },
    )
    session.add(event)
    session.commit()
    return event
