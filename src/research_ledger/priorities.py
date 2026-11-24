"""Versioned member assessments, never automatic novelty certification."""

from pydantic import Field, StrictInt
from sqlalchemy import select, update

from .arxiv_query import QUERY_VERSION
from .counter_materials import MATERIAL_SCOPE_VERSION, comparison_material_scope
from .counter_obligations import COUNTER_COVERAGE_VERSION, counter_obligations, legacy_coverage_audit
from .db import Actor, Candidate, Comparison, DiscoveryJob, Document, Evidence, LedgerEvent, digest
from .experiment_revision import resource_assessment
from .local_query import QUERY_VERSION as LOCAL_QUERY_VERSION
from .local_query import legacy_query_audit
from .pilots import PILOT_CONTENT_VERSION
from .pilots import summary as pilot_summary
from .policy import INDEPENDENT_COMPARISON_VERSION, latest_comparisons, verify_quote
from .research_contract import EXPERIMENT_COMPLETENESS_VERSION, experiment_readiness, has_parameter_text
from .schemas import StrictModel
from .semantic_query import QUERY_VERSION as SEMANTIC_QUERY_VERSION
from .semantic_query import legacy_query_audit as legacy_semantic_query_audit


class Dimension(StrictModel):
    score: StrictInt | None = Field(default=None, ge=0, le=3)
    reason: str = Field(min_length=5, max_length=2000)
    evidence_ids: list[str] = Field(default_factory=list, max_length=12)


class PriorityInput(StrictModel):
    expected_candidate_version: int = Field(ge=1)
    expected_context: str = Field(min_length=64, max_length=64)
    value: Dimension
    novelty: Dimension
    feasibility: Dimension


def project_context(session, project_id):
    """Batch once per project rather than rebuilding full cards for every row."""
    events = list(
        session.scalars(
            select(LedgerEvent)
            .where(
                LedgerEvent.project_id == project_id,
                LedgerEvent.kind.in_(["priority_assessed", "pilot_recorded", "pilot_reviewed"]),
            )
            .order_by(LedgerEvent.created_at, LedgerEvent.id)
        )
    )
    jobs = list(
        session.scalars(
            select(DiscoveryJob)
            .where(DiscoveryJob.project_id == project_id)
            .order_by(DiscoveryJob.created_at, DiscoveryJob.id)
        )
    )
    comparisons = list(session.scalars(select(Comparison).where(Comparison.project_id == project_id)))
    authors = {
        a.id: a.name for a in session.scalars(select(Actor).where(Actor.id.in_({e.actor_id for e in events})))
    }
    return events, jobs, comparisons, authors


def view(candidate, context, pending=None):
    events, jobs, comparisons, authors = context
    relevant = [
        j
        for j in jobs
        if candidate.id in j.result.get("candidate_ids", [])
        or j.request.get("recheck_candidate_id") == candidate.id
    ]
    pairs = [c for c in comparisons if c.candidate_id == candidate.id]
    latest_pairs = {row.document_id: row for row in latest_comparisons(pairs)}
    superseded_human_review = any(
        row.review_status == "human_confirmed"
        and latest_pairs[row.document_id].review_status != "human_confirmed"
        for row in pairs
    )
    document_by_comparison = {c.id: c.document_id for c in pairs}
    material_scope_changed = any(
        comparison_material_scope(
            item,
            [
                document_by_comparison[cid]
                for cid in item.get("comparison_ids", [])
                if cid in document_by_comparison
            ],
        )["has_gap"]
        for job in relevant
        for item in job.result.get("opportunities", [])
        if item.get("candidate_id") == candidate.id
    )
    fingerprint = digest(
        {
            "counter_coverage_policy": COUNTER_COVERAGE_VERSION,
            **(
                {"independent_comparison_policy": INDEPENDENT_COMPARISON_VERSION}
                if superseded_human_review
                else {}
            ),
            **(
                {"pilot_content_policy": PILOT_CONTENT_VERSION}
                if any(
                    e.candidate_id == candidate.id and e.kind in {"pilot_recorded", "pilot_reviewed"}
                    for e in events
                )
                else {}
            ),
            **(
                {"experiment_completeness_policy": EXPERIMENT_COMPLETENESS_VERSION}
                if candidate.content.get("experiment_plan")
                else {}
            ),
            **({"counter_material_scope_policy": MATERIAL_SCOPE_VERSION} if material_scope_changed else {}),
            **(
                {"semantic_query_policy": SEMANTIC_QUERY_VERSION}
                if any(legacy_semantic_query_audit(a) for j in relevant for a in j.attempts)
                else {}
            ),
            **(
                {"source_query_policy": QUERY_VERSION}
                if any(
                    a.get("source") == "arxiv"
                    and a.get("details", {}).get("adapter_version") == "0.3"
                    and legacy_coverage_audit(a)
                    for j in relevant
                    for a in j.attempts
                )
                else {}
            ),
            **(
                {"local_query_policy": LOCAL_QUERY_VERSION}
                if any(legacy_query_audit(a) for j in relevant for a in j.attempts)
                else {}
            ),
            "version": candidate.version,
            "jobs": [(j.id, j.updated_at, j.status, digest(j.result), digest(j.attempts)) for j in relevant],
            "comparisons": sorted((c.id, c.review_status, digest(c.content)) for c in pairs),
        }
    )
    entries = [e for e in events if e.candidate_id == candidate.id and e.kind == "priority_assessed"]
    latest = max(entries, key=lambda e: e.payload["candidate_version"]) if entries else None
    rating = latest.payload if latest else None
    stale = bool(rating and rating["context"] != fingerprint)
    effective = {
        k: rating[k]["score"] if rating and not stale else None for k in ("value", "novelty", "feasibility")
    }
    novelty = (pending or {}).get("novelty", candidate.novelty)
    readiness = experiment_readiness(candidate.content)
    experiment_ready = (
        readiness["status"] == "ready_for_pilot_review"
        and has_parameter_text(candidate.content.get("hypothesis"))
        and has_parameter_text(candidate.content.get("minimum_experiment"))
    )
    resources = resource_assessment(candidate.content)
    blocked = []
    if candidate.lifecycle != "active":
        blocked.append("archived")
    if novelty == "contradicted" or effective["novelty"] == 0:
        blocked.append("prior_work_overlap")
    plan = candidate.content.get("experiment_plan") or {}
    if resources["status"] == "exceeds" or plan.get("resource_check") == "exceeds_constraints":
        blocked.append("resource_exceeded")
    if effective["feasibility"] == 0:
        blocked.append("feasibility_rejected")
    needs = []
    if stale:
        needs.append("assessment_stale")
    if any(v is None for v in effective.values()):
        needs.append("scores_unknown")
    if candidate.freshness == "stale":
        needs.append("new_evidence_pending")
    if not experiment_ready:
        needs.append("experiment_prerequisites")
    if any(effective[k] is not None and effective[k] < 2 for k in effective):
        needs.append("limited_evidence")
    latest_job = relevant[-1] if relevant else None
    item = (
        next(
            (o for o in latest_job.result.get("opportunities", []) if o["candidate_id"] == candidate.id), None
        )
        if latest_job
        else None
    )
    complete = bool(
        item
        and latest_job.status == "awaiting_review"
        and counter_obligations(
            latest_job, item, [c.document_id for c in pairs if c.id in item.get("comparison_ids", [])]
        )["all_operations_completed"]
    )
    if not complete:
        needs.append("countersearch_incomplete")
    compared_docs = {c.document_id for c in pairs if item and c.id in item.get("comparison_ids", [])}
    human_compared = bool(
        compared_docs
        and all(
            latest_pairs[did].review_status == "human_confirmed"
            for did in compared_docs
        )
    )
    return {
        "context": fingerprint,
        "assessment": (
            {
                **rating,
                "actor_id": latest.actor_id,
                "actor_name": authors.get(latest.actor_id, latest.actor_id),
                "created_at": latest.created_at,
            }
            if latest
            else None
        ),
        "stale": stale,
        "scores": effective,
        "bucket": "blocked" if blocked else "needs_review" if needs else "pilot_review",
        "reasons": blocked + needs,
        "countersearch_complete": complete,
        "human_comparisons_complete": human_compared,
        "experiment_ready": experiment_ready,
        "pilot_review_valid": pilot_summary(candidate, events)["eligible_for_f3"],
        "novelty_conflict": novelty == "contradicted",
        "scientific_validation": False,
    }


