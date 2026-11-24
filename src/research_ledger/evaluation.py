"""Frozen post-run human assessment. Role separation is not expert accreditation."""

from typing import Literal

from pydantic import Field, model_validator
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from .db import (
    Candidate,
    Comparison,
    DiscoveryJob,
    Document,
    EvaluationAdjudication,
    EvaluationBatch,
    EvaluationRating,
    Evidence,
    digest,
    uid,
)
from .research_index import locate_quote
from .schemas import CandidateInput, StrictModel
from .services import DomainError, require_member, row_dict

FACETS = ("task", "population_data", "setting", "core_mechanism", "constraints", "target_outcome")


class EvaluationCreate(StrictModel):
    name: str = Field(min_length=3, max_length=200)
    discovery_id: str
    reviewer_ids: list[str] = Field(min_length=2, max_length=5)
    purpose: Literal["research_review", "automated_workflow_test"] = "research_review"

    @model_validator(mode="after")
    def unique_reviewers(self):
        if len(set(self.reviewer_ids)) != len(self.reviewer_ids):
            raise ValueError("Reviewers must be distinct")
        return self


class RatingFacet(StrictModel):
    verdict: Literal["supported", "different", "unknown"]
    reasoning: str = Field(min_length=5, max_length=1800)
    quote: str = Field(default="", max_length=2500)


class RatingInput(StrictModel):
    facets: dict[str, RatingFacet]
    note: str = Field(default="", max_length=2000)

    @model_validator(mode="after")
    def six_facets(self):
        if set(self.facets) != set(FACETS):
            raise ValueError("Exactly six research facets required")
        return self


def get_batch(session, project_id, batch_id, actor_id, write=False):
    require_member(session, project_id, actor_id, write=write)
    batch = session.get(EvaluationBatch, batch_id)
    if batch is None or batch.project_id != project_id:
        raise DomainError("evaluation_not_found", 404)
    if digest(batch.snapshot) != batch.fingerprint:
        raise DomainError("evaluation_snapshot_integrity_failed", 409)
    return batch


def create_batch(
    session, project_id, actor_id, request, *, batch_id=None, idempotency_record=None, return_resource=False
):
    require_member(session, project_id, actor_id, owner=True)
    job = session.get(DiscoveryJob, request.discovery_id)
    if not job or job.project_id != project_id:
        raise DomainError("discovery_not_found", 404)
    if job.status in {"queued", "running"}:
        raise DomainError("evaluation_run_not_finished", 409)
    cases = []
    seen = set()
    for item in job.result.get("opportunities", []):
        candidate = session.get(Candidate, item["candidate_id"])
        if not candidate or candidate.project_id != project_id:
            raise DomainError("evaluation_invalid_candidate", 409)
        if actor_id in request.reviewer_ids or candidate.created_by in request.reviewer_ids:
            raise DomainError("evaluation_independent_reviewers_required", 409)
        for cid in item.get("comparison_ids", []):
            if cid in seen:
                raise DomainError("evaluation_duplicate_comparison", 409)
            seen.add(cid)
            comparison = session.get(Comparison, cid)
            if (
                not comparison
                or comparison.project_id != project_id
                or comparison.candidate_id != candidate.id
            ):
                raise DomainError("evaluation_invalid_comparison", 409)
            doc = session.get(Document, comparison.document_id)
            if not doc or doc.project_id != project_id:
                raise DomainError("evaluation_invalid_document", 409)
            evidence = []
            for eid in sorted(
                {
                    eid
                    for facet in comparison.content["facets"].values()
                    for eid in facet.get("evidence_ids", [])
                }
            ):
                ev = session.get(Evidence, eid)
                if (
                    not ev
                    or ev.project_id != project_id
                    or ev.document_id != doc.id
                    or ev.parse_hash != doc.parse_hash
                    or doc.text[ev.start : ev.end] != ev.quote
                ):
                    raise DomainError("evaluation_invalid_evidence", 409)
                evidence.append(row_dict(ev))
            cases.append(
                {
                    "id": uid(),
                    "candidate_id": candidate.id,
                    "candidate_author": candidate.created_by,
                    "candidate": {
                        k: v for k, v in item["candidate"].items() if k in CandidateInput.model_fields
                    },
                    "document": {
                        "id": doc.id,
                        "content": doc.content,
                        "text": doc.text,
                        "text_hash": doc.text_hash,
                        "parse_hash": doc.parse_hash,
                        "version": doc.version,
                    },
                    "machine_comparison": comparison.content,
                    "machine_evidence": evidence,
                    "comparison_id": comparison.id,
                }
            )
    if not cases or len(cases) > 24:
        raise DomainError("evaluation_requires_1_to_24_comparisons", 409)
    for reviewer in request.reviewer_ids:
        require_member(session, project_id, reviewer, write=True)
    snapshot = {
        "discovery_id": job.id,
        "reviewer_ids": request.reviewer_ids,
        "purpose": request.purpose,
        "cases": cases,
        "request": job.request,
        "model_calls": job.calls,
        "post_run_evaluation": True,
    }
    batch = EvaluationBatch(
        id=batch_id or uid(),
        project_id=project_id,
        created_by=actor_id,
        name=request.name,
        snapshot=snapshot,
        fingerprint=digest(snapshot),
    )
    from .idempotency import commit_record

    commit_record(session, idempotency_record)
    session.add(batch)
    session.commit()
    if return_resource:
        return batch
    return {"id": batch.id, "name": batch.name, "fingerprint": batch.fingerprint}


