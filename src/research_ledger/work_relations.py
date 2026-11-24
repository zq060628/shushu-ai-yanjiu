"""Bibliographic decisions for explicit immutable pairs; never merge source evidence."""

import hashlib
import json
from typing import Literal

from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import aliased

from .db import Document, WorkRelation, digest
from .research_index import identifiers
from .schemas import StrictModel
from .services import DomainError, require_member, row_dict


class RelationInput(StrictModel):
    left_id: str
    right_id: str
    expected_revision: int = Field(ge=0)
    decision: Literal["same_work", "distinct_work", "unresolved"]
    reason: str = Field(min_length=10, max_length=3000)
    differences: str = Field(min_length=5, max_length=3000)


class RelationSourceIdentity(StrictModel):
    id: str
    title: str
    version: str
    text_hash: str
    parse_hash: str


class RelationRecord(StrictModel):
    id: str
    project_id: str
    left_id: str
    right_id: str
    revision: int = Field(ge=1)
    actor_id: str
    decision: str
    reason: str
    differences: str
    snapshot: dict[str, RelationSourceIdentity]
    fingerprint: str
    created_at: str
    sources_unchanged: bool
    scientific_equivalence_certified: Literal[False]


class RelationPair(StrictModel):
    schema_version: Literal["work-relation-pair-1"] = "work-relation-pair-1"
    left_id: str
    right_id: str
    current: RelationRecord | None


class RelationSummary(StrictModel):
    id: str
    project_id: str
    left_id: str
    right_id: str
    revision: int = Field(ge=1)
    actor_id: str
    decision: Literal["same_work", "distinct_work", "unresolved"]
    reason: str
    differences: str
    fingerprint: str
    created_at: str
    integrity: Literal["not_checked"] = "not_checked"
    scientific_equivalence_certified: Literal[False] = False


class RelationPage(StrictModel):
    schema_version: Literal["work-relation-page-1"] = "work-relation-page-1"
    project_id: str
    mode: Literal["current", "history"]
    revision: str
    offset: int
    limit: int
    total: int
    current_total: int
    history_total: int
    items: list[RelationSummary]


class RelationSourceSnapshot(StrictModel):
    id: str
    content: dict
    version: str
    text_hash: str
    parse_hash: str


class RelationFullRecord(RelationRecord):
    snapshot: dict[str, RelationSourceSnapshot]


class RelationDetail(StrictModel):
    schema_version: Literal["work-relation-detail-1"] = "work-relation-detail-1"
    record: RelationFullRecord


SUMMARY_FIELDS = (
    "id",
    "project_id",
    "left_id",
    "right_id",
    "revision",
    "actor_id",
    "decision",
    "reason",
    "differences",
    "fingerprint",
    "created_at",
)


def ledger_revision(session, project_id):
    """Stream compact decision metadata only; source validity is checked on detail."""
    checksum = hashlib.sha256()
    for row in session.execute(
        select(*(getattr(WorkRelation, key) for key in SUMMARY_FIELDS))
        .where(WorkRelation.project_id == project_id)
        .order_by(WorkRelation.id)
        .execution_options(yield_per=100)
    ):
        checksum.update(json.dumps(list(row), ensure_ascii=False, separators=(",", ":")).encode())
        checksum.update(b"\n")
    return checksum.hexdigest()


def latest_condition():
    newer = aliased(WorkRelation)
    return (
        ~select(newer.id)
        .where(
            newer.project_id == WorkRelation.project_id,
            newer.left_id == WorkRelation.left_id,
            newer.right_id == WorkRelation.right_id,
            newer.revision > WorkRelation.revision,
        )
        .exists()
    )


def relation_page(session, project_id, mode="current", offset=0, limit=20, revision=None):
    before = ledger_revision(session, project_id)
    if revision is not None and revision != before:
        raise DomainError("relation_page_changed", 409)
    scope = WorkRelation.project_id == project_id
    latest = latest_condition()
    history_total = session.scalar(select(func.count()).select_from(WorkRelation).where(scope))
    current_total = session.scalar(select(func.count()).select_from(WorkRelation).where(scope, latest))
    query = select(*(getattr(WorkRelation, key) for key in SUMMARY_FIELDS)).where(scope)
    if mode == "current":
        query = query.where(latest)
    rows = session.execute(
        query.order_by(WorkRelation.created_at.desc(), WorkRelation.id.desc()).offset(offset).limit(limit)
    ).mappings()
    items = [RelationSummary(**dict(row)) for row in rows]
    if ledger_revision(session, project_id) != before:
        raise DomainError("relation_page_changed", 409)
    return RelationPage(
        project_id=project_id,
        mode=mode,
        revision=before,
        offset=offset,
        limit=limit,
        total=current_total if mode == "current" else history_total,
        current_total=current_total,
        history_total=history_total,
        items=items,
    )