def assess(session, project_id, candidate_id, actor_id, data):
    from .services import DomainError, candidate_for, project_pending_assessments, require_member

    require_member(session, project_id, actor_id, write=True)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.created_by == actor_id:
        raise DomainError("independent_reviewer_required", 409)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    context = project_context(session, project_id)
    pending = project_pending_assessments(session, project_id).get(candidate_id)
    current = view(candidate, context, pending)
    if candidate.version != data.expected_candidate_version or current["context"] != data.expected_context:
        raise DomainError("priority_context_changed", 409)
    for dimension in (data.value, data.novelty, data.feasibility):
        if dimension.score is not None and not dimension.evidence_ids:
            raise DomainError("priority_evidence_required", 422)
        for eid in dimension.evidence_ids:
            evidence = session.get(Evidence, eid)
            doc = session.get(Document, evidence.document_id) if evidence else None
            if not (
                evidence
                and doc
                and evidence.project_id == project_id
                and doc.project_id == project_id
                and doc.content["kind"] in {"paper", "technical_report"}
                and evidence.parse_hash == doc.parse_hash
                and verify_quote(doc.text, evidence.start, evidence.end, evidence.quote)
            ):
                raise DomainError("priority_evidence_invalid", 422)
    if data.novelty.score is not None:
        if data.novelty.score > 0 and current["novelty_conflict"]:
            raise DomainError("priority_prior_art_conflict", 422)
        if data.novelty.score >= 2 and (
            not current["countersearch_complete"] or candidate.freshness == "stale"
        ):
            raise DomainError("priority_countersearch_incomplete", 422)
        if data.novelty.score == 3 and not current["human_comparisons_complete"]:
            raise DomainError("priority_independent_comparisons_required", 422)
    if data.feasibility.score is not None and data.feasibility.score >= 2 and not current["experiment_ready"]:
        raise DomainError("priority_experiment_not_ready", 422)
    if data.feasibility.score == 3 and not current["pilot_review_valid"]:
        raise DomainError("priority_pilot_record_required", 422)
    result = session.execute(
        update(Candidate)
        .where(Candidate.id == candidate_id, Candidate.version == data.expected_candidate_version)
        .values(version=Candidate.version + 1)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        session.rollback()
        raise DomainError("priority_context_changed", 409)
    session.refresh(candidate)
    payload = data.model_dump(exclude={"expected_candidate_version", "expected_context"})
    payload.update(
        candidate_version=candidate.version,
        context=view(candidate, context, pending)["context"],
        rubric_version="vnf-2",
        previous_event_id=None,
    )
    prior = [e for e in context[0] if e.candidate_id == candidate_id and e.kind == "priority_assessed"]
    if prior:
        payload["previous_event_id"] = max(prior, key=lambda e: e.payload["candidate_version"]).id
    session.add(
        LedgerEvent(
            project_id=project_id,
            candidate_id=candidate_id,
            actor_id=actor_id,
            kind="priority_assessed",
            payload=payload,
        )
    )
    session.commit()
    return view(candidate, project_context(session, project_id), pending)