def ratings_for(session, batch):
    return list(session.scalars(select(EvaluationRating).where(EvaluationRating.batch_id == batch.id)))


def batch_view(session, batch, actor_id):
    writable = require_member(session, batch.project_id, actor_id).role != "viewer"
    ratings = ratings_for(session, batch)
    reviewers = batch.snapshot["reviewer_ids"]
    expected = len(reviewers) * len(batch.snapshot["cases"])
    complete = len(ratings) == expected
    cases, resolved, conflicts, matched, consensus_facets = [], 0, 0, 0, 0
    for case in batch.snapshot["cases"]:
        rows = [r for r in ratings if r.case_id == case["id"]]
        own = next((r for r in rows if r.actor_id == actor_id), None)
        output = {k: case[k] for k in ("id", "candidate", "document")}
        # Reviewer-facing responses never carry the machine output before all
        # assignments are submitted, even if this particular case is complete.
        output.update(
            submitted=own is not None,
            own_rating=own.content if own else None,
            can_rate=writable and actor_id in reviewers and own is None,
        )
        if complete:
            labels = [{k: r.content["facets"][k]["verdict"] for k in FACETS} for r in rows]
            agreed = {k: labels[0][k] for k in FACETS if len({label[k] for label in labels}) == 1}
            consensus_facets += len(agreed)
            conflict = len(agreed) != len(FACETS)
            conflicts += int(conflict)
            adjudication = session.get(EvaluationAdjudication, (batch.id, case["id"]))
            reference = (
                {k: v["verdict"] for k, v in adjudication.content["facets"].items()}
                if adjudication
                else agreed
                if not conflict
                else None
            )
            if reference:
                resolved += 1
                matched += int(
                    all(case["machine_comparison"]["facets"][k]["verdict"] == reference[k] for k in FACETS)
                )
            output.update(
                machine_comparison=case["machine_comparison"],
                machine_evidence=case.get("machine_evidence", []),
                ratings=[row_dict(r) for r in rows],
                conflicting=conflict,
                reference_labels=reference,
                adjudication=row_dict(adjudication) if adjudication else None,
                can_adjudicate=writable
                and conflict
                and adjudication is None
                and actor_id not in {*reviewers, batch.created_by, case["candidate_author"]},
            )
        cases.append(output)
    all_resolved = complete and resolved == len(cases)
    return {
        "id": batch.id,
        "name": batch.name,
        "fingerprint": batch.fingerprint,
        "created_at": batch.created_at,
        "purpose": batch.snapshot["purpose"],
        "ratings_received": len(ratings),
        "ratings_required": expected,
        "all_ratings_submitted": complete,
        "cases": cases,
        "frozen_snapshot": batch.snapshot if complete else None,
        "report": {
            "resolved_cases": resolved if complete else None,
            "conflicting_cases": conflicts if complete else None,
            "rater_consensus_facets": consensus_facets if complete else None,
            "total_facets": len(cases) * 6,
            "exact_case_matches": matched if all_resolved else None,
            "total_cases": len(cases),
            "exact_case_match_rate": matched / len(cases) if all_resolved else None,
            "independent_scientific_validation": False,
            "strict_blinding_guaranteed": False,
            "post_run_evaluation": True,
        },
    }


def submit_rating(session, project_id, batch_id, case_id, actor_id, request, adjudicate=False):
    batch = get_batch(session, project_id, batch_id, actor_id, write=True)
    case = next((c for c in batch.snapshot["cases"] if c["id"] == case_id), None)
    if not case:
        raise DomainError("evaluation_case_not_found", 404)
    if actor_id in {batch.created_by, case["candidate_author"]}:
        raise DomainError("evaluation_independent_reviewers_required", 409)
    if adjudicate:
        if actor_id in batch.snapshot["reviewer_ids"]:
            raise DomainError("evaluation_independent_adjudicator_required", 409)
        view = batch_view(session, batch, actor_id)
        target = next(c for c in view["cases"] if c["id"] == case_id)
        if not target.get("can_adjudicate"):
            raise DomainError("evaluation_adjudication_not_available", 409)
    elif actor_id not in batch.snapshot["reviewer_ids"]:
        raise DomainError("evaluation_not_assigned", 403)
    content = request.model_dump()
    for facet in content["facets"].values():
        quote = facet["quote"]
        if not quote and facet["verdict"] != "unknown":
            raise DomainError("evaluation_quote_required", 422)
        if quote:
            try:
                start, end, _ = locate_quote(case["document"]["text"], quote)
            except ValueError as e:
                raise DomainError("evaluation_quote_invalid", 422) from e
            facet.update(
                start=start,
                end=end,
                quote=case["document"]["text"][start:end],
                parse_hash=case["document"]["parse_hash"],
            )
    cls = EvaluationAdjudication if adjudicate else EvaluationRating
    session.add(cls(batch_id=batch_id, case_id=case_id, actor_id=actor_id, content=content))
    try:
        session.commit()
    except IntegrityError as e:
        session.rollback()
        raise DomainError("evaluation_already_submitted", 409) from e
    return {"recorded": True, "adjudication": adjudicate}