def relation_detail(session, project_id, record_id):
    record = session.get(WorkRelation, record_id)
    if not record or record.project_id != project_id:
        raise DomainError("relation_record_not_found", 404)
    return RelationDetail(record=view(session, record))


def pair_relation(session, project_id, left_id, right_id):
    """Read only this pair's latest decision; a missing record is not a decision."""
    left, right = sorted((left_id, right_id))
    if left == right:
        raise DomainError("relation_requires_distinct_versions", 422)
    docs = [session.get(Document, did) for did in (left, right)]
    if any(not doc or doc.project_id != project_id for doc in docs):
        raise DomainError("document_not_found", 404)
    if any(doc.content.get("kind") not in {"paper", "technical_report"} for doc in docs):
        raise DomainError("relation_requires_scientific_materials", 422)
    latest = session.scalar(
        select(WorkRelation)
        .where(
            WorkRelation.project_id == project_id,
            WorkRelation.left_id == left,
            WorkRelation.right_id == right,
        )
        .order_by(WorkRelation.revision.desc())
        .limit(1)
    )
    current = view(session, latest) if latest else None
    if current:
        # Verify the complete stored snapshot first; transport only the identities
        # needed for this pair's revision and lost-response confirmation.
        current["snapshot"] = {
            did: {
                "id": did,
                "title": str(source.get("content", {}).get("title", "")),
                **{key: source[key] for key in ("version", "text_hash", "parse_hash")},
            }
            for did, source in current["snapshot"].items()
        }
    return RelationPair(left_id=left, right_id=right, current=current)


def source_snapshot(doc):
    return {
        "id": doc.id,
        "content": doc.content,
        "parse_hash": doc.parse_hash,
        "text_hash": doc.text_hash,
        "version": doc.version,
    }


def records(session, project_id):
    return list(
        session.scalars(
            select(WorkRelation)
            .where(WorkRelation.project_id == project_id)
            .order_by(WorkRelation.created_at, WorkRelation.revision)
        )
    )


def record_payload(record):
    return {
        key: getattr(record, key)
        for key in (
            "project_id",
            "left_id",
            "right_id",
            "revision",
            "actor_id",
            "decision",
            "reason",
            "differences",
            "snapshot",
        )
    }


def view(session, record):
    valid = digest(record_payload(record)) == record.fingerprint
    for did in (record.left_id, record.right_id):
        doc = session.get(Document, did)
        valid = valid and bool(
            doc
            and doc.project_id == record.project_id
            and source_snapshot(doc) == record.snapshot.get(did)
            and digest(doc.text) == doc.text_hash
        )
    return {**row_dict(record), "sources_unchanged": bool(valid), "scientific_equivalence_certified": False}


def current_relations(session, project_id):
    latest = {}
    for record in records(session, project_id):
        key = (record.left_id, record.right_id)
        if key not in latest or record.revision > latest[key].revision:
            latest[key] = record
    return [view(session, r) for r in latest.values()]


def save_relation(session, project_id, actor_id, request):
    require_member(session, project_id, actor_id, write=True)
    left, right = sorted((request.left_id, request.right_id))
    if left == right:
        raise DomainError("relation_requires_distinct_versions", 422)
    docs = [session.get(Document, did) for did in (left, right)]
    if any(not d or d.project_id != project_id for d in docs):
        raise DomainError("document_not_found", 404)
    if any(d.content["kind"] not in {"paper", "technical_report"} for d in docs):
        raise DomainError("relation_requires_scientific_materials", 422)
    if request.decision == "distinct_work" and identifiers(docs[0]) & identifiers(docs[1]):
        raise DomainError("relation_conflicts_with_shared_identifier", 409)
    latest = session.scalar(
        select(WorkRelation)
        .where(
            WorkRelation.project_id == project_id,
            WorkRelation.left_id == left,
            WorkRelation.right_id == right,
        )
        .order_by(WorkRelation.revision.desc())
    )
    revision = latest.revision if latest else 0
    if revision != request.expected_revision:
        raise DomainError("relation_revision_conflict", 409)
    if latest and digest(record_payload(latest)) != latest.fingerprint:
        raise DomainError("relation_history_integrity_failed", 409)
    if any(digest(d.text) != d.text_hash for d in docs):
        raise DomainError("relation_source_integrity_failed", 409)
    snapshot = {d.id: source_snapshot(d) for d in docs}
    record = WorkRelation(
        project_id=project_id,
        left_id=left,
        right_id=right,
        revision=revision + 1,
        actor_id=actor_id,
        decision=request.decision,
        reason=request.reason,
        differences=request.differences,
        snapshot=snapshot,
    )
    record.fingerprint = digest(record_payload(record))
    session.add(record)
    try:
        session.commit()
    except IntegrityError as error:
        session.rollback()
        raise DomainError("relation_revision_conflict", 409) from error
    return view(session, record)
