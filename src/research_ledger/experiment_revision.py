"""Human-authored experiment revisions, with auditable estimated resource checks."""

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import update

from .dataset_lookup import DatasetSourceSelection, selected_source_evidence
from .db import Candidate, Document, LedgerEvent
from .experiment_review import invalidate_design_check
from .research_contract import ExperimentPlan, has_parameter_text


class ResourceQuantity(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    required: float | None = Field(default=None, ge=0, le=1e12)
    available: float | None = Field(default=None, ge=0, le=1e12)


class ResourceBudget(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    ram_gib: ResourceQuantity = Field(default_factory=ResourceQuantity)
    gpu_memory_gib: ResourceQuantity = Field(default_factory=ResourceQuantity)
    disk_gib: ResourceQuantity = Field(default_factory=ResourceQuantity)
    runtime_hours: ResourceQuantity = Field(default_factory=ResourceQuantity)
    cost_usd: ResourceQuantity = Field(default_factory=ResourceQuantity)
    estimate_basis: str = Field(default="", max_length=2000)
    availability_basis: str = Field(default="", max_length=2000)


RESOURCE_DIMENSIONS = ("ram_gib", "gpu_memory_gib", "disk_gib", "runtime_hours", "cost_usd")


def resource_assessment(content):
    recorded = content.get("experiment_resources") or {}
    budget = ResourceBudget.model_validate(recorded.get("budget") or {})
    rows = []
    for name in RESOURCE_DIMENSIONS:
        q = getattr(budget, name)
        status = (
            "unknown"
            if q.required is None or q.available is None
            else "exceeds"
            if q.required > q.available
            else "within_estimate"
        )
        rows.append({"dimension": name, **q.model_dump(), "status": status})
    incomplete = not (
        recorded.get("actor_id")
        and has_parameter_text(budget.estimate_basis)
        and has_parameter_text(budget.availability_basis)
    ) or any(r["status"] == "unknown" for r in rows)
    cap = (content.get("experiment_plan") or {}).get("max_runtime_hours")
    runtime = budget.runtime_hours.required
    cap_exceeded = cap is not None and runtime is not None and runtime > cap
    exceeded = cap_exceeded or any(r["status"] == "exceeds" for r in rows)
    return {
        "status": "exceeds" if exceeded else "unknown" if incomplete else "within_estimate",
        "rows": rows,
        "runtime_cap_exceeded": cap_exceeded,
        "estimate_basis": budget.estimate_basis,
        "availability_basis": budget.availability_basis,
        "recorded_by": recorded.get("actor_id"),
        "measured_or_independently_verified": False,
    }


class ExperimentRevision(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    expected_version: int = Field(ge=1)
    reason: str = Field(min_length=5, max_length=2000)
    hypothesis: str = Field(max_length=3000)
    minimum_experiment: str = Field(max_length=3000)
    experiment_plan: ExperimentPlan
    resources: ResourceBudget
    dataset_source_selections: list[DatasetSourceSelection] = Field(default_factory=list, max_length=4)


def revise_experiment(session, project_id, candidate_id, actor_id, revision):
    from .services import DomainError, candidate_for, require_member

    require_member(session, project_id, actor_id, write=True)
    candidate = candidate_for(session, project_id, candidate_id)
    if candidate.lifecycle != "active":
        raise DomainError("candidate_not_active", 409)
    access_evidence = []
    for dataset in revision.experiment_plan.datasets:
        if dataset.access != "verified_in_sources":
            continue
        doc = session.get(Document, dataset.access_document_id)
        if (
            doc is None
            or doc.project_id != project_id
            or doc.content.get("kind") not in {"paper", "technical_report"}
            or not dataset.access_quote.strip()
            or dataset.access_quote not in doc.text
        ):
            raise DomainError("dataset_access_evidence_invalid", 422)
        start = doc.text.index(dataset.access_quote)
        access_evidence.append(
            {
                "dataset": dataset.name,
                "document_id": doc.id,
                "parse_hash": doc.parse_hash,
                "quote": dataset.access_quote,
                "start": start,
                "end": start + len(dataset.access_quote),
                "semantic_access_verified": False,
            }
        )
    before = candidate.content
    source_evidence = selected_source_evidence(
        session, project_id, revision.experiment_plan, revision.dataset_source_selections,
        before.get("experiment_source_evidence", []),
    )
    after = {
        **before,
        "hypothesis": revision.hypothesis,
        "minimum_experiment": revision.minimum_experiment,
        "experiment_plan": revision.experiment_plan.model_dump(mode="json"),
        "experiment_access_evidence": access_evidence,
        "experiment_source_evidence": source_evidence,
        "experiment_resources": {
            "budget": revision.resources.model_dump(mode="json"),
            "actor_id": actor_id,
            "candidate_version": revision.expected_version + 1,
        },
    }
    assessment = resource_assessment(after)
    # Legacy text labels cannot override the deterministic assessment.
    after["experiment_plan"]["resource_check"] = {
        "within_estimate": "fits_provided_constraints",
        "exceeds": "exceeds_constraints",
        "unknown": "unknown",
    }[assessment["status"]]
    invalidate_design_check(before, after)
    changed = session.execute(
        update(Candidate)
        .where(Candidate.id == candidate_id, Candidate.version == revision.expected_version)
        .values(content=after, version=revision.expected_version + 1)
    )
    if changed.rowcount != 1:
        session.rollback()
        raise DomainError("candidate_version_conflict", 409)
    event = LedgerEvent(
        project_id=project_id,
        candidate_id=candidate_id,
        actor_id=actor_id,
        kind="experiment_plan_revised",
        payload={
            "reason": revision.reason,
            "before_version": revision.expected_version,
            "after_version": revision.expected_version + 1,
            "before": before,
            "after": after,
            "resource_assessment": assessment,
            "novelty_changed": False,
            "scientifically_validated": False,
            "dataset_source_selections": [item.model_dump() for item in revision.dataset_source_selections],
        },
    )
    session.add(event)
    session.commit()
    return event
